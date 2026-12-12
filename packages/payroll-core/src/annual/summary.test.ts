import { describe, it, expect } from "vitest";
import { computeSummary } from "./summary";
import { computeYoY } from "./yoy";
import { monthPeriod, period, pos, neg, qty, monthStart } from "./test-utils";
import { endOfMonth } from "./dates";
import type { WarningCode } from "./warnings";
import { EARNING_CATEGORIES, type Category } from "./types";
import { classifyComponent } from "./classify";

function summaryFor(overrides: Partial<Parameters<typeof computeSummary>[0]> = {}) {
  return computeSummary({
    year: 2026,
    periodType: "monthly",
    currency: "USD",
    allPeriodTypes: ["monthly"],
    allCurrencies: ["USD"],
    periods: [],
    forecastMethod: undefined,
    ...overrides,
  });
}

const codes = (s: ReturnType<typeof summaryFor>): WarningCode[] => s.warnings.map((w) => w.code);
const hasCode = (s: ReturnType<typeof summaryFor>, code: WarningCode) => codes(s).includes(code);

describe("computeSummary sign conventions and quantities", () => {
  it("treats a deduction stored positive as an expense and preserves negative earnings signs", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1500,
      net: 1250,
      components: [
        pos("Base Salary", 2000),
        neg("Bonus", 500),
        pos("Income Tax", 250),
        qty("Absence Days", 3),
        pos("Mystery X", 100),
      ],
    });

    const s = summaryFor({ periods: [jan] });

    expect(s.categories.byCategory.bonus_commission).toBe(-500);
    expect(s.categories.byCategory.income_tax).toBe(250);
    expect(s.quantities.absence_days).toBe(3);
    expect(s.categories.byKey["Mystery X"]!.category).toBe("uncategorised");
    expect(hasCode(s, "UNCATEGORISED")).toBe(true);

    expect(s.bridge.actual.gross).toBe(1500);
    expect(s.bridge.actual.employeeDeductions).toBe(250);
    expect(s.bridge.actual.net).toBe(1250);
    // Bridge always balances: net === gross - employee deductions - balance
    expect(
      s.bridge.actual.gross - s.bridge.actual.employeeDeductions - s.bridge.actual.balance,
    ).toBeCloseTo(s.bridge.actual.net, 2);
  });

  it("never counts quantities in money totals", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1100,
      net: 900,
      components: [pos("Base Salary", 1100), qty("Overtime Hours", 40), qty("Absence Days", 2)],
    });
    const s = summaryFor({ periods: [jan] });
    // Review PR 11.2: overtime hours have a bucket of their own, so they no
    // longer land in `other_quantity` where nothing could tell them from
    // regular hours.
    expect(s.quantities.overtime_hours).toBe(40);
    expect(s.quantities.other_quantity).toBeUndefined();
    expect(s.quantities.absence_days).toBe(2);
    expect(s.bridge.actual.gross).toBe(1100);
  });

  it("raises MIXED_SIGN when a deduction component has both signed rows across the year", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1100,
      net: 1000,
      components: [pos("Base Salary", 1100), pos("Loan Recovery", 100)],
    });
    const feb = period({
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      gross: 1100,
      net: 1000,
      components: [pos("Base Salary", 1100), neg("Loan Recovery", 80)],
    });
    const s = summaryFor({ periods: [jan, feb] });
    const mixed = s.warnings.find((w) => w.code === "MIXED_SIGN");
    expect(mixed).toBeDefined();
    expect(mixed!.items).toContain("Loan Recovery");
  });
});

