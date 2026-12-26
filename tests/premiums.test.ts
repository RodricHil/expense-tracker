import { expect, it } from "vitest";
import { premiumSchedule, reminder } from "@/lib/premiums";
import type { InvestmentInput } from "@/lib/investments";

const policy: InvestmentInput = { type: "life-insurance", frequency: "monthly", status: "active", name: "Life",
  currency: "₹", investedCents: 100, contributionCents: 100, currentValueCents: null,
  startDate: "2024-01-01", maturityDate: "2024-01-31" };

it("restores the anchor day after short months", () => {
  const first = premiumSchedule(policy)!;
  expect(first.next).toBe("2024-02-29");
  expect(premiumSchedule({ ...policy, maturityDate: first.next,
    premiums: [{ ...first, amountCents: 100, paidOn: "2024-02-01" }] })?.next).toBe("2024-03-31");
  expect(premiumSchedule({ ...policy, frequency: "quarterly" })?.next).toBe("2024-04-30");
  expect(premiumSchedule({ ...policy, frequency: "half-yearly" })?.next).toBe("2024-07-31");
  expect(premiumSchedule({ ...policy, maturityDate: "2024-02-29", frequency: "yearly" })?.next).toBe("2025-02-28");
});
it("only offers active recurring insurance with a due date", () => {
  for (const change of [{ status: "completed" }, { status: "paused" }, { frequency: "none" }, { maturityDate: null }, { type: "sip" }] as const) {
    expect(premiumSchedule({ ...policy, ...change })).toBeNull();
  }
});
it("starts reminders seven calendar days before the due date", () => {
  expect(["01","02","08","09","10"].map(day => reminder("2026-12-09", "2026-12-" + day)))
    .toEqual([null, "Due in 7 days", "Due tomorrow", "Due today", "Overdue"]);
});
