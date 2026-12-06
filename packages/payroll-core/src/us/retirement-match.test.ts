import { describe, it, expect } from "vitest";
import {
  detectMatchGaps,
  detectMatchStopped,
  retirementSidesOf,
  type RetirementPeriod,
} from "./retirement-match";
import { classifyComponent } from "../annual/classify";

/**
 * **Review PR 5.4: the employer match stopped while the employee kept
 * deferring.**
 *
 * U3: PO-0104 defers 118.27 in five consecutive periods, 19 Apr to 27 Jun 2026,
 * and the match is 0.00 after months of a match. The rule has two halves,
 * because one period of the gap looks different from the other four: pairwise,
 * only the period it *stopped* in has a non-zero previous match, and the
 * remaining four are zero on both sides. The series half is what sees those.
 */

const money = (amount: number) => `USD ${amount.toFixed(2)}`;

/** PO-0104's columns, as the US registers spell them. */
const row = (deferral: number | null, match: number | null) => ({
  "401(k) Pre-Tax": deferral,
  "401(k) Employer Match": match,
  "Regular Earnings": 2080,
});

describe("retirementSidesOf", () => {
  it("pairs the two 401(k) columns and leaves everything else alone", () => {
    const sides = retirementSidesOf(row(118.27, 118.27), classifyComponent);
    expect(sides.deferral).toBeCloseTo(118.27, 4);
    expect(sides.deferralKeys).toEqual(["401(k) Pre-Tax"]);
    expect(sides.match).toBeCloseTo(118.27, 4);
    expect(sides.matchKeys).toEqual(["401(k) Employer Match"]);
  });

  it("sums every column on a side", () => {
    const sides = retirementSidesOf(
      { "401(k) Pre-Tax": 100, "Roth 401(k)": 50, "401(k) Employer Match": 75 },
      classifyComponent,
    );
    expect(sides.deferral).toBeCloseTo(150, 4);
    expect(sides.deferralKeys).toHaveLength(2);
  });

  /**
   * A column with a blank cell is a column that is **there**, which is what
   * tells 0.00 from a column that has gone off the register — the one
   * distinction the message needs.
   */
  it("keeps a blank column present while adding nothing to its side", () => {
    const sides = retirementSidesOf(row(118.27, null), classifyComponent);
    expect(sides.match).toBe(0);
    expect(sides.matchKeys).toEqual(["401(k) Employer Match"]);
  });

  it("reads a negative deduction as the same magnitude", () => {
    expect(retirementSidesOf(row(-118.27, 118.27), classifyComponent).deferral).toBeCloseTo(
      118.27,
      4,
    );
  });

  /**
   * **The saved category is the pairing**, which is why review item 2's rule
   * column is not needed: an answer given in the wizard already carries the
   * only fact this rule asks for. Moving a column off retirement takes it out,
   * exactly as moving a column off the employer-super line takes it out of the
   * Payday Super check.
   */
  it("follows a saved category, in and out", () => {
    const categoryOf = (key: string) =>
      key === "Pension AVC"
        ? ("retirement_employee" as const)
        : key === "401(k) Pre-Tax"
          ? ("other_deduction" as const)
          : classifyComponent(key);

    const sides = retirementSidesOf(
      { "401(k) Pre-Tax": 118.27, "Pension AVC": 50, "401(k) Employer Match": 118.27 },
      categoryOf,
    );
    expect(sides.deferralKeys).toEqual(["Pension AVC"]);
    expect(sides.deferral).toBeCloseTo(50, 4);
  });

  /**
   * **And an Australian register pairs nothing**, with no country gate anywhere
   * near it. `Salary Sacrifice (Superannuation)` is `other_deduction` by
   * `au-salary-sacrifice-super` and the compulsory guarantee is
   * `social_security_employer`, so there is no AU version of this rule to turn
   * off — which is the review's instruction and the reason the gate is the
   * register.
   */
  it("pairs nothing on an Australian register", () => {
    const sides = retirementSidesOf(
      {
        "Ordinary Hours": 6059.73,
        "Salary Sacrifice (Superannuation)": 500,
        "Superannuation Guarantee Contribution": 727.17,
      },
      classifyComponent,
    );
    expect(sides.deferralKeys).toEqual([]);
    expect(sides.matchKeys).toEqual([]);
  });
});

