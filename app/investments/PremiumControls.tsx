"use client";

import { useEffect, useState } from "react";
import Modal from "@/app/components/Modal";
import { useNotification } from "@/app/components/elements/NotificationProvider";
import { formatAmount, localDateKey } from "@/lib/format";
import { amountToCents, MAX_CENTS, type InvestmentRecord } from "@/lib/investments";
import { premiumSchedule, reminder } from "@/lib/premiums";

const date = (key: string) => new Date(key).toLocaleDateString("en-IN", {
  timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
});

type Props = { record: InvestmentRecord; onSaved: () => void };

export default function PremiumControls({ record, onSaved }: Props) {
  const [today, setToday] = useState(localDateKey);
  const [open, setOpen] = useState(false);
  const schedule = premiumSchedule(record);
  const history = record.premiums ?? [];
  const notice = schedule && reminder(schedule.due, today);
  useEffect(() => {
    const timer = window.setInterval(() => setToday(localDateKey()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  if (!schedule && !history.length) return null;
  return <div className="grid gap-3">
    {schedule && <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm">Due {date(schedule.due)}</span>
      {notice && <span className={notice === "Overdue" ? "investment-loss" : "badge"}>{notice}</span>}
      <button className="btn btn-sm" type="button" disabled={today < record.startDate || schedule.next > "2200-12-31"}
        onClick={() => setOpen(true)}>Mark as paid</button>
    </div>}
    {!!history.length && <details className="text-sm">
      <summary className="cursor-pointer">Payment history ({history.length})</summary>
      <ul className="grid gap-2 mt-2 max-h-56 overflow-auto">
        {history.slice().reverse().map(payment => <li key={payment.due}>
          <strong>{record.currency} {formatAmount(payment.amountCents / 100)}</strong> · Paid {date(payment.paidOn)}
          <p className="muted">Due {date(payment.due)}</p>
        </li>)}
      </ul>
      <p className="muted mt-2">Only payments confirmed here are listed.</p>
    </details>}
    {open && schedule && <PaymentForm record={record} schedule={schedule} today={today}
      onSaved={onSaved} close={() => setOpen(false)} />}
  </div>;
}

function PaymentForm({ record, schedule, today, close, onSaved }: Props & {
  schedule: NonNullable<ReturnType<typeof premiumSchedule>>; today: string; close: () => void;
}) {
  const [amount, setAmount] = useState((schedule.contributionCents / 100).toFixed(2));
  const [paidOn, setPaidOn] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { showNotification } = useNotification();
  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const amountCents = amountToCents(amount);
    if (!amountCents || amountCents < 1 || amountCents > MAX_CENTS - record.investedCents) {
      setError("Check the amount and remaining total limit.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/investments", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: record.id, version: record.version, currency: record.currency,
          due: schedule.due, amountCents, paidOn }),
      });
      if (response.status === 409) {
        showNotification("Record changed. Check payment history before trying again.", "error");
      } else if (!response.ok) {
        setError("Couldn’t record payment. Check the amount and date.");
        return;
      } else showNotification("Premium recorded", "success");
      close();
      onSaved();
    } catch {
      setError("Couldn’t verify payment. Refresh and check payment history.");
    } finally { setBusy(false); }
  }
  return <Modal title="Record premium payment" description={record.name} onClose={close} busy={busy}>
    <form onSubmit={confirm}>
      <fieldset disabled={busy} className="grid gap-4 min-w-0">
        <p>Premium due {date(schedule.due)} · Next due {date(schedule.next)}</p>
        <label className="field"><span>Amount paid ({record.currency})</span>
          <input className="input" type="number" required step="0.01" min="0.01"
            value={amount} onChange={e => setAmount(e.target.value)} />
        </label>
        <label className="field"><span>Payment date</span>
          <input className="input" type="date" required min={record.startDate} max={today}
            value={paidOn} onChange={e => setPaidOn(e.target.value)} />
        </label>
        <p className="text-sm muted">Confirm only a payment you’ve made and haven’t included in your total. Finex records it without charging you or renewing your policy with the insurer.</p>
        {error && <p role="alert" className="field-error">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" type="submit">{busy ? "Saving…" : "Confirm payment"}</button>
        </div>
      </fieldset>
    </form>
  </Modal>;
}
