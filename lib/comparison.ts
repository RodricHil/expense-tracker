import { formatDateRange, inclusiveDays } from "./format";

export const periods = ["Weekly", "Monthly", "Yearly"] as const;
export type Period = typeof periods[number];
export type Day = { date: string; gross: number; refunds: number };
const DAY = 86400000;
const key = (date: Date) => date.toISOString().slice(0, 10);
const label = (date: Date, options: Intl.DateTimeFormatOptions) =>
  date.toLocaleDateString("en-IN", { ...options, timeZone: "UTC" });

export function comparisonWindow(anchor: Date, period: Period, offset: number) {
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  function start(n: number) {
    if (period === "Weekly") {
      return new Date(Date.UTC(year, month, anchor.getUTCDate() - (anchor.getUTCDay() + 6) % 7 + n * 7));
    }
    return new Date(period === "Monthly" ? Date.UTC(year, month + n, 1) : Date.UTC(year + n, 0, 1));
  }
  const previous = start(offset - 1);
  const current = start(offset);
  const next = start(offset + 1);
  const end = new Date(Math.min(anchor.getTime(), next.getTime() - 1));
  end.setUTCHours(23, 59, 59, 999);
  // Completed periods compare in full. For an open period, clamp missing days
  // (e.g. March 30 vs February 28, or February 29 vs February 28).
  const priorEnd = new Date(current.getTime() - 1);
  if (end.getTime() < next.getTime() - 1) {
    if (period === "Weekly") priorEnd.setTime(end.getTime() - 7 * DAY);
    else {
      const m = period === "Yearly" ? end.getUTCMonth() : previous.getUTCMonth();
      const y = previous.getUTCFullYear();
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      priorEnd.setTime(Date.UTC(y, m, Math.min(last, end.getUTCDate()) + 1) - 1);
    }
  }
  return { period, previous, current, next, end, priorEnd };
}

export function comparisonSeries(range: ReturnType<typeof comparisonWindow>, days: Day[], net: boolean) {
  const { period, previous, current, next, end, priorEnd } = range;
  const values = new Map(days.map(day => [day.date, day.gross - (net ? day.refunds : 0)]));
  const yearly = period === "Yearly";
  function cumulative(start: Date, finish: Date, cutoff: Date) {
    const points: { date: string; value: number }[] = [];
    let total = 0;
    let headline = 0;
    for (let t = start.getTime(); t <= finish.getTime(); t += DAY) {
      const date = new Date(t);
      total += values.get(key(date)) ?? 0;
      if (t <= cutoff.getTime()) headline = total;
      if (!yearly || t + DAY > finish.getTime() || new Date(t + DAY).getUTCDate() === 1) {
        points.push({ date: label(date, { day: "numeric", month: "short", year: "numeric" }), value: total / 100 });
      }
    }
    return { points, headline, title: formatDateRange(start, cutoff) };
  }
  const a = cumulative(current, end, end);
  const b = cumulative(previous, new Date(current.getTime() - 1), priorEnd);
  const count = yearly ? 12 : Math.max(b.points.length, inclusiveDays(current, new Date(next.getTime() - 1)));
  const rows = Array.from({ length: count }, (_, i) => ({
    label: yearly ? label(new Date(Date.UTC(current.getUTCFullYear(), i, 1)), { month: "short" })
      : period === "Weekly" ? label(new Date(current.getTime() + i * DAY), { weekday: "short" }) : String(i + 1),
    current: a.points[i]?.value ?? null, previous: b.points[i]?.value ?? null,
    currentDate: a.points[i]?.date, previousDate: b.points[i]?.date,
  }));
  const delta = a.headline - b.headline;
  return { rows, a, b, delta, percent: b.headline ? Math.abs(delta / b.headline * 100).toFixed(2) : null };
}
