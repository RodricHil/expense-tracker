"use client";

import { Component, useEffect, useState, type ReactNode } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faChartLine, faChevronLeft, faChevronRight } from "@fortawesome/free-solid-svg-icons";
import { appendPaymentFilter, type PaymentFilterValue } from "@/app/components/PaymentFilter";
import { comparisonSeries, comparisonWindow, periods, type Day, type Period } from "@/lib/comparison";
import { calendarToday, formatAmount } from "@/lib/format";

type Props = {
  end: Date; payment: PaymentFilterValue; category: string; revision: number; currency: string;
};
const compact = new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 });

class ComparisonBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p role="alert">Spending comparison is unavailable.</p> : this.props.children;
  }
}

export default function SpendingComparison(props: Props) {
  return <ComparisonBoundary><ComparisonPanel {...props} /></ComparisonBoundary>;
}

function ComparisonPanel({ end, payment, category, revision, currency }: Props) {
  const [period, setPeriod] = useState<Period>("Monthly");
  const [offset, setOffset] = useState(0);
  const [net, setNet] = useState(true);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ key: string; days: Day[] | null }>();
  const anchor = new Date(Math.min(end.getTime(), calendarToday().getTime()));
  const range = comparisonWindow(anchor, period, offset);
  const params = appendPaymentFilter(new URLSearchParams({
    from: range.previous.toISOString(), to: range.end.toISOString(),
  }), payment);
  if (category) params.set("category", category);
  const url = `/api/expenses/comparison?${params}`;
  const key = `${url}:${revision}:${retry}`;
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const days: Day[] = await response.json();
        if (!controller.signal.aborted) setResult({ key, days });
      } catch {
        if (!controller.signal.aborted) setResult({ key, days: null });
      }
    }
    void load();
    return () => controller.abort();
  }, [key, url]);

  const days = result?.key === key ? result.days : undefined;
  const { rows, a, b, delta, percent } = comparisonSeries(range, days ?? [], net);
  const money = (value: number) => `${currency} ${formatAmount(value)}`;
  return <section className="panel comparison" aria-labelledby="comparison-heading">
    <div className="panel-heading">
      <h2 id="comparison-heading"><FontAwesomeIcon icon={faChartLine} className="heading-icon" />Spending comparison</h2>
      <div className="segmented" role="group" aria-label="Comparison period">
        {periods.map(p => <button type="button" key={p} className="segment" aria-pressed={period === p}
          onClick={() => { setPeriod(p); setOffset(0); }}>{p}</button>)}
      </div>
    </div>
    <div className="comparison-tools">
      <div className="segmented" role="group" aria-label="Spending basis">
        {["Net", "Gross"].map(mode => <button key={mode} type="button" className="segment"
          aria-pressed={net === (mode === "Net")} onClick={() => setNet(mode === "Net")}>{mode}</button>)}
      </div>
      <div className="flex gap-2">
        <button type="button" className="btn" aria-label="Previous period" disabled={range.previous.getUTCFullYear() <= 1000}
          onClick={() => setOffset(offset - 1)}><FontAwesomeIcon icon={faChevronLeft} /></button>
        <button type="button" className="btn" aria-label="Next period" disabled={!offset}
          onClick={() => setOffset(offset + 1)}><FontAwesomeIcon icon={faChevronRight} /></button>
      </div>
    </div>
    <div className="comparison-totals" aria-live="polite">
      {[a, b].map(({ title, headline }) => <div key={title}>
        <p className="text-sm muted">{title}</p>
        <strong>{days ? money(headline / 100) : "—"}</strong>
      </div>)}
    </div>
    {days === undefined ? <p role="status">Loading comparison…</p> : days === null ?
      <div className="error-state"><p>Couldn’t load comparison.</p><button type="button" className="btn" onClick={() => setRetry(retry + 1)}>Retry</button></div>
      : !days.length ? <p className="muted">No purchases in either period.</p> : <>
        <p className="text-sm font-medium" style={{ color: delta > 0 ? "var(--danger)" : delta < 0 ? "var(--accent-text)" : "var(--muted)" }}>
          {!delta ? "No change" : `${delta > 0 ? "↑" : "↓"} ${money(Math.abs(delta) / 100)} ${delta > 0 ? "more" : "less"}${percent ? " (" + percent + "%)" : ""}`}
        </p>
        <div className="chart" aria-label="Cumulative spending. Use arrow keys to explore dates.">
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={rows} accessibilityLayer margin={{ top: 10, right: 12, bottom: 10 }}>
              <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
              <XAxis dataKey="label" tick={{ fill: "var(--muted)", fontSize: 12 }} tickMargin={10} axisLine={false} tickLine={false} minTickGap={16} interval="preserveStartEnd" />
              <YAxis width={50} tick={{ fill: "var(--muted)", fontSize: 12 }} tickFormatter={v => compact.format(v)} axisLine={false} tickLine={false} />
              <Tooltip cursor={{ stroke: "var(--border)" }} content={({ active, payload }) => {
                const row = payload?.[0]?.payload as typeof rows[number] | undefined;
                return active && row ? <div className="chart-tooltip text-sm">
                  {row.current !== null && <p>{row.currentDate} · {money(row.current)}</p>}
                  {row.previous !== null && <p className="muted">{row.previousDate} · {money(row.previous)}</p>}
                </div> : null;
              }} />
              <Line dataKey="previous" stroke="var(--muted)" strokeDasharray="5 5" strokeWidth={2} dot={false} isAnimationActive={false} />
              <Line dataKey="current" stroke="var(--chart-1)" strokeWidth={3} dot={a.points.length === 1 ? { r: 4 } : false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <p className="muted text-sm">Cumulative {net ? "spending after refunds" : "purchase amounts"}. The dashed line shows the full previous period.</p>
      </>}
  </section>;
}