describe("computeSummary ambiguous components", () => {
  const withMaladie = () =>
    period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1000,
      net: 880,
      components: [pos("Base Salary", 1000), pos("Maladie", 120)],
    });

  it("asks about a column it cannot place, and names the question", () => {
    const s = summaryFor({ periods: [withMaladie()] });

    expect(hasCode(s, "AMBIGUOUS_COMPONENT")).toBe(true);
    const w = s.warnings.find((x) => x.code === "AMBIGUOUS_COMPONENT")!;
    // The question travels with the column, so the choice can be made from
    // the warning rather than guessed at in the categoriser.
    expect(w.items[0]).toMatch(/^Maladie — .*sick-leave deduction or a health-insurance/i);
    expect(w.action).toEqual({ type: "open_categoriser", keys: ["Maladie"] });

    // Uncategorised in the interim, so the money is visibly unreconciled
    // rather than booked confidently to the wrong report.
    expect(s.categories.byKey["Maladie"]!.category).toBe("uncategorised");
    expect(s.categories.ambiguousKeys.map((a) => a.key)).toEqual(["Maladie"]);

    // Not also in the generic notice: one column, one explanation.
    expect(hasCode(s, "UNCATEGORISED")).toBe(false);
  });

  it("stops asking once the user has answered", () => {
    const s = summaryFor({
      periods: [withMaladie()],
      savedCategories: { Maladie: "absence_deduction" },
    });

    expect(hasCode(s, "AMBIGUOUS_COMPONENT")).toBe(false);
    expect(s.categories.ambiguousKeys).toEqual([]);
    expect(s.categories.byKey["Maladie"]!.category).toBe("absence_deduction");
    expect(s.categories.byCategory.absence_deduction).toBe(120);
  });

  it("keeps the generic notice for a column that simply matched nothing", () => {
    const s = summaryFor({
      periods: [
        period({
          periodStart: "2026-01-01",
          periodEnd: "2026-01-31",
          gross: 1000,
          net: 900,
          components: [pos("Base Salary", 1000), pos("Mystery X", 100)],
        }),
      ],
    });

    expect(hasCode(s, "UNCATEGORISED")).toBe(true);
    expect(hasCode(s, "AMBIGUOUS_COMPONENT")).toBe(false);
  });
});

describe("computeSummary category byKey", () => {
  it("sums each component across periods instead of keeping only the last", () => {
    const months = [
      period({
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        gross: 1000,
        net: 800,
        components: [pos("Base Salary", 1000), pos("Income Tax", 200)],
      }),
      period({
        periodStart: "2026-02-01",
        periodEnd: "2026-02-28",
        gross: 1000,
        net: 800,
        components: [pos("Base Salary", 1000), pos("Income Tax", 200)],
      }),
      period({
        periodStart: "2026-03-01",
        periodEnd: "2026-03-31",
        gross: 1000,
        net: 800,
        components: [pos("Base Salary", 1000), pos("Income Tax", 200)],
      }),
    ];

    const s = summaryFor({ periods: months });

    // byKey used `acc[k] = v` inside a reduce over every period, so it held
    // March alone: one month's figure under a year's label, on screen and in
    // the Excel Components sheet headed "Total to date".
    expect(s.categories.byKey["Base Salary"]!.total).toBe(3000);
    expect(s.categories.byKey["Income Tax"]!.total).toBe(600);

    // The invariant worth holding onto: a category's children must sum to the
    // category row. It was three times out.
    const childrenOf = (category: string) =>
      Object.values(s.categories.byKey)
        .filter((v) => v.category === category)
        .reduce((a, v) => a + v.total, 0);

    expect(childrenOf("base_salary")).toBe(s.categories.byCategory.base_salary);
    expect(childrenOf("income_tax")).toBe(s.categories.byCategory.income_tax);
  });
});

