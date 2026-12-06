import { describe, it, expect } from "vitest";
import { computeMonthlyView, monthEndAccrual, type MonthlyPeriodInput } from "./monthly";

/**
 * The US year's own fortnights, as the register holds them (review PR 10 item
 * 1). Gross figures are the sums of `Gross Pay` in
 * `samples/us-biweekly-2025-2026/payroll_<start>_to_<end>.csv`, read off the
 * files rather than typed from the review, and the 9–22 Aug 2026 file is absent
 * from the sample set on purpose — it is the slot nobody uploaded.
 *
 * Net and employer costs are not asserted here: the arithmetic is one
 * apportionment applied to four figures, and gross is the one the review states
 * an acceptance figure for.
 */
const US_2026: { start: string; end: string; gross: number }[] = [
  { start: "2025-12-28", end: "2026-01-10", gross: 127_177.84 },
  { start: "2026-01-11", end: "2026-01-24", gross: 118_751.37 },
  { start: "2026-01-25", end: "2026-02-07", gross: 127_116.15 },
  { start: "2026-02-08", end: "2026-02-21", gross: 119_922.24 },
  { start: "2026-02-22", end: "2026-03-07", gross: 209_592.95 },
  { start: "2026-03-08", end: "2026-03-21", gross: 120_598.57 },
  { start: "2026-03-22", end: "2026-04-04", gross: 132_968.12 },
  { start: "2026-04-05", end: "2026-04-18", gross: 127_818.07 },
  { start: "2026-04-19", end: "2026-05-02", gross: 133_530.74 },
  { start: "2026-05-03", end: "2026-05-16", gross: 127_346.73 },
  { start: "2026-05-17", end: "2026-05-30", gross: 127_657.63 },
  { start: "2026-05-31", end: "2026-06-13", gross: 138_637.69 },
  { start: "2026-06-14", end: "2026-06-27", gross: 127_591.60 },
  { start: "2026-06-28", end: "2026-07-11", gross: 136_753.84 },
  { start: "2026-07-12", end: "2026-07-25", gross: 124_701.86 },
  { start: "2026-07-26", end: "2026-08-08", gross: 136_267.15 },
  { start: "2026-08-23", end: "2026-09-05", gross: 137_875.28 },
  { start: "2026-09-06", end: "2026-09-19", gross: 127_605.41 },
  { start: "2026-09-20", end: "2026-10-03", gross: 145_479.51 },
  { start: "2026-10-04", end: "2026-10-17", gross: 129_969.83 },
  { start: "2026-10-18", end: "2026-10-31", gross: 129_591.81 },
  { start: "2026-11-01", end: "2026-11-14", gross: 142_564.03 },
];

function usRows(): MonthlyPeriodInput[] {
  return US_2026.map((p) => ({
    label: `${p.start} to ${p.end}`,
    start: p.start,
    end: p.end,
    kind: "actual" as const,
    gross: p.gross,
    net: p.gross * 0.7,
    employerCosts: p.gross * 0.12,
    totalEmploymentCost: p.gross * 1.12,
  }));
}

const grossOf = (rows: MonthlyPeriodInput[], month: string, basis: "accrual" | "cash") =>
  computeMonthlyView(rows, { basis }).months.find((m) => m.month === month)?.gross ?? null;

