import { describe, it, expect } from "vitest";
import { cadencesOf } from "@/hooks/use-period-options";

/**
 * **Review PR 12.2: the cadence control follows the company, not a constant.**
 *
 * The Dashboard hard-coded `"monthly"` and the control listed every entry in
 * `PERIOD_TYPE_LABELS`, so a bi-weekly company read "Monthly" above pickers
 * listing its fortnights, and could select "Weekly" and empty both pickers with
 * nothing saying why. The pickers were never filtered by the control at all, so
 * a month could be compared against a fortnight — a 2x variance that is nothing
 * but the calendar.
 */
describe("the cadences a company has", () => {
  const p = (periodType: string) => ({ periodType });

  it("leads with the most recent period's cadence", () => {
    // Chronological, oldest first — the order `usePeriodOptions` sorts into.
    // The company moved from monthly to bi-weekly, so bi-weekly is current.
    expect(cadencesOf([p("monthly"), p("monthly"), p("bi_weekly")])).toEqual([
      "bi_weekly",
      "monthly",
    ]);
  });

  it("reports one cadence for the US year's 48 fortnights", () => {
    const year = Array.from({ length: 48 }, () => p("bi_weekly"));
    expect(cadencesOf(year)).toEqual(["bi_weekly"]);
  });

  it("reports one cadence for the AU year's twelve months", () => {
    expect(cadencesOf(Array.from({ length: 12 }, () => p("monthly")))).toEqual(["monthly"]);
  });

  it("has nothing to offer a company with no periods", () => {
    expect(cadencesOf([])).toEqual([]);
  });

  it("de-duplicates rather than listing a cadence per period", () => {
    const mixed = [p("weekly"), p("monthly"), p("weekly"), p("monthly")];
    expect(cadencesOf(mixed)).toEqual(["monthly", "weekly"]);
  });
});
