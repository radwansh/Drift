import { describe, it, expect } from "vitest";
import {
  basePayOf,
  countWorkingDays,
  detectPartPeriodPay,
  isPartPeriod,
  workingDayShare,
} from "./part-period";
import type { Category } from "./annual/types";

/**
 * **Review PR 5.9: a joiner or a leaver paid for the whole period.**
 *
 * Every figure below is checked against the Australian fiscal-year fixtures
 * rather than invented, because the rule's only defence is that it agrees with
 * a register that is right:
 *
 *   - September 2026 has **22** working days. Darren Pike left on the 18th and
 *     was employed for **14** of them. His September base is
 *     `6,059.73 x 14/22 = 3,856.19` to the cent, where 6,059.73 is his **July**
 *     base. His August base is 5,220.69 — a construction register's ordinary
 *     hours move — and 3,856.19 is below that as well, so the rule is silent
 *     against either neighbour. The overpaid figures below are the
 *     counterfactual: the same employee paid 6,059.73 for that part month.
 *   - The August 2026 joiners started on **Monday 3 August**. The 1st and 2nd
 *     are a Saturday and a Sunday, so their share is **1.000** and the rule
 *     says nothing. A calendar-day rule would read 29/31 and raise three
 *     findings against a correct register.
 *   - October 2026 has **22**, and Ella Whitford (hired the 6th) was employed
 *     for **19**. Her October base is 7,340.91 against a November 8,500.00:
 *     `8,500.00 x 19/22 = 7,340.91`, again exactly.
 */

/** AUD with grouping, injected: `payroll-core` knows no currency. */
const money = (amount: number) => {
  const [whole = "0", cents = "00"] = amount.toFixed(2).split(".");
  return `AUD ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${cents}`;
};

const SEPTEMBER = { start: "2026-09-01", end: "2026-09-30" };
const AUGUST = { start: "2026-08-01", end: "2026-08-31" };
const OCTOBER = { start: "2026-10-01", end: "2026-10-31" };

describe("countWorkingDays", () => {
  it("counts Monday to Friday inclusively, both ends", () => {
    expect(countWorkingDays(SEPTEMBER.start, SEPTEMBER.end)).toBe(22);
    expect(countWorkingDays(AUGUST.start, AUGUST.end)).toBe(21);
    expect(countWorkingDays(OCTOBER.start, OCTOBER.end)).toBe(22);
  });

  it("counts a single weekday as one, and a weekend as none", () => {
    // 3 August 2026 is a Monday; the 1st and 2nd are the weekend before it.
    expect(countWorkingDays("2026-08-03", "2026-08-03")).toBe(1);
    expect(countWorkingDays("2026-08-01", "2026-08-02")).toBe(0);
  });

  it("is zero for a reversed range and for anything that is not a date", () => {
    expect(countWorkingDays("2026-09-30", "2026-09-01")).toBe(0);
    expect(countWorkingDays("", "2026-09-30")).toBe(0);
    expect(countWorkingDays("2026-09", "2026-09-30")).toBe(0);
    expect(countWorkingDays("not a date", "also not")).toBe(0);
  });

  it("drops a holiday that falls on a weekday, and ignores one on a weekend", () => {
    // 5 October 2026 is a Monday. 3 October is a Saturday and already out.
    expect(countWorkingDays(OCTOBER.start, OCTOBER.end, ["2026-10-05"])).toBe(21);
    expect(countWorkingDays(OCTOBER.start, OCTOBER.end, ["2026-10-03"])).toBe(22);
  });
});

