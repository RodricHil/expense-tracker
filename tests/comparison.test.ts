import { describe, expect, it } from "vitest";
import { comparisonSeries, comparisonWindow } from "@/lib/comparison";

describe("Cumulative spending", () => {
  it("keeps past context, excludes future days and adjusts partial and full refunds", () => {
    const window = comparisonWindow(new Date("2026-12-03"), "Monthly", 0);
    const days = [
      { date: "2026-11-01", gross: 500, refunds: 0 },
      { date: "2026-11-30", gross: 240, refunds: 0 },
      { date: "2026-12-01", gross: 1000, refunds: 600 },
      { date: "2026-12-03", gross: 30, refunds: 30 },
    ];
    const result = comparisonSeries(window, days, true);
    expect(result.rows[1].current).toBe(4);
    expect(result.rows[2].current).toBe(4);
    expect(result.rows[3].current).toBeNull();
    expect(result.rows[29].previous).toBe(7.4);
    expect(result.rows[30].previous).toBeNull();
    expect(result.delta).toBe(-100);
    expect(result.percent).toBe("20.00");
    expect(comparisonSeries(window, days, false).delta).toBe(530);
  });
  it("uses Monday and handles New Year and a zero baseline", () => {
    const window = comparisonWindow(new Date("2026-01-01"), "Weekly", 0);
    expect(window.current).toEqual(new Date("2025-12-29"));
    expect(window.priorEnd.toISOString().slice(0, 10)).toBe("2025-12-25");
    const result = comparisonSeries(window, [{ date: "2026-01-01", gross: 10, refunds: 0 }], true);
    expect(result.percent).toBeNull();
    expect(result.rows).toHaveLength(7);
  });
  it("compares a leap day to the last day of February and groups by month", () => {
    const window = comparisonWindow(new Date("2024-02-29"), "Yearly", 0);
    expect(window.priorEnd.toISOString().slice(0, 10)).toBe("2023-02-28");
    const result = comparisonSeries(window, [{ date: "2024-02-29", gross: 125, refunds: 0 }], false);
    expect(result.rows).toHaveLength(12);
    expect(result.rows[1].current).toBe(1.25);
    expect(result.rows[2].current).toBeNull();
  });
  it("compares complete historical months even when lengths differ", () => {
    const window = comparisonWindow(new Date("2024-03-15"), "Monthly", -1);
    expect(window.end.toISOString().slice(0, 10)).toBe("2024-02-29");
    expect(window.priorEnd.toISOString().slice(0, 10)).toBe("2024-01-31");
  });
});