describe("computeSummary coverage and warnings", () => {
  it("flags a missing June and counts duplicates once", () => {
    const months = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12];
    const periods = months.flatMap((m) => {
      const base = monthPeriod(2026, m);
      if (m === 3) {
        // simulate a duplicate upload of March
        return [base, { ...base, createdAt: `${base.periodEnd}T23:00:00Z`, gross: 9999 }];
      }
      return [base];
    });

    const s = summaryFor({ periods });
    expect(s.coverage.uploaded).toBe(11);
    expect(s.coverage.expected).toBe(12);
    expect(s.missingLabels).toEqual(["Jun 2026"]);
    expect(hasCode(s, "MISSING_PERIODS")).toBe(true);
    // Step 19: the superseded upload is reported rather than silently dropped.
    expect(hasCode(s, "DUPLICATES_IGNORED")).toBe(true);
  });

  it("emits MIXED_CADENCE and MIXED_CURRENCY warnings", () => {
    const jan = monthPeriod(2026, 1);
    const s = summaryFor({
      periods: [jan],
      allPeriodTypes: ["monthly", "weekly"],
      allCurrencies: ["USD", "EUR"],
    });
    expect(hasCode(s, "MIXED_CADENCE")).toBe(true);
    // Renamed from MULTI_CURRENCY to match the spec (step 19).
    expect(hasCode(s, "MIXED_CURRENCY")).toBe(true);
  });

  it("emits LOW_HISTORY under three periods", () => {
    const s = summaryFor({ periods: [monthPeriod(2026, 1), monthPeriod(2026, 2)] });
    expect(hasCode(s, "LOW_HISTORY")).toBe(true);

    const more = summaryFor({ periods: [1, 2, 3, 4].map((m) => monthPeriod(2026, m)) });
    expect(hasCode(more, "LOW_HISTORY")).toBe(false);
  });

  it("emits RECONCILIATION_GAP when deductions do not reconcile to net", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1500,
      net: 1400,
      components: [pos("Base Salary", 1500)],
    });
    const s = summaryFor({ periods: [jan] });
    expect(s.bridge.actual.balance).toBe(100);
    expect(hasCode(s, "RECONCILIATION_GAP")).toBe(true);
  });

  it("emits RECONCILIATION_GAP on the earnings line when earnings fall short of gross", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1500,
      net: 1250,
      // Only 1000 of the 1500 gross is a mapped earning.
      components: [pos("Base Salary", 1000), pos("Income Tax", 250)],
    });
    const s = summaryFor({ periods: [jan] });
    expect(s.bridge.actual.earningsBalance).toBe(500);
    expect(hasCode(s, "RECONCILIATION_GAP")).toBe(true);
  });

  it("emits RECONCILIATION_GAP on an absolute gap the percentage trigger would miss (step 4)", () => {
    // The defect step 4 names: the trigger was 2% of gross alone, so on a
    // large payroll real money sat unexplained inside a green bridge. 0.01 on
    // a 20,000,000 gross is 5e-10 of it — six orders of magnitude under the
    // percentage, and still a cent that nobody can account for.
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 20_000_000,
      net: 19_999_999.99,
      components: [pos("Base Salary", 20_000_000)],
    });
    const s = summaryFor({ periods: [jan] });

    expect(s.bridge.actual.balance).toBe(0.01);
    expect(Math.abs(s.bridge.actual.balance) / 20_000_000).toBeLessThan(0.02);
    expect(hasCode(s, "RECONCILIATION_GAP")).toBe(true);
  });

  it("keeps the floor at the currency's own minor unit, not a fixed cent", () => {
    // A tenth of a fils is below KWD's unit, so it is residue rather than a
    // gap; one fils is not. A fixed 0.01 floor would miss the fils entirely.
    const fils = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 20_000_000,
      net: 19_999_999.999,
      components: [pos("Base Salary", 20_000_000)],
    });
    expect(hasCode(summaryFor({ periods: [fils], currency: "KWD" }), "RECONCILIATION_GAP")).toBe(
      true,
    );
  });
  it("does not emit RECONCILIATION_GAP when both balancing lines reconcile", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1500,
      net: 1250,
      components: [pos("Base Salary", 1500), pos("Income Tax", 250)],
    });
    const s = summaryFor({ periods: [jan] });
    expect(s.bridge.actual.balance).toBe(0);
    expect(s.bridge.actual.earningsBalance).toBe(0);
    expect(hasCode(s, "RECONCILIATION_GAP")).toBe(false);
  });

  it("returns zeros without NaN for an empty year", () => {
    const s = summaryFor();
    expect(hasCode(s, "NO_DATA")).toBe(true);
    expect(s.bridge.actual.gross).toBe(0);
    expect(s.bridge.actual.net).toBe(0);
    expect(s.coverage.uploaded).toBe(0);
    expect(Number.isNaN(s.bridge.actual.gross)).toBe(false);
    expect(Number.isNaN(s.avgHeadcountFullYear)).toBe(false);
    expect(Number.isNaN(s.yoy.changePct.gross ?? 0)).toBe(false);
    expect(s.quantities).toEqual({});
  });
});