describe("workingDayShare", () => {
  it("is null for a period holding neither date", () => {
    expect(
      workingDayShare(SEPTEMBER, { hireDate: "2021-02-15", terminationDate: null }),
    ).toBeNull();
    expect(workingDayShare(SEPTEMBER, {})).toBeNull();
  });

  it("reads Darren Pike's final September as 14 of 22", () => {
    const share = workingDayShare(SEPTEMBER, {
      hireDate: "2021-02-15",
      terminationDate: "2026-09-18",
    });
    expect(share).not.toBeNull();
    expect(share?.employedDays).toBe(14);
    expect(share?.periodDays).toBe(22);
    expect(share?.reason).toBe("left");
    expect(share?.date).toBe("2026-09-18");
  });

  it("gives the August joiners a share of exactly 1", () => {
    const share = workingDayShare(AUGUST, { hireDate: "2026-08-03" });
    expect(share).not.toBeNull();
    expect(share?.employedDays).toBe(21);
    expect(share?.periodDays).toBe(21);
    expect(share?.share).toBe(1);
    expect(share?.reason).toBe("hired");
  });

  it("reads Ella Whitford's first October as 19 of 22", () => {
    const share = workingDayShare(OCTOBER, { hireDate: "2026-10-06" });
    expect(share?.employedDays).toBe(19);
    expect(share?.periodDays).toBe(22);
  });

  it("names the hire when a period holds both dates", () => {
    const share = workingDayShare(SEPTEMBER, {
      hireDate: "2026-09-07",
      terminationDate: "2026-09-18",
    });
    // 7 Sep is a Monday, 18 Sep a Friday: two whole working weeks.
    expect(share?.employedDays).toBe(10);
    expect(share?.reason).toBe("hired");
    expect(share?.date).toBe("2026-09-07");
  });

  it("drops a holiday inside the employed span from both halves", () => {
    const plain = workingDayShare(SEPTEMBER, { terminationDate: "2026-09-18" });
    // 14 September 2026 is a Monday, inside the span.
    const holiday = workingDayShare(SEPTEMBER, { terminationDate: "2026-09-18" }, ["2026-09-14"]);
    expect(plain?.employedDays).toBe(14);
    expect(plain?.periodDays).toBe(22);
    expect(holiday?.employedDays).toBe(13);
    expect(holiday?.periodDays).toBe(21);
  });
});

describe("basePayOf", () => {
  it("totals the base components and leaves everything else", () => {
    expect(
      basePayOf({
        "Ordinary Hours": 6059.73,
        "Site Allowance": 420,
        "PAYG Withholding": -1500,
        "Ordinary Hours - Qty": null,
      }),
    ).toBeCloseTo(6059.73, 4);
  });

  it("takes the company's own answer when one is supplied", () => {
    const categoryOf = (key: string): Category =>
      key === "Site Allowance" ? "base_salary" : "allowance";
    expect(basePayOf({ "Ordinary Hours": 100, "Site Allowance": 420 }, categoryOf)).toBe(420);
  });
});

