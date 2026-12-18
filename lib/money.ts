export function amountToCents(value: string): number | null {
  if (!value.trim()) return null;
  if (!/^\d+$|^\d+\.\d{1,2}$/.test(value)) return NaN;
  const [whole, fraction = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(result) ? result : NaN;
}

export function expenseCents(amount: string): number {
  const cents = amountToCents(amount);
  if (cents === null || !Number.isSafeInteger(cents)) throw new RangeError("Invalid expense amount");
  return cents;
}