// ---- step 10, findings C8 / P7 / P9 ----
describe("computeSummary slot model", () => {
  it("covers a 26th-to-25th cycle with no missing months and month labels", () => {
    const periods = [...Array(12).keys()].map((i) => {
      const m = i + 1;
      const startMonth = m === 1 ? 12 : m - 1;
      const startYear = m === 1 ? 2025 : 2026;
      return period({
        periodType: "monthly",
        periodStart: `${startYear}-${String(startMonth).padStart(2, "0")}-26`,
        periodEnd: `2026-${String(m).padStart(2, "0")}-25`,
        gross: 1000,
        net: 800,
        components: [pos("Base Salary", 1000), neg("Income Tax", 200)],
      });
    });

    const s = summaryFor({ periods });

    expect(s.missingLabels).toEqual([]);
    expect(s.coverage.uploaded).toBe(12);
    expect(s.periods.filter((p) => p.kind === "actual")).toHaveLength(12);
    // Labels are month names, not raw ISO end dates.
    expect(s.periods.map((p) => p.label)).toContain("Jan 2026");
    expect(s.periods.map((p) => p.label)).toContain("Dec 2026");
    expect(s.periods.some((p) => p.label.includes("-"))).toBe(false);
  });

  it("merges an off-cycle bonus run into its month instead of adding a period", () => {
    const regular = [1, 2, 3].map((m) =>
      period({
        periodType: "monthly",
        periodStart: monthStart(2026, m),
        periodEnd: endOfMonth(2026, m),
        gross: 1000,
        net: 800,
        components: [pos("Base Salary", 1000), neg("Income Tax", 200)],
      }),
    );
    // A mid-March bonus payroll, ending on the 15th.
    const bonusRun = period({
      periodType: "monthly",
      periodStart: "2026-03-10",
      periodEnd: "2026-03-15",
      gross: 500,
      net: 400,
      components: [pos("Bonus", 500), neg("Income Tax", 100)],
      headcount: 4,
    });

    const s = summaryFor({ periods: [...regular, bonusRun] });

    expect(s.coverage.uploaded).toBe(3);
    const marchRows = s.periods.filter((p) => p.label === "Mar 2026");
    expect(marchRows).toHaveLength(1);
    expect(marchRows[0]!.gross).toBe(1500);
  });
});

// ---- step 14, finding A7 ----
describe("computeSummary estimated past periods", () => {
  it("estimates a missing June so the full year spans twelve periods", () => {
    const months = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12];
    const s = summaryFor({ periods: months.map((m) => monthPeriod(2026, m)) });

    expect(s.coverage.estimatedLabels).toEqual(["Jun 2026"]);
    const kinds = s.periods.map((p) => p.kind);
    expect(kinds.filter((k) => k === "actual")).toHaveLength(11);
    expect(kinds.filter((k) => k === "estimated")).toHaveLength(1);
    expect(s.periods).toHaveLength(12);
    // Full-year gross includes the estimate, so a 12-month budget compares fairly.
    expect(s.bridge.fullYear.gross).toBeCloseTo(1200 * 12, 2);
  });

  it("leaves the gap visible but unestimated when estimateMissing is off", () => {
    const months = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12];
    const s = summaryFor({
      periods: months.map((m) => monthPeriod(2026, m)),
      estimateMissing: false,
    });

    expect(s.coverage.estimatedLabels).toEqual([]);
    expect(s.periods.find((p) => p.label === "Jun 2026")!.kind).toBe("missing");
    expect(s.bridge.fullYear.gross).toBeCloseTo(1200 * 11, 2);
  });
});

// ---- step 16, finding C7 ----
describe("computeSummary period series", () => {
  it("reports total employment cost as gross plus employer costs", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1200,
      net: 1000,
      components: [
        pos("Base Salary", 1200),
        neg("Income Tax", 200),
        pos("Employer Social Security", 150),
      ],
    });
    const s = summaryFor({ periods: [jan] });
    const row = s.periods.find((p) => p.kind === "actual")!;

    expect(row.employerCosts).toBe(150);
    // v1 published 150 here and labelled it "Employer cost".
    expect(row.totalEmploymentCost).toBe(1350);
  });
});

// ---- step 15, finding C6 ----
describe("computeSummary departments", () => {
  it("costs a department as gross plus employer costs, not gross plus deductions", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1200,
      net: 1000,
      components: [
        pos("Base Salary", 1200),
        neg("Income Tax", 200),
        pos("Employer Social Security", 150),
      ],
    });

    const s = summaryFor({
      periods: [jan],
      departments: [
        {
          department: "Ops",
          gross: 1200,
          components: [
            { key: "Base Salary", total: 1200 },
            { key: "Income Tax", total: -200 },
            { key: "Employer Social Security", total: 150 },
          ],
          headcounts: [10],
        },
      ],
    });

    // 1200 + 150. v1 added the 200 of tax on top and reported 1550.
    expect(s.departments[0]!.actual).toBe(1350);
    /**
     * Both figures, named (review PR 8.4). This asserted `costPerHead`, which
     * was cost **to date** over heads while sitting beside a column headed
     * "Full year" — so the field is now two fields with the period in each
     * name, and the gap between them is the point: one January of a monthly
     * year is a twelfth of it, so a department costing 1,350 so far is on
     * course for 16,200, and 135 a head becomes 1,620. Reading the first
     * against last year's whole year is the comparison the "Full year"
     * column invited and the figure could not support.
     */
    expect(s.departments[0]!.costPerHeadYtd).toBe(135);
    expect(s.departments[0]!.costPerHeadFullYear).toBe(1620);
    expect(s.departments[0]!.fullYear).toBe(16_200);
  });
});