describe("detectPartPeriodPay", () => {
  /** Darren Pike's September, as the register actually pays it. */
  const pike = {
    period: SEPTEMBER,
    hireDate: "2021-02-15",
    terminationDate: "2026-09-18",
    fullPeriodComponents: { "Ordinary Hours": 6059.73 },
  };

  it("says nothing about a final period that is properly prorated", () => {
    const finding = detectPartPeriodPay(
      { ...pike, components: { "Ordinary Hours": 3856.19 } },
      { formatMoney: money },
    );
    expect(finding).toBeNull();
  });

  it("says nothing when the share is 1, however late in the period the hire is", () => {
    // Monday 3 August: employed for every working day of the month.
    const finding = detectPartPeriodPay(
      {
        period: AUGUST,
        hireDate: "2026-08-03",
        components: { "Ordinary Hours": 5200 },
        fullPeriodComponents: { "Ordinary Hours": 5200 },
      },
      { formatMoney: money },
    );
    expect(finding).toBeNull();
  });

  it("flags a leaver paid a whole period, and names both figures", () => {
    const finding = detectPartPeriodPay(
      { ...pike, components: { "Ordinary Hours": 6059.73 } },
      { formatMoney: money },
    );
    expect(finding).not.toBeNull();
    expect(finding?.employedDays).toBe(14);
    expect(finding?.periodDays).toBe(22);
    expect(finding?.expected).toBe(3856.19);
    expect(finding?.actual).toBeCloseTo(6059.73, 4);
    expect(finding?.over).toBe(2203.54);
    expect(finding?.description).toContain("Left 18 Sep 2026");
    expect(finding?.description).toContain(
      "14/22 working days = AUD 3,856.19 expected; AUD 2,203.54 over.",
    );
  });

  it("flags Ella Whitford's October when her base is a full period's", () => {
    const finding = detectPartPeriodPay(
      {
        period: OCTOBER,
        hireDate: "2026-10-06",
        components: { "Ordinary Hours": 8500 },
        fullPeriodComponents: { "Ordinary Hours": 8500 },
      },
      { formatMoney: money },
    );
    expect(finding?.reason).toBe("hired");
    expect(finding?.expected).toBe(7340.91);
    expect(finding?.over).toBe(1159.09);
    expect(finding?.description).toContain("Hired 6 Oct 2026");
    expect(finding?.description).toContain(
      "19/22 working days = AUD 7,340.91 expected; AUD 1,159.09 over.",
    );
  });

  it("says nothing when there is no full period to compare against", () => {
    const finding = detectPartPeriodPay(
      { ...pike, components: { "Ordinary Hours": 6059.73 }, fullPeriodComponents: {} },
      { formatMoney: money },
    );
    expect(finding).toBeNull();
  });

  it("says nothing when the period holds neither a hire nor a termination", () => {
    const finding = detectPartPeriodPay(
      {
        period: SEPTEMBER,
        hireDate: "2021-02-15",
        components: { "Ordinary Hours": 6059.73 },
        fullPeriodComponents: { "Ordinary Hours": 6059.73 },
      },
      { formatMoney: money },
    );
    expect(finding).toBeNull();
  });

  it("says nothing about a cent less than a full period", () => {
    const finding = detectPartPeriodPay(
      { ...pike, components: { "Ordinary Hours": 6059.72 } },
      { formatMoney: money },
    );
    expect(finding).toBeNull();
  });

  it("says nothing when the proration rounds to the same cent", () => {
    // 21 of 22 working days against ten cents: 0.0955 rounds back to 0.10, so
    // there is no overpayment to state.
    const finding = detectPartPeriodPay(
      {
        period: OCTOBER,
        hireDate: "2026-10-02",
        components: { "Ordinary Hours": 0.1 },
        fullPeriodComponents: { "Ordinary Hours": 0.1 },
      },
      { formatMoney: money },
    );
    expect(finding?.employedDays ?? 21).toBe(21);
    expect(finding).toBeNull();
  });

  it("takes the company's own categories for what base pay is", () => {
    const categoryOf = (key: string): Category =>
      key === "Site Allowance" ? "base_salary" : "allowance";
    const finding = detectPartPeriodPay(
      {
        ...pike,
        components: { "Ordinary Hours": 0, "Site Allowance": 6059.73 },
        fullPeriodComponents: { "Site Allowance": 6059.73 },
      },
      { categoryOf, formatMoney: money },
    );
    expect(finding?.actual).toBeCloseTo(6059.73, 4);
    expect(finding?.over).toBe(2203.54);
  });

  /**
   * **PO-0105, the finding that made the measure like-for-like.** His final
   * fortnight pays 40 regular hours and USD 1,107.60 — exactly the 5 of 10
   * working days he was employed for — and beside it USD 1,273.74 of PTO Pay,
   * the payout of unused leave. The classifier reads both columns as base pay
   * under the same `salary-bare` rule as "Salary" itself, so totalled his base
   * reads 2,381.34 against the previous fortnight's 2,215.20 and a correct
   * final pay looked like an overpayment.
   */
  it("ignores a leave payout the full period has no heading for", () => {
    const finding = detectPartPeriodPay(
      {
        period: { start: "2025-07-13", end: "2025-07-26" },
        hireDate: "2023-03-06",
        terminationDate: "2025-07-18",
        components: { "Regular Earnings": 1107.6, "PTO Pay": 1273.74, "Holiday Pay": 0 },
        fullPeriodComponents: { "Regular Earnings": 1993.68, "Holiday Pay": 221.52 },
      },
      { formatMoney: (n) => `USD ${n.toFixed(2)}` },
    );
    expect(finding).toBeNull();
  });

  it("names the headings it compared, and totals only those", () => {
    const finding = detectPartPeriodPay(
      {
        ...pike,
        components: { "Ordinary Hours": 6059.73, "Unused Annual Leave on Termination": 4000 },
      },
      { formatMoney: money },
    );
    // The payout is `other_earning` and never was base pay; the point of the
    // assertion is that `actual` is the compared headings' total and nothing
    // else, so a reader can check the figure against the two columns named.
    expect(finding?.comparedKeys).toEqual(["Ordinary Hours"]);
    expect(finding?.actual).toBeCloseTo(6059.73, 4);
  });

  it("does not count a heading the full period prints as zero", () => {
    const finding = detectPartPeriodPay(
      {
        ...pike,
        components: { "Ordinary Hours": 6059.73, "Annual Leave": 2000 },
        fullPeriodComponents: { "Ordinary Hours": 6059.73, "Annual Leave": 0 },
      },
      { formatMoney: money },
    );
    expect(finding?.comparedKeys).toEqual(["Ordinary Hours"]);
    expect(finding?.actual).toBeCloseTo(6059.73, 4);
    expect(finding?.over).toBe(2203.54);
  });

  it("falls back to two plain decimals with no formatter", () => {
    const finding = detectPartPeriodPay({
      ...pike,
      components: { "Ordinary Hours": 6059.73 },
    });
    expect(finding?.description).toContain("= 3856.19 expected; 2203.54 over.");
  });
});