describe("detectMatchStopped", () => {
  /** The period the gap opens in: 122.27 last fortnight, 0.00 this one. */
  it("names both figures and what to check", () => {
    const finding = detectMatchStopped(row(118.27, 0), row(122.27, 122.27), {
      categoryOf: classifyComponent,
      formatMoney: money,
    });

    expect(finding?.description).toBe(
      "The employee is still deferring USD 118.27 to a retirement plan, but the employer " +
        "contribution has gone from USD 122.27 to USD 0.00. Check the plan's match formula and " +
        "the pay item.",
    );
    expect(finding?.columnGone).toBe(false);
  });

  it("says so when the employer column has gone off the register", () => {
    const finding = detectMatchStopped(
      { "401(k) Pre-Tax": 118.27 },
      row(122.27, 122.27),
      { categoryOf: classifyComponent, formatMoney: money },
    );
    expect(finding?.columnGone).toBe(true);
    expect(finding?.description).toContain("The employer column is no longer on the register.");
  });

  it("says nothing while the match continues", () => {
    expect(
      detectMatchStopped(row(118.27, 118.27), row(118.27, 118.27), {
        categoryOf: classifyComponent,
      }),
    ).toBeNull();
  });

  /**
   * The pair is the point. An employee who stopped deferring has no missing
   * contribution — they left the plan, which is theirs to do.
   */
  it("says nothing when the employee stopped deferring too", () => {
    expect(
      detectMatchStopped(row(0, 0), row(118.27, 118.27), { categoryOf: classifyComponent }),
    ).toBeNull();
  });

  /** A company that has never matched is not a company that stopped. */
  it("says nothing where there was never a match", () => {
    expect(
      detectMatchStopped(row(118.27, 0), row(118.27, 0), { categoryOf: classifyComponent }),
    ).toBeNull();
  });

  /** Half a cent of rounding is not a contribution, and not a deferral. */
  it("ignores an amount below the currency's smallest unit", () => {
    expect(
      detectMatchStopped(row(118.27, 0.004), row(118.27, 118.27), {
        categoryOf: classifyComponent,
        quantum: 0.01,
      }),
    ).not.toBeNull();
    expect(
      detectMatchStopped(row(0.004, 0), row(118.27, 118.27), {
        categoryOf: classifyComponent,
        quantum: 0.01,
      }),
    ).toBeNull();
  });

  /** Without a formatter, two decimals — what a pure test asserts against. */
  it("falls back to plain two-decimal figures", () => {
    expect(
      detectMatchStopped(row(118.27, 0), row(122.27, 122.27), { categoryOf: classifyComponent })
        ?.description,
    ).toContain("deferring 118.27 to a retirement plan");
  });
});

describe("detectMatchGaps", () => {
  /** PO-0104's 2026, in the order the registers landed. */
  const series: RetirementPeriod[] = [
    { deferral: 114.27, match: 114.27 },
    { deferral: 118.27, match: 118.27 },
    { deferral: 122.27, match: 122.27 },
    { deferral: 118.27, match: 0 },
    { deferral: 118.27, match: 0 },
    { deferral: 118.27, match: 0 },
    { deferral: 118.27, match: 0 },
    { deferral: 118.27, match: 0 },
    { deferral: 118.27, match: 118.27 },
  ];

  it("flags every period of the gap, not only the one it opened in", () => {
    const gaps = detectMatchGaps(series, { formatMoney: money });
    expect(gaps.map((g) => g.index)).toEqual([3, 4, 5, 6, 7]);
    expect(gaps[0]?.description).toBe(
      "The employee deferred USD 118.27 to a retirement plan in this period with no employer " +
        "contribution beside it, in a range where other periods have both.",
    );
  });

  /**
   * **The condition that keeps this off most companies.** A company that has
   * never matched is not withholding a contribution, and flagging every period
   * of every such employee would be a rule about somebody else's plan design.
   */
  it("says nothing for a company that has never matched", () => {
    expect(
      detectMatchGaps([
        { deferral: 118.27, match: 0 },
        { deferral: 118.27, match: 0 },
        { deferral: 118.27, match: 0 },
      ]),
    ).toEqual([]);
  });

  it("ignores periods where nothing was deferred", () => {
    const gaps = detectMatchGaps([
      { deferral: 100, match: 100 },
      { deferral: 0, match: 0 },
      { deferral: 100, match: 0 },
    ]);
    expect(gaps.map((g) => g.index)).toEqual([2]);
  });

  it("says nothing on an empty series", () => {
    expect(detectMatchGaps([])).toEqual([]);
  });
});