describe("the monthly view of a fortnightly payroll", () => {
  const rows = usRows();

  it("reports May 2026 as the work done in May, not the three pay days in it", () => {
    // The review's acceptance figure, ±1% in its words and exact in fact.
    expect(grossOf(rows, "2026-05", "accrual")).toBeCloseTo(268_357.43, 2);

    // And what the product said before: the periods whose end date lands in
    // May, which is three of them against April's two.
    const byPeriodEnd = US_2026.filter((p) => p.end.startsWith("2026-05")).reduce(
      (a, p) => a + p.gross,
      0,
    );
    expect(byPeriodEnd).toBeCloseTo(388_535.1, 2);
    expect(
      US_2026.filter((p) => p.end.startsWith("2026-04")).reduce((a, p) => a + p.gross, 0),
    ).toBeCloseTo(260_786.19, 2);

    // The "jump" the calendar invented, and the one the accrual basis sees.
    expect((388_535.1 / 260_786.19 - 1) * 100).toBeCloseTo(49.0, 0);
    const april = grossOf(rows, "2026-04", "accrual")!;
    expect((268_357.43 / april - 1) * 100).toBeLessThan(0);
  });

  it("splits a straddling fortnight by its weekdays in each month", () => {
    // 2026-04-19 to 2026-05-02 has ten weekdays and one of them (Friday 1 May)
    // is in May, so a tenth of it is May's.
    const may = computeMonthlyView(rows, { basis: "accrual" }).months.find(
      (m) => m.month === "2026-05",
    )!;
    const straddle = may.contributions.find((c) => c.label.startsWith("2026-04-19"))!;
    expect(straddle.periodWeekdays).toBe(10);
    expect(straddle.weekdays).toBe(1);
    expect(straddle.share).toBeCloseTo(0.1, 10);

    // 2026-05-31 is a Sunday, so the fortnight starting on it contributes no
    // weekday to May and does not appear at all.
    expect(may.contributions.some((c) => c.label.startsWith("2026-05-31"))).toBe(false);
  });

  it("prices the month-end accrual at 30 September 2026", () => {
    // The review's second acceptance figure: 8 of the fortnight's 10 weekdays
    // fall on or before 30 September, and the fortnight is 145,479.51.
    const accrual = monthEndAccrual(rows, "2026-09-30")!;
    expect(accrual.weekdays).toBe(8);
    expect(accrual.gross).toBeCloseTo(116_383.61, 2);
    expect((8 / 10) * 145_479.51).toBeCloseTo(116_383.61, 2);

    // The same figure reached the other way: September's accrual basis splits
    // into what was paid in September and what was not.
    const sep = computeMonthlyView(rows, { basis: "accrual" }).months.find(
      (m) => m.month === "2026-09",
    )!;
    expect(sep.grossAccrued).toBeCloseTo(116_383.61, 2);
    expect(sep.grossPaid + sep.grossAccrued).toBeCloseTo(sep.gross, 2);
  });

  it("adds up to the same money as the periods it came from", () => {
    const total = US_2026.reduce((a, p) => a + p.gross, 0);
    for (const basis of ["accrual", "cash"] as const) {
      const view = computeMonthlyView(rows, { basis });
      const sum = view.months.reduce((a, m) => a + m.gross, 0);
      // Nothing is created and nothing is lost: a basis decides *where* the
      // money lands, never how much there is.
      expect(sum, basis).toBeCloseTo(total, 1);
    }
  });

  it("puts a whole period in one month on the cash basis", () => {
    // With no pay date mapped the cash basis is the period end, which is what
    // the product did before — so May reads the three pay days again.
    const view = computeMonthlyView(rows, { basis: "cash" });
    expect(view.payDatesKnown).toBe(false);
    expect(grossOf(rows, "2026-05", "cash")).toBeCloseTo(388_535.1, 2);
    for (const month of view.months) {
      for (const c of month.contributions) expect(c.share).toBe(1);
      expect(month.grossAccrued).toBe(0);
    }
  });

  it("follows the pay date when one is mapped", () => {
    // A fortnight ending 30 May paid on 5 June is June's cash and May's cost.
    const paid = rows.map((r) =>
      r.start === "2026-05-17" ? { ...r, payDate: "2026-06-05" } : r,
    );
    const view = computeMonthlyView(paid, { basis: "cash" });
    expect(view.payDatesKnown).toBe(true);
    expect(grossOf(paid, "2026-05", "cash")).toBeCloseTo(388_535.1 - 127_657.63, 2);

    // On the accrual basis it is still May's work — and now it is accrued at
    // 31 May rather than paid, because the money had not moved.
    const may = computeMonthlyView(paid, { basis: "accrual" }).months.find(
      (m) => m.month === "2026-05",
    )!;
    expect(may.gross).toBeCloseTo(268_357.43, 2);
    expect(may.grossAccrued).toBeCloseTo(127_657.63, 2);
  });

  it("names the weakest evidence behind a month, not the commonest", () => {
    const mixed: MonthlyPeriodInput[] = [
      { ...rows[17]!, kind: "actual" }, // 6–19 Sep
      { ...rows[18]!, kind: "estimated" }, // 20 Sep – 3 Oct
    ];
    const sep = computeMonthlyView(mixed, { basis: "accrual" }).months.find(
      (m) => m.month === "2026-09",
    )!;
    expect(sep.kind).toBe("estimated");

    const missing: MonthlyPeriodInput[] = [
      { ...rows[17]!, kind: "estimated" },
      { ...rows[18]!, kind: "missing" },
    ];
    expect(
      computeMonthlyView(missing, { basis: "accrual" }).months.find((m) => m.month === "2026-09")!
        .kind,
    ).toBe("missing");
  });

  it("says which months are short of their own weekdays rather than filling them in", () => {
    const view = computeMonthlyView(rows, { basis: "accrual" });

    // The fortnight straddling 31 December ends in 2027 and is not in this
    // year's rows, so November past the 14th and all of December are uncovered.
    expect(view.partialMonths).toContain("2026-11");
    expect(view.months.find((m) => m.month === "2026-11")!.uncoveredWeekdays).toBeGreaterThan(0);

    // August is covered — the missing upload is not in this fixture at all, so
    // the weekdays of 9–22 Aug belong to no period.
    expect(view.partialMonths).toContain("2026-08");

    // A month every period covers is not partial.
    expect(view.partialMonths).not.toContain("2026-05");
    expect(view.months.find((m) => m.month === "2026-05")!.uncoveredWeekdays).toBe(0);
  });

  it("returns nothing for a year with no periods, and no months for one", () => {
    const empty = computeMonthlyView([], { basis: "accrual" });
    expect(empty.months).toEqual([]);
    expect(empty.partialMonths).toEqual([]);
    expect(monthEndAccrual([], "2026-09-30")).toBeNull();
    // A date outside the periods' span has no month to accrue into.
    expect(monthEndAccrual(rows, "2030-01-31")).toBeNull();
  });

  it("gives a period with no weekdays in it to the month its end falls in", () => {
    // An off-cycle correction run over one weekend. Dividing by its zero
    // weekdays would be NaN, and NaN money is worse than a month out.
    const weekend: MonthlyPeriodInput[] = [
      {
        label: "30–31 May 2026",
        start: "2026-05-30",
        end: "2026-05-31",
        kind: "actual",
        gross: 1_000,
        net: 700,
        employerCosts: 120,
        totalEmploymentCost: 1_120,
      },
    ];
    const view = computeMonthlyView(weekend, { basis: "accrual" });
    expect(view.months.find((m) => m.month === "2026-05")!.gross).toBe(1_000);
  });

  it("rounds to the currency's own minor units", () => {
    const yen = rows.map((r) => ({ ...r, gross: 100_000.5 }));
    const none = computeMonthlyView(yen, { basis: "cash", decimals: 0 });
    for (const month of none.months) expect(month.gross % 1).toBe(0);
  });
});