/**
 * **A part period is not a sample**, and three callers ask the question
 * without wanting the arithmetic: the duplicate-payment median must not take
 * a fraction of a month's pay as a month's pay.
 */
describe("isPartPeriod", () => {
  const august = { start: "2024-08-01", end: "2024-08-31" };

  it("is true for the period holding the hire date", () => {
    expect(isPartPeriod(august, { hireDate: "2024-08-29" })).toBe(true);
  });

  it("is true for the period holding the termination date", () => {
    expect(isPartPeriod(august, { terminationDate: "2024-08-12" })).toBe(true);
  });

  it("includes both ends of the window", () => {
    expect(isPartPeriod(august, { hireDate: "2024-08-01" })).toBe(true);
    expect(isPartPeriod(august, { hireDate: "2024-08-31" })).toBe(true);
  });

  it("is false for a full period, whichever side the dates fall", () => {
    // Somebody hired before the period and still employed after it: the whole
    // month is theirs, and it is an ordinary sample.
    expect(isPartPeriod(august, { hireDate: "2021-03-01" })).toBe(false);
    expect(isPartPeriod(august, { hireDate: "2024-09-02" })).toBe(false);
    expect(isPartPeriod(august, { terminationDate: "2024-07-31" })).toBe(false);
  });

  it("is false when neither date is mapped", () => {
    // A company that mapped no dates gets the rule as it was, not a guess.
    expect(isPartPeriod(august, {})).toBe(false);
    expect(isPartPeriod(august, { hireDate: null, terminationDate: null })).toBe(false);
  });

  it("agrees with workingDayShare about which periods are part periods", () => {
    // The two must not disagree: `workingDayShare` returning null and
    // `isPartPeriod` returning false are the same statement, and the second
    // exists only to answer it without counting days.
    const cases = [
      { hireDate: "2024-08-29" },
      { terminationDate: "2024-08-12" },
      { hireDate: "2021-03-01" },
      {},
    ];
    for (const dates of cases) {
      expect(isPartPeriod(august, dates)).toBe(workingDayShare(august, dates) !== null);
    }
  });
});
