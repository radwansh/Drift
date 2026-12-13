import { describe, it, expect } from "vitest";
import { findPeriodGaps, withGapRows } from "@/components/payroll-periods/gap-rows";

/**
 * **Review PR 12.5: the list says what is missing, not only what is there.**
 *
 * The one fortnight of the US year nobody uploaded — 9–22 Aug 2026 — was
 * invisible on the periods list. The annual dashboard reported it as `missing`;
 * the screen a payroll manager works from said nothing, and noticing meant
 * reading 48 rows of dates and spotting the jump from 8 Aug to 5 Sep.
 */

/** The US year's bi-weekly grid, 28 Dec 2025 onward, as uploaded. */
function fortnights(count: number, from: string) {
  const out: { periodType: string; periodStart: string; periodEnd: string }[] = [];
  let start = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < count; i += 1) {
    const end = new Date(start.getTime() + 13 * 86_400_000);
    out.push({
      periodType: "bi_weekly",
      periodStart: start.toISOString().slice(0, 10),
      periodEnd: end.toISOString().slice(0, 10),
    });
    start = new Date(end.getTime() + 86_400_000);
  }
  return out;
}

describe("the gaps a cadence implies", () => {
  it("names the missing fortnight between 8 Aug and 5 Sep 2026", () => {
    // Fifteen fortnights from 11 Jan 2026 land on ends 24 Jan … 8 Aug; the next
    // uploaded one ends 5 Sep. One fortnight is absent between them.
    const uploaded = [
      ...fortnights(15, "2026-01-11"),
      ...fortnights(4, "2026-08-23"),
    ];

    const gaps = findPeriodGaps(uploaded);

    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.start).toBe("2026-08-09");
    expect(gaps[0]!.end).toBe("2026-08-22");
    // The dated label, so a reader can tell which two weeks these are — the
    // whole point of `ExpectedSlot.label` over the counted `BW17`.
    expect(gaps[0]!.label).toContain("Aug");
    expect(gaps[0]!.periodType).toBe("bi_weekly");
  });

  it("puts the gap row between the two periods it sits between", () => {
    const uploaded = [...fortnights(15, "2026-01-11"), ...fortnights(4, "2026-08-23")];
    const rows = withGapRows(uploaded);

    const index = rows.findIndex((r) => r.kind === "gap");
    expect(index).toBeGreaterThan(0);

    const before = rows[index - 1]!;
    const after = rows[index + 1]!;
    expect(before.kind === "period" && before.period.periodEnd).toBe("2026-08-08");
    expect(after.kind === "period" && after.period.periodEnd).toBe("2026-09-05");
  });

  it("accuses nobody of the months before their first upload", () => {
    // A company whose first register is August has not missed January–July.
    const august = [
      { periodType: "monthly", periodStart: "2026-08-01", periodEnd: "2026-08-31" },
      { periodType: "monthly", periodStart: "2026-09-01", periodEnd: "2026-09-30" },
    ];
    expect(findPeriodGaps(august)).toEqual([]);
  });

  it("finds a missing month inside a monthly year", () => {
    const months = [
      { periodType: "monthly", periodStart: "2026-01-01", periodEnd: "2026-01-31" },
      { periodType: "monthly", periodStart: "2026-02-01", periodEnd: "2026-02-28" },
      // March absent.
      { periodType: "monthly", periodStart: "2026-04-01", periodEnd: "2026-04-30" },
    ];
    const gaps = findPeriodGaps(months);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.end).toBe("2026-03-31");
  });

  it("reports nothing for the AU year, which is complete", () => {
    const months = Array.from({ length: 12 }, (_, i) => {
      const month = i + 7 > 12 ? i + 7 - 12 : i + 7;
      const year = i + 7 > 12 ? 2027 : 2026;
      const start = `${year}-${String(month).padStart(2, "0")}-01`;
      const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      return { periodType: "monthly", periodStart: start, periodEnd: end };
    });
    // A July-start fiscal year — and the calendar-year default too. The
    // slots of every calendar year the uploads touch are generated and
    // unioned, then clipped to the uploaded span, so the fiscal start shifts
    // which year a slot is filed under and not whether it exists.
    expect(findPeriodGaps(months, 7)).toEqual([]);
    expect(findPeriodGaps(months)).toEqual([]);
  });

  it("does not invent a gap per month when a company changes cadence", () => {
    // Monthly to 31 Mar, then fortnightly. Each cadence is judged on its own
    // calendar: one authoritative calendar would accuse the fortnightly half of
    // missing every month.
    const mixed = [
      { periodType: "monthly", periodStart: "2026-01-01", periodEnd: "2026-01-31" },
      { periodType: "monthly", periodStart: "2026-02-01", periodEnd: "2026-02-28" },
      { periodType: "monthly", periodStart: "2026-03-01", periodEnd: "2026-03-31" },
      ...fortnights(6, "2026-04-05"),
    ];
    expect(findPeriodGaps(mixed)).toEqual([]);
  });

  it("has nothing to say about a company with no periods", () => {
    expect(findPeriodGaps([])).toEqual([]);
    expect(withGapRows([])).toEqual([]);
  });
});