/**
 * A monthly payroll is the control: the accrual view of a calendar-month
 * payroll must be the register itself, to the cent, or the apportionment is
 * inventing movement.
 */
describe("the monthly view of a monthly payroll", () => {
  const months: MonthlyPeriodInput[] = [
    ["2026-01-01", "2026-01-31", 400_000],
    ["2026-02-01", "2026-02-28", 405_000],
    ["2026-03-01", "2026-03-31", 398_500.25],
  ].map(([start, end, gross]) => ({
    label: `${start} to ${end}`,
    start: start as string,
    end: end as string,
    kind: "actual" as const,
    gross: gross as number,
    net: (gross as number) * 0.7,
    employerCosts: (gross as number) * 0.12,
    totalEmploymentCost: (gross as number) * 1.12,
  }));

  it("equals the register, month for month, on both bases", () => {
    for (const basis of ["accrual", "cash"] as const) {
      const view = computeMonthlyView(months, { basis });
      expect(view.months.map((m) => m.gross), basis).toEqual([400_000, 405_000, 398_500.25]);
      expect(view.partialMonths, basis).toEqual([]);
    }
  });

  it("moves money for a 26th-to-25th cycle, which is the point", () => {
    const cycle: MonthlyPeriodInput[] = [
      {
        label: "26 Dec 2025 – 25 Jan 2026",
        start: "2025-12-26",
        end: "2026-01-25",
        kind: "actual",
        gross: 310_000,
        net: 217_000,
        employerCosts: 37_200,
        totalEmploymentCost: 347_200,
      },
      {
        label: "26 Jan – 25 Feb 2026",
        start: "2026-01-26",
        end: "2026-02-25",
        kind: "actual",
        gross: 320_000,
        net: 224_000,
        employerCosts: 38_400,
        totalEmploymentCost: 358_400,
      },
    ];
    const view = computeMonthlyView(cycle, { basis: "accrual" });
    const jan = view.months.find((m) => m.month === "2026-01")!;
    // January draws from both periods, which is what "no calendar-month figure
    // anywhere" cost this company: by period end its January was the whole of
    // the first row and none of the second.
    expect(jan.contributions).toHaveLength(2);
    expect(jan.gross).toBeLessThan(310_000 + 320_000);
    expect(jan.gross).toBeGreaterThan(0);
  });
});