// ---- step 17, finding C9 ----
describe("computeSummary headcount flows", () => {
  it("computes joiners and leavers against the previous year's last period", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1000,
      net: 800,
      headcount: 3,
      employeeIds: ["1", "2", "3"],
    });
    const feb = period({
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      gross: 1000,
      net: 800,
      headcount: 2,
      employeeIds: ["2", "3"],
    });

    const s = summaryFor({ periods: [jan, feb], previousYearLastEmployeeIds: ["1", "2"] });
    const flows = s.headcount.perPeriod;

    // Joiners still come off the prior-year roster when no hire date is mapped:
    // id 3 is not on it, so January holds one joiner.
    expect(flows[0]).toMatchObject({ headcount: 3, joiners: 1 });
    expect(flows[1]).toMatchObject({ headcount: 2, joiners: 0 });
    expect(s.headcount.joinerTotal).toBe(1);

    /**
     * **Leavers are "not yet known" here, where they used to be 1** (PR 6.2).
     *
     * Id 1 is in January and not in February, and this register maps no
     * termination date. One later upload is not two, so the absence rule has
     * not had enough of the year to call it — and February is the last upload,
     * where neither a date nor an absence can say anything. Calling either
     * period 0, or January's disappearance a departure on one month's evidence,
     * is what made a month of unpaid leave read as a leaver **plus** a joiner.
     *
     * A register that maps `termination_date` reports a number for every
     * period, the last one included.
     */
    expect(flows[0]?.leavers).toBeNull();
    expect(flows[0]?.leaversUnknown).toBe(1);
    expect(flows[0]?.leaverBasis).toBe("not_yet_known");
    expect(flows[1]?.leavers).toBeNull();
    expect(s.headcount.leaverTotal).toBe(0);
  });

  it("counts a leaver in the period its termination date falls in", () => {
    const dated = (month: number, rows: { id: string; terminationDate?: string }[]) =>
      period({
        periodStart: `2026-0${month}-01`,
        periodEnd: month === 2 ? "2026-02-28" : `2026-0${month}-31`,
        gross: 1000,
        net: 800,
        headcount: rows.length,
        employeeIds: rows.map((r) => r.id),
        employmentRows: rows.map((r) => ({
          employeeExternalId: r.id,
          employeeName: `Name ${r.id}`,
          hireDate: "2024-01-01",
          terminationDate: r.terminationDate ?? null,
          gross: 1000 / rows.length,
        })),
      });

    // Somebody who leaves in the **last** uploaded period is counted, which the
    // presence diff could never do: nothing follows it to be absent from.
    const s = summaryFor({
      periods: [
        dated(1, [{ id: "1" }, { id: "2" }]),
        dated(2, [{ id: "1" }, { id: "2", terminationDate: "2026-02-11" }]),
      ],
    });

    expect(s.headcount.perPeriod.map((p) => p.leavers)).toEqual([0, 1]);
    expect(s.headcount.leaverTotal).toBe(1);
    // Employed at the period end is 1, while 2 people were paid in February.
    expect(s.headcount.perPeriod[1]).toMatchObject({ headcount: 1, paid: 2 });
    expect(s.headcount.perPeriod[1]?.leaverBasis).toBe("termination_date");
  });

  it("reports the first period's flows as null without a prior-year roster", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1000,
      net: 800,
      headcount: 3,
      employeeIds: ["1", "2", "3"],
    });
    const s = summaryFor({ periods: [jan] });
    expect(s.headcount.perPeriod[0]!.joiners).toBeNull();
    expect(s.headcount.perPeriod[0]!.leavers).toBeNull();
  });

  it("reports zero turnover when four people join and nobody leaves", () => {
    const jan = period({
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      gross: 1000,
      net: 800,
      headcount: 10,
      employeeIds: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"],
    });
    const feb = period({
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      gross: 1000,
      net: 800,
      headcount: 14,
      employeeIds: [...Array(14).keys()].map((i) => String(i + 1)),
    });

    const s = summaryFor({ periods: [jan, feb], previousYearLastEmployeeIds: jan.employeeIds });
    expect(s.headcount.joinerTotal).toBe(4);
    expect(s.headcount.leaverTotal).toBe(0);
    // v1 reported 16.7% here because it averaged joiners into turnover.
    expect(s.headcount.turnoverRate).toBe(0);
  });
});

