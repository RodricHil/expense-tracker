import { isInsurance, type InvestmentInput, type Premium } from "./investments";

const months = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };

export function premiumSchedule(policy: InvestmentInput & { premiums?: Premium[] }) {
  const { maturityDate: due, frequency, status, type, contributionCents } = policy;
  if (!isInsurance(type) || status !== "active" || !due || !contributionCents || frequency === "none") return null;
  const previous = policy.premiums?.at(-1);
  const date = new Date(due);
  // Keep the original day across short months and non-leap years.
  const anchor = previous?.next === due ? previous.anchor : date.getUTCDate();
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months[frequency];
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const next = new Date(Date.UTC(year, month, Math.min(last, anchor))).toISOString().slice(0, 10);
  return { due, next, anchor, contributionCents };
}

export function reminder(due: string, today: string) {
  const days = (Date.parse(due) - Date.parse(today)) / 86400000;
  if (days < 0) return "Overdue";
  if (!days) return "Due today";
  if (days === 1) return "Due tomorrow";
  return days <= 7 ? `Due in ${days} days` : null;
}
