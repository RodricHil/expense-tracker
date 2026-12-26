"use client";
import { useState } from "react";
import CustomSelect from "./CustomSelect";
import Modal from "./Modal";
import { localDateKey, formatAmount } from "@/lib/format";
import { refundTotal, type ExpenseDetails } from "@/lib/expense-details";
import { useCurrency } from "./CurrencyProvider";

type Refund = NonNullable<ExpenseDetails["refunds"]>[number];
type Props = {
  expense: ExpenseDetails & { _id: string; amount: number; description: string };
  onClose: () => void;
  onSaved: () => void;
};

export default function RefundModal({ expense, onClose, onSaved }: Props) {
  const refunds = expense.refunds ?? [];
  const remaining = Math.round((expense.amount - refundTotal(expense)) * 100) / 100;
  const [selected, setSelected] = useState<Refund>();
  const [removing, setRemoving] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState("full");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(localDateKey);
  const [source, setSource] = useState(expense.merchant || expense.platform || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { currency } = useCurrency();
  const limit = Math.round(remaining * 100 + (selected?.cents ?? 0)) / 100;

  function select(refund?: Refund, remove = false) {
    setSelected(refund);
    setRemoving(remove);
    setKind(refund && remaining > 0 ? "partial" : "full");
    setAmount(refund ? (refund.cents / 100).toFixed(2) : "");
    setDate(refund ? refund.date.slice(0, 10) : localDateKey());
    setSource(refund?.source ?? (expense.merchant || expense.platform || ""));
    setError("");
  }

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const previous = selected && {
      _id: selected._id, requestId: selected.requestId, cents: selected.cents, date: selected.date, source: selected.source,
    };
    const fields = { amount: kind === "full" ? limit.toFixed(2) : amount, date, source };
    const change = removing ? { action: "remove", previous }
      : selected ? { action: "edit", previous, ...fields } : { requestId, ...fields };
    try {
      const res = await fetch("/api/expenses", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: expense._id, ...change }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error === "Invalid request body" ? "Check the amount, date and source." : data.error);
        return;
      }
      onSaved();
      onClose();
    } catch { setError("Couldn’t confirm the change. Refresh to check the refund."); }
    finally { setBusy(false); }
  }

  return <Modal title={refunds.length ? "Manage refunds" : "Track refund"} description={expense.description} onClose={onClose} busy={busy}>
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="grid gap-4 border-0 p-0 m-0">
        {!selected && refunds.map(refund => (
          <div key={refund._id} className="flex items-center flex-wrap gap-2">
            <span className="flex-1 text-sm">{refund.date.slice(0, 10)} · {refund.source} · {currency} {formatAmount(refund.cents / 100)}</span>
            <button type="button" className="btn btn-sm" onClick={() => select(refund)}>Edit</button>
            <button type="button" className="btn btn-sm" onClick={() => select(refund, true)}>Remove</button>
          </div>
        ))}
        {removing && selected ? (
          <p>Remove the {currency} {formatAmount(selected.cents / 100)} refund from {selected.source} on {selected.date.slice(0, 10)}? Net spending will increase by this amount.</p>
        ) : <>
          <p>{selected ? "Maximum for this refund" : "Remaining refundable"}: {currency} {formatAmount(limit)}</p>
          {limit > 0 && <>
            <div className="field"><span>Refund type</span>
              <CustomSelect label="Refund type" value={kind} onChange={setKind} disabled={busy} options={[
                { value: "full", label: "Full remaining refund" }, { value: "partial", label: "Partial refund" },
              ]} />
            </div>
            {kind === "partial" && <label className="field"><span>Refund amount</span>
              <input className="input" type="number" min="0.01" max={limit} step="0.01" required value={amount} onChange={e => setAmount(e.target.value)} />
            </label>}
            <label className="field"><span>Refund date</span>
              <input className="input" type="date" required value={date} onChange={e => setDate(e.target.value)} />
            </label>
            <label className="field"><span>Refund source</span>
              <input className="input" required maxLength={120} value={source} onChange={e => setSource(e.target.value)} placeholder="Merchant, platform or bank" />
            </label>
          </>}
        </>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="form-actions">
          <button className="btn" type="button" onClick={() => selected ? select() : onClose()}>{selected || limit > 0 ? "Cancel" : "Close"}</button>
          {(selected || limit > 0) && <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? "Saving…" : removing ? "Confirm removal" : selected ? "Save changes" : "Record refund"}
          </button>}
        </div>
      </fieldset>
    </form>
  </Modal>;
}