// ---- step 18, finding C10 ----
describe("computeYoY", () => {
  it("compares like-for-like periods only", () => {
    const mk = (year: number, months: number[], base: number) =>
      months.map((m) =>
        period({
          periodType: "monthly",
          periodStart: monthStart(year, m),
          periodEnd: endOfMonth(year, m),
          gross: base,
          net: base * 0.8,
          components: [pos("Base Salary", base), neg("Income Tax", base * 0.2)],
        }),
      );

    const current = mk(2026, [1, 2, 3, 4], 1100);
    const previous = mk(2025, [1, 2, 3], 1000);
    const yoy = computeYoY({ current, previous });

    expect(yoy.available).toBe(true);
    expect(yoy.comparablePeriods).toBe(3);
    expect(yoy.current.gross).toBeCloseTo(3300, 2);
    expect(yoy.previous.gross).toBeCloseTo(3000, 2);
    expect(yoy.changePct.gross).toBeCloseTo(10, 2);
  });

  it("returns null for forecast-vs-last-year when last year is incomplete", () => {
    const mk = (year: number, months: number[], base: number) =>
      months.map((m) =>
        period({
          periodType: "monthly",
          periodStart: monthStart(year, m),
          periodEnd: endOfMonth(year, m),
          gross: base,
          net: base * 0.8,
        }),
      );

    const partial = computeYoY({
      current: mk(2026, [1, 2, 3, 4], 1000),
      previous: mk(2025, [1, 2, 3], 1000),
      forecastFullYearGross: 12000,
    });
    expect(partial.previousYearComplete).toBe(false);
    expect(partial.forecastVsLastYearPct).toBeNull();
  });

  it("reports an unchanged payroll as 0%, not 200%", () => {
    const mk = (year: number, base: number) =>
      [...Array(12).keys()].map((i) =>
        period({
          periodType: "monthly",
          periodStart: monthStart(year, i + 1),
          periodEnd: endOfMonth(year, i + 1),
          gross: base,
          net: base * 0.8,
        }),
      );

    const yoy = computeYoY({
      current: mk(2026, 1000),
      previous: mk(2025, 1000),
      forecastFullYearGross: 12000,
    });

    expect(yoy.previousYearComplete).toBe(true);
    // v1 printed (12000 / 12000) * 100 = 200 here... a ratio, not a change.
    expect(yoy.forecastVsLastYearPct).toBeCloseTo(0, 6);
  });

  it("returns null rather than +100% when the previous base is zero", () => {
    const current = [
      period({
        periodStart: monthStart(2026, 1),
        periodEnd: endOfMonth(2026, 1),
        gross: 1000,
        net: 800,
      }),
    ];
    const previous = [
      period({
        periodStart: monthStart(2025, 1),
        periodEnd: endOfMonth(2025, 1),
        gross: 0,
        net: 0,
      }),
    ];
    const yoy = computeYoY({ current, previous });
    expect(yoy.changePct.gross).toBeNull();
  });

  it("returns unavailable when a side has no data", () => {
    expect(computeYoY({ current: [], previous: [] }).available).toBe(false);
  });
});

/**
 * Step 12a's threshold, which the `samples/2025` backtest cannot exercise: that
 * fixture's roster only ever grows past the bar, so the cases where the warning
 * must stay quiet need their own periods.
 *
 * The bar is a disclosure threshold, not an estimate of the forecast's error —
 * at the March cut the roster moved 132 → 141 and the year in fact closed at
 * 151, so any single number offered as "how wrong this is" would be one Clarivo
 * cannot know. A roster that has not moved needs no warning either, because
 * holding it is then the best available assumption; the assumption itself is
 * stated regardless.
 */
describe("FORECAST_HOLDS_HEADCOUNT (step 12a)", () => {
  const months = (heads: readonly number[]) =>
    heads.map((headcount, i) =>
      period({
        periodStart: `2026-${String(i + 1).padStart(2, "0")}-01`,
        periodEnd: new Date(Date.UTC(2026, i + 1, 0)).toISOString().slice(0, 10),
        gross: 1000 * headcount,
        net: 800 * headcount,
        headcount,
        components: [pos("Base Salary", 1000 * headcount)],
      }),
    );

  const summaryOf = (heads: readonly number[]) => summaryFor({ periods: months(heads) });
  const has = (heads: readonly number[]) => hasCode(summaryOf(heads), "FORECAST_HOLDS_HEADCOUNT");

  it("fires when the roster has grown past the bar", () => {
    // 100 -> 110 is +10, a tenth of the opening roster.
    expect(has([100, 105, 110])).toBe(true);
  });

  it("fires on a shrinking roster too, and says so", () => {
    const s = summaryOf([100, 95, 90]);
    const w = s.warnings.find((x) => x.code === "FORECAST_HOLDS_HEADCOUNT")!;

    expect(w.detail).toContain("shrunk");
    expect(w.items).toEqual(["100 → 90 over 3 periods (-10, -10.0%)"]);
    expect(w.title).toBe("Forecast holds 90 employees for the rest of the year");
  });

  it("stays quiet on a roster that has not moved", () => {
    expect(has([100, 100, 100])).toBe(false);
    // And the assumption is still stated, because the roster is still held.
    expect(summaryOf([100, 100, 100]).assumptions).toContain(
      "Headcount held at 100 for the remaining 9 periods: no joiners or leavers are assumed.",
    );
  });

  it("stays quiet below the share, however many people that is", () => {
    // 1,000 -> 1,020 is 20 people and 2% of the roster. Holding it flat for the
    // rest of the year is not the headline on a company that size.
    expect(has([1000, 1010, 1020])).toBe(false);
  });

  it("stays quiet below two people, however large the share", () => {
    // 10 -> 11 is 10% of the roster and one person. A one-person move on a
    // ten-person company is not an assumption worth a warning.
    expect(has([10, 11])).toBe(false);
    expect(has([10, 12])).toBe(true);
  });

  it("measures first to last, not the largest swing in between", () => {
    // A roster that went up and came back is where it started. Holding it is
    // then right, and the peak is not a reason to warn.
    expect(has([100, 130, 100])).toBe(false);
  });

  it("needs two periods, because one has no movement to measure", () => {
    const s = summaryOf([100]);
    expect(hasCode(s, "FORECAST_HOLDS_HEADCOUNT")).toBe(false);
    expect(s.heldHeadcount).toMatchObject({ held: 100, periods: 1, material: false });
  });

  it("says nothing when there is nothing left to forecast", () => {
    const whole = Array.from({ length: 12 }, (_, i) => 100 + i * 5);
    const s = summaryOf(whole);

    expect(s.heldHeadcount).toBeNull();
    expect(hasCode(s, "FORECAST_HOLDS_HEADCOUNT")).toBe(false);
    expect(s.assumptions.some((a) => a.includes("Headcount held"))).toBe(false);
  });

  it("moves no projected figure either way", () => {
    // The same roster, read with the warning on and off by crossing the bar.
    // Gross per head is identical in both, so the projection is comparable: the
    // only difference is whether the assumption is disclosed.
    const quiet = summaryOf([100, 100, 100]);
    const loud = summaryOf([100, 105, 110]);

    // Each projects its own last period's gross across nine slots.
    expect(quiet.bridge.forecast.gross).toBeCloseTo(9 * 100_000, 2);
    expect(loud.bridge.forecast.gross).toBeCloseTo(9 * 110_000, 2);

    // And the warning is the only thing that differs in kind.
    expect(hasCode(quiet, "FORECAST_HOLDS_HEADCOUNT")).toBe(false);
    expect(hasCode(loud, "FORECAST_HOLDS_HEADCOUNT")).toBe(true);
  });
});

/* ------------------- the year-on-year driver bridge (PR 9.1) ------------------ */

/**
 * **A raw category delta across two years reads a bigger workforce as a pay
 * rise**, which is the one thing a driver bridge must not say. So the headcount
 * comes out first at the old cost per head and every other line is stated per
 * head.
 *
 * The acceptance figures are the US year's, reproduced in
 * `apps/web/test/review-au-us.test.ts` against the real registers; these pin
 * the algebra on numbers small enough to check by hand.
 */
describe("computeYoY drivers", () => {
  const categoryTotalsFor = (period: { components: readonly { key: string; total: number }[] }) => {
    const byKey: Record<string, { category: Category; total: number }> = {};
    const byCategory: Partial<Record<Category, number>> = {};
    for (const c of period.components) {
      const category = classifyComponent(c.key);
      // Mirrors `buildCategoryTotals`: earnings keep their sign, everything
      // else is absolute per component.
      const magnitude = EARNING_CATEGORIES.includes(category) ? c.total : Math.abs(c.total);
      byKey[c.key] = { category, total: c.total };
      byCategory[category] = (byCategory[category] ?? 0) + magnitude;
    }
    return { byCategory, byKey };
  };

  /** Twelve identical months, so every figure below is exact. */
  const year = (y: number, headcount: number, base: number, superannuation: number) =>
    [1, 2, 3].map((m) =>
      period({
        periodType: "monthly",
        periodStart: monthStart(y, m),
        periodEnd: endOfMonth(y, m),
        gross: base * headcount,
        net: base * headcount * 0.8,
        headcount,
        components: [
          pos("Base Salary", base * headcount),
          pos("Employer Super", superannuation * headcount),
          neg("Income Tax", base * headcount * 0.2),
        ],
      }),
    );

  it("is null when the caller supplies no categories", () => {
    const yoy = computeYoY({ current: year(2026, 10, 100, 10), previous: year(2025, 10, 100, 10) });
    expect(yoy.drivers).toBeNull();
  });

  it("prices a pure headcount change as headcount, and nothing else", () => {
    // 10 -> 11 people on identical pay. Per head nothing moved.
    const yoy = computeYoY({
      current: year(2026, 11, 100, 10),
      previous: year(2025, 10, 100, 10),
      employerCostFor: (period) =>
        period.components
          .filter((c) => c.key === "Employer Super")
          .reduce((t, c) => t + c.total, 0),
      categoryTotalsFor,
    });

    const drivers = yoy.drivers!;
    // 3 months x 10 people x 110 = 3,300 -> 3 x 11 x 110 = 3,630.
    expect(drivers.start).toBeCloseTo(3_300, 2);
    expect(drivers.end).toBeCloseTo(3_630, 2);
    expect(drivers.lines.map((l) => l.id)).toEqual(["headcount"]);
    expect(drivers.lines[0]!.amount).toBeCloseTo(330, 2);
  });

  it("prices a pure pay rise as pay, with the headcount line absent", () => {
    const yoy = computeYoY({
      current: year(2026, 10, 110, 10),
      previous: year(2025, 10, 100, 10),
      employerCostFor: (period) =>
        period.components
          .filter((c) => c.key === "Employer Super")
          .reduce((t, c) => t + c.total, 0),
      categoryTotalsFor,
    });

    const drivers = yoy.drivers!;
    expect(drivers.lines.map((l) => l.id)).toEqual(["base"]);
    expect(drivers.lines[0]!.amount).toBeCloseTo(300, 2);
    expect(drivers.lines[0]!.keys.map((k) => k.key)).toEqual(["Base Salary"]);
  });

  /**
   * **Both at once**, which is where a raw delta goes wrong: base rose 760 in
   * total, of which 330 is simply one more person on the old pay.
   */
  it("separates a pay rise from the people it was paid to", () => {
    const yoy = computeYoY({
      current: year(2026, 11, 110, 10),
      previous: year(2025, 10, 100, 10),
      employerCostFor: (period) =>
        period.components
          .filter((c) => c.key === "Employer Super")
          .reduce((t, c) => t + c.total, 0),
      categoryTotalsFor,
    });

    const drivers = yoy.drivers!;
    expect(drivers.start).toBeCloseTo(3_300, 2);
    expect(drivers.end).toBeCloseTo(3_960, 2);
    expect(drivers.change).toBeCloseTo(660, 2);

    const amount = (id: string) => drivers.lines.find((l) => l.id === id)?.amount ?? 0;
    expect(amount("headcount")).toBeCloseTo(330, 2);
    expect(amount("base")).toBeCloseTo(330, 2);
    expect(amount("employer_costs")).toBeCloseTo(0, 2);
    expect(drivers.lines.reduce((t, l) => t + l.amount, 0)).toBeCloseTo(660, 2);
  });

  /**
   * **Never a line for the tax inside gross.** Income Tax is an employee
   * deduction: it moves with gross, so a line for it would count the same pay
   * twice. This is what the Dashboard's old component chart did.
   */
  it("raises no line for an employee deduction", () => {
    const yoy = computeYoY({
      current: year(2026, 10, 110, 10),
      previous: year(2025, 10, 100, 10),
      categoryTotalsFor,
    });
    const keys = yoy.drivers!.lines.flatMap((l) => l.keys.map((k) => k.key));
    expect(keys).not.toContain("Income Tax");
  });

  it("withholds the bridge when a comparable slot has no categories", () => {
    const current = year(2026, 10, 110, 10);
    const previous = year(2025, 10, 100, 10);
    const blind = new Set([current[1]!.id]);
    const yoy = computeYoY({
      current,
      previous,
      categoryTotalsFor: (period) =>
        blind.has(period.id) ? (undefined as never) : categoryTotalsFor(period),
    });
    expect(yoy.drivers).toBeNull();
  });
});
