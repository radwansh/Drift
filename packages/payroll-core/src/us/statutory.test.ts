import { describe, it, expect } from "vitest";
import {
  hasUsStatutoryColumns,
  runUsStatutoryCheck,
  usStatutoryKeysOf,
  type UsStatutoryInput,
  type UsYearToDate,
} from "./statutory";
import { isUsCompany, usBasis } from "./jurisdiction";
import { usRatesFor } from "./rates";

/**
 * **Review PR 5.3: the US statutory checks.**
 *
 * The review's acceptance asks for a boundary test per rule, "at exactly the
 * maximum and one cent above, including the rounding tolerance" — because the
 * one figure in the fixture year that sits one cent over a maximum, PO-0101's
 * 2025 Social Security of 10,918.21, is pure per-period rounding and must stay
 * silent. A tolerance that is wrong in either direction either floods the panel
 * or hides the real finding, and nothing else in these years distinguishes the
 * two.
 */

/** A dull, explicit formatter: `payroll-core` is pure and ICU must not decide. */
const money = (amount: number): string => {
  const [whole, fraction] = amount.toFixed(2).split(".");
  return `USD ${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
};

const US = { country: "US", currencyCode: "USD" };

/** The 2026 fortnight PO-0101 first reads over the base in. */
const CROSSING = { start: "2026-08-23", end: "2026-09-05" };

function run(
  components: Record<string, number | null>,
  over: Partial<UsStatutoryInput> = {},
  prior: Partial<UsYearToDate> = {},
) {
  const base: UsYearToDate = {
    socialSecurityEmployee: 0,
    socialSecurityEmployer: 0,
    medicareEmployee: 0,
    medicareEmployer: 0,
    electiveDeferral: 0,
    periods: 0,
    ...prior,
  };
  return runUsStatutoryCheck({
    company: US,
    period: { start: "2026-11-01", end: "2026-11-14" },
    rows: [{ employeeId: "PO-0101", components }],
    priorYearToDate: { "PO-0101": base },
    formatMoney: money,
    ...over,
  });
}

describe("usRatesFor", () => {
  it("carries the two years the fixtures cover, with the published maxima", () => {
    expect(usRatesFor("2025-06-30")?.maximumEmployeeSocialSecurityTax).toBe(10918.2);
    expect(usRatesFor("2026-06-30")?.maximumEmployeeSocialSecurityTax).toBe(11439);
    expect(usRatesFor("2026-06-30")?.electiveDeferralLimit).toBe(24500);
  });

  /**
   * The cross-check that says the pair was read correctly rather than guessed:
   * the published maximum is the published wage base times 6.2%, exactly.
   */
  it("agrees with the wage base times the rate, to the cent", () => {
    for (const date of ["2025-06-30", "2026-06-30"]) {
      const rates = usRatesFor(date)!;
      expect(rates.socialSecurityWageBase * rates.socialSecurityRate).toBeCloseTo(
        rates.maximumEmployeeSocialSecurityTax,
        6,
      );
    }
  });

  /**
   * A year the table does not carry is **not checkable**, never last year's
   * figures — the rule `au/rates.ts` is built on and the whole reason this is a
   * table.
   */
  it("answers undefined for a year nobody signed off", () => {
    expect(usRatesFor("2024-12-31")).toBeUndefined();
    expect(usRatesFor("2027-01-01")).toBeUndefined();
  });

  /** The Roth catch-up rule starts in 2026, so 2025 states no threshold. */
  it("carries the Roth catch-up threshold only for the year it applies in", () => {
    expect(usRatesFor("2025-06-30")?.rothCatchUpPriorYearWageThreshold).toBeNull();
    expect(usRatesFor("2026-06-30")?.rothCatchUpPriorYearWageThreshold).toBe(150_000);
  });
});

describe("isUsCompany and usBasis", () => {
  it("takes the stored country over the currency, in both directions", () => {
    expect(isUsCompany({ country: "US", currencyCode: "AUD" })).toBe(true);
    expect(isUsCompany({ country: "AU", currencyCode: "USD" })).toBe(false);
  });

  /**
   * `companies.currency_code` is `NOT NULL DEFAULT 'USD'`, so this branch is
   * every company that answered nothing — which is why the basis names the
   * default and why gate 2 does the real work.
   */
  it("falls back to USD, and says that USD is the default", () => {
    expect(isUsCompany({ currencyCode: "USD" })).toBe(true);
    expect(usBasis({ currencyCode: "USD" })).toContain("which is also the default");
    expect(isUsCompany({ currencyCode: "LBP" })).toBe(false);
    expect(isUsCompany(null)).toBe(false);
  });

  it("names Australia in words rather than as a code", () => {
    expect(usBasis({ country: "AU" })).toBe(
      "Based on this company being set to Australia, not the United States.",
    );
    expect(usBasis({ country: "US" })).toBe("Based on this company being set to the United States.");
  });
});

describe("usStatutoryKeysOf", () => {
  it("splits the four statutory columns by rule and by side", () => {
    const keys = usStatutoryKeysOf([
      "Employee Social Security",
      "Employer Social Security",
      "Employee Medicare",
      "Employer Medicare",
      "401(k) Pre-Tax",
      "Regular Earnings",
      "Federal Income Tax",
    ]);
    expect(keys.socialSecurityEmployee).toEqual(["Employee Social Security"]);
    expect(keys.socialSecurityEmployer).toEqual(["Employer Social Security"]);
    expect(keys.medicareEmployee).toEqual(["Employee Medicare"]);
    expect(keys.medicareEmployer).toEqual(["Employer Medicare"]);
    expect(keys.electiveDeferral).toEqual(["401(k) Pre-Tax"]);
    expect(hasUsStatutoryColumns(keys)).toBe(true);
  });

  /**
   * **A 457(b) has its own limit** under 457(e)(15) and must never be summed
   * into the 402(g) total — summing the two against one limit invents an
   * excess. `classify.ts` gives all five plans the one rule name, because for
   * *placing* a column they are the same thing, so the split is made here.
   */
  it("keeps a 457(b), a SIMPLE and a SEP out of the elective-deferral total", () => {
    const keys = usStatutoryKeysOf([
      "401(k) Pre-Tax",
      "Roth 401(k)",
      "457(b) Deferral",
      "SIMPLE IRA",
      "SEP IRA",
    ]);
    expect(keys.electiveDeferral).toEqual(["401(k) Pre-Tax", "Roth 401(k)"]);
    expect(keys.separateLimitDeferral).toEqual(["457(b) Deferral", "SIMPLE IRA", "SEP IRA"]);
  });

  /**
   * The `saved ?? classifyComponent` order, and its consequence: an admin who
   * moves a column off the statutory line has said it is not that
   * contribution, and the check stops reading it rather than overriding them.
   * The same rule as `payday-super.ts`'s gate 2.
   */
  it("drops a column a saved category moved off the statutory line", () => {
    const keys = usStatutoryKeysOf(["Employee Social Security"], {
      "Employee Social Security": "other_deduction",
    });
    expect(keys.socialSecurityEmployee).toEqual([]);
    expect(hasUsStatutoryColumns(keys)).toBe(false);
  });

  /** And a saved category that corrects the *side* moves it, rather than dropping it. */
  it("follows a saved category that corrects which side a column is on", () => {
    const keys = usStatutoryKeysOf(["FICA"], { FICA: "social_security_employer" });
    expect(keys.socialSecurityEmployer).toEqual(["FICA"]);
    expect(keys.socialSecurityEmployee).toEqual([]);
  });
});

describe("the two gates", () => {
  const OASDI = { "Employee Social Security": 669.48 };

  /**
   * Gate 1, and the loud direction of a wrong-jurisdiction match: the employer
   * with the real exposure must not be left with silence.
   */
  it("does not run for a company Clarivo does not read as American, and says so", () => {
    const report = run(OASDI, { company: { country: "AU", currencyCode: "AUD" } });
    expect(report.status).toBe("not_american");
    expect(report.findings).toEqual([]);
    expect(report.warnings[0]?.code).toBe("statutory_column_not_american");
    expect(report.warnings[0]?.message).toContain("Employee Social Security");
    expect(report.warnings[0]?.message).toContain("set to Australia, not the United States");
  });

  /** No cross-over, the other way: the AU fixture year produces no US output. */
  it("stays quiet for an Australian register with no US column", () => {
    const report = run(
      { "Ordinary Hours": 6059.73, "Superannuation Guarantee": 727.17 },
      { company: { country: "AU", currencyCode: "AUD" } },
    );
    expect(report.status).toBe("not_american");
    expect(report.warnings).toEqual([]);
  });

  /**
   * Gate 2, and it is **not** a finding: a Gross-to-Net summary carries totals
   * and no tax lines, which is a common export rather than a problem.
   */
  it("cannot run on a register with no statutory column", () => {
    const report = run({ "Gross Pay": 11024, "Net Pay": 7000 });
    expect(report.status).toBe("no_statutory_column");
    expect(report.warnings[0]?.code).toBe("american_without_statutory_column");
  });

  /**
   * **And it says nothing at all off the USD default.** A company that answered
   * no country, uploading an Australian register, reads as American only
   * because `currency_code` defaults to USD — and a "the US checks could not
   * run" notice beside the Payday Super warning that *is* the finding is noise
   * nobody asked for. `au-payroll.test.ts` is the live case.
   */
  it("stays silent about a missing column when nobody said United States", () => {
    const report = run(
      { "Ordinary Hours": 6059.73, "Superannuation Guarantee Contribution": 727.17 },
      { company: { currencyCode: "USD" } },
    );
    expect(report.status).toBe("no_statutory_column");
    expect(report.warnings).toEqual([]);
  });

  it("cannot run for a year nobody signed figures off for", () => {
    const report = run(OASDI, { period: { start: "2024-12-18", end: "2024-12-31" } });
    expect(report.status).toBe("no_rate_table");
    expect(report.message).toContain("no signed-off US figures for 2024");
  });
});

describe("the Social Security maximum", () => {
  const max = 11439;

  /** Exactly the maximum is exactly correct withholding. */
  it("says nothing at exactly the maximum", () => {
    const report = run(
      { "Employee Social Security": 669.48 },
      {},
      { socialSecurityEmployee: max - 669.48, periods: 16 },
    );
    expect(report.status).toBe("ran");
    expect(report.findings).toEqual([]);
    expect(report.message).toContain("inside the 2026 Social Security wage base");
  });

  it("flags one cent above it when only one period has been uploaded", () => {
    const report = run(
      { "Employee Social Security": 669.49 },
      {},
      { socialSecurityEmployee: max - 669.48, periods: 0 },
    );
    const finding = report.findings[0];
    expect(finding?.code).toBe("social_security_over_maximum");
    expect(finding?.severity).toBe("critical");
    expect(finding?.over).toBeCloseTo(0.01, 6);
  });

  /**
   * **The 2025 case, and the reason the tolerance exists.** PO-0101's 2025
   * Social Security is 10,918.21 against a 10,918.20 maximum: one cent across
   * 26 periods of per-period rounding. Half a cent a period is 0.13, so the
   * cent is inside it and nothing is said.
   */
  it("is silent on a cent of rounding across 26 periods", () => {
    const report = run(
      { "Employee Social Security": 418.21 },
      { period: { start: "2025-12-14", end: "2025-12-27" } },
      { socialSecurityEmployee: 10_500, periods: 25 },
    );
    expect(report.taxYear).toBe("2025");
    expect(report.findings).toEqual([]);
  });

  /** The same cent, with no periods behind it, is outside the tolerance. */
  it("is not silent on the same cent with nothing behind it", () => {
    const report = run(
      { "Employee Social Security": 10_918.21 },
      { period: { start: "2025-12-14", end: "2025-12-27" } },
    );
    expect(report.findings.map((f) => f.code)).toContain("social_security_over_maximum");
  });

  /**
   * **The review's own sentence, to the character.** The uploaded set is
   * everything up to 8 Aug 2026 — written as one span, because the check reads
   * coverage rather than a period count — so 9–22 Aug is the gap, the figure is
   * an "at least", and the gap is where the base was actually crossed.
   */
  it("reads exactly as the review wrote it, naming the missing fortnight", () => {
    const report = run(
      { "Employee Social Security": 669.48 },
      {
        period: CROSSING,
        uploadedPeriods: [{ start: "2025-12-28", end: "2026-08-08" }],
      },
      { socialSecurityEmployee: 11_401.72, periods: 16 },
    );

    expect(report.gaps).toEqual([{ start: "2026-08-09", end: "2026-08-22" }]);
    expect(report.findings[0]?.message).toBe(
      "Social Security withheld this year in the uploaded periods is USD 12,071.20, above the 2026 " +
        "maximum of USD 11,439.00 — at least USD 632.20 over. The period 9–22 Aug 2026 is not " +
        "uploaded and is the likely crossing point.",
    );
    expect(report.findings[0]?.incomplete).toBe(true);
  });

  /**
   * **`over` is this period's share, so a year's periods sum to the real
   * excess** rather than counting the first one's over-withholding six times.
   * The period after the crossing is entirely above the base, so all of it is
   * over — and the message says both figures, because 14,079.64 less 11,439.00
   * is not 669.48 and a reader checking the arithmetic has to find the other
   * number.
   */
  it("reports the cumulative excess and this period's share of it", () => {
    const report = run(
      { "Employee Social Security": 669.48 },
      { period: { start: "2026-09-06", end: "2026-09-19" } },
      { socialSecurityEmployee: 12_071.2, periods: 17 },
    );
    const finding = report.findings[0];
    expect(finding?.overYearToDate).toBeCloseTo(1301.68, 6);
    expect(finding?.over).toBeCloseTo(669.48, 6);
    expect(finding?.message).toContain("USD 1,301.68 over");
    expect(finding?.message).toContain("USD 669.48 of that is in this period");
  });

  /** A complete year drops the "at least" rather than hedging a known figure. */
  it("drops the 'at least' when nothing of the year is missing", () => {
    const report = run(
      { "Employee Social Security": 669.48 },
      {
        period: CROSSING,
        uploadedPeriods: [{ start: "2025-12-28", end: "2026-08-22" }],
      },
      { socialSecurityEmployee: 11_401.72, periods: 17 },
    );
    expect(report.gaps).toEqual([]);
    expect(report.findings[0]?.message).toContain("— USD 632.20 over.");
    expect(report.findings[0]?.message).not.toContain("at least");
  });

  /**
   * **The employer column is checked on its own** (review item 2), rather than
   * assumed to match the employee's. The two do match on these fixtures, which
   * is exactly why assuming it would never have been caught.
   */
  it("checks the employer column separately from the employee's", () => {
    const report = run(
      { "Employee Social Security": 100, "Employer Social Security": 669.48 },
      {},
      { socialSecurityEmployee: 1000, socialSecurityEmployer: 11_401.72, periods: 16 },
    );
    expect(report.findings.map((f) => f.code)).toEqual([
      "employer_social_security_over_maximum",
    ]);
    expect(report.findings[0]?.message).toContain("Employer Social Security for this employee");
    expect(report.findings[0]?.message).toContain("stops at the same wage base");
  });

  /** Both halves are money the employer reclaims, so `totals.over` carries both. */
  it("sums both halves into the money at stake", () => {
    const report = run(
      { "Employee Social Security": 669.48, "Employer Social Security": 669.48 },
      {},
      { socialSecurityEmployee: 11_401.72, socialSecurityEmployer: 11_401.72, periods: 16 },
    );
    expect(report.totals.critical).toBe(2);
    expect(report.totals.over).toBeCloseTo(1264.4, 6);
  });

  /** An export that writes a deduction negative says the same thing. */
  it("reads a negative deduction as the same magnitude", () => {
    const report = run(
      { "Employee Social Security": -669.48 },
      {},
      { socialSecurityEmployee: 11_401.72, periods: 16 },
    );
    expect(report.findings[0]?.yearToDate).toBeCloseTo(12_071.2, 6);
  });
});

describe("the elective deferral limit", () => {
  it("says nothing at exactly the limit", () => {
    const report = run({ "401(k) Pre-Tax": 500 }, {}, { electiveDeferral: 24_000, periods: 20 });
    expect(report.findings).toEqual([]);
  });

  /**
   * Above it, the message names the limit, both catch-ups and the Roth rule —
   * and says what Clarivo cannot see, rather than "fine if 50 or over", which
   * is the sentence the review forbids.
   */
  it("names the catch-ups and the Roth rule without excusing the excess", () => {
    const report = run({ "401(k) Pre-Tax": 600 }, {}, { electiveDeferral: 24_000, periods: 20 });
    const finding = report.findings[0];
    expect(finding?.code).toBe("elective_deferral_over_limit");
    expect(finding?.severity).toBe("warning");
    // "at least", because nothing earlier in the year was uploaded here.
    expect(finding?.message).toContain(
      "above the 2026 limit of USD 24,500.00 — at least USD 100.00 over",
    );
    expect(finding?.message).toContain("USD 8,000.00 from age 50");
    expect(finding?.message).toContain("USD 11,250.00 for ages 60 to 63");
    expect(finding?.message).toContain("2025 wages with this employer were above USD 150,000.00");
    expect(finding?.message).toContain("no date of birth and no prior-year wage figure");
    expect(finding?.message).not.toContain("fine if");
  });

  /** 2025 had no Roth catch-up rule, so the sentence is absent rather than wrong. */
  it("states no Roth rule for a year it did not apply in", () => {
    const report = run(
      { "401(k) Pre-Tax": 600 },
      { period: { start: "2025-12-14", end: "2025-12-27" } },
      { electiveDeferral: 23_000, periods: 25 },
    );
    expect(report.findings[0]?.message).toContain("above the 2025 limit of USD 23,500.00");
    expect(report.findings[0]?.message).not.toContain("Roth");
  });

  /**
   * A 457(b) alongside a 401(k) is not part of the same limit, so the total
   * stays under it and the register's own 457(b) column is named rather than
   * silently dropped — but only on a finding, where the omission matters.
   */
  it("does not add a 457(b) to the 402(g) total", () => {
    const report = run(
      { "401(k) Pre-Tax": 500, "457(b) Deferral": 20_000 },
      {},
      { electiveDeferral: 24_000, periods: 20 },
    );
    expect(report.findings).toEqual([]);
    expect(report.separateLimitDeferralKeys).toEqual(["457(b) Deferral"]);
  });

  it("names the separate-limit column on a finding", () => {
    const report = run(
      { "401(k) Pre-Tax": 600, "457(b) Deferral": 20_000 },
      {},
      { electiveDeferral: 24_000, periods: 20 },
    );
    expect(report.findings[0]?.message).toContain(
      "457(b) Deferral has its own limit and is not counted here",
    );
  });
});

describe("Additional Medicare", () => {
  const under = { medicareEmployee: 2_800, medicareEmployer: 2_800, periods: 25 };

  /**
   * **The wages come from the employer's column** (review item 3). The
   * employee's includes the 0.9%, so dividing it by 1.45% overstates the wages
   * — the review's own figures are 156.57 ÷ 0.0145 = 10,798.00, which is right,
   * against 206.02 ÷ 0.0145 = 14,208.28, which is not. Here the two columns
   * differ by a dime, inside the tolerance, and the figure reported is the one
   * the employer's column gives.
   */
  it("derives Medicare wages from the employer column, never the employee's", () => {
    const report = run(
      { "Employee Medicare": 105.1, "Employer Medicare": 105 },
      {},
      { ...under, medicareEmployee: 2_800, medicareEmployer: 2_800 },
    );
    const finding = report.findings.find((f) => f.code === "additional_medicare_not_withheld");
    // 2,905.00 / 1.45% = 200,344.83. The employee's 2,905.10 would say 200,351.72.
    expect(finding?.yearToDate).toBeCloseTo(200_344.83, 2);
    expect(finding?.limit).toBe(200_000);
    expect(finding?.overYearToDate).toBeCloseTo(3.1, 2);
    expect(finding?.message).toContain("still exactly 1.45% of them");
    expect(finding?.message).toContain("has no employer half");
  });

  /** Below the threshold there is nothing to withhold and nothing to say. */
  it("says nothing below the threshold", () => {
    const report = run({ "Employee Medicare": 100, "Employer Medicare": 100 }, {}, under);
    expect(report.findings).toEqual([]);
  });

  /**
   * **The acceptance for both fixture years: no flag.** The generator withholds
   * the 0.9% once PO-0101 passes $200,000, which shows up as the employee's
   * column standing above the employer's — a partial year of it included, since
   * the rule is a year-to-date one.
   */
  it("says nothing once the 0.9% is being withheld", () => {
    const report = run(
      { "Employee Medicare": 253.75, "Employer Medicare": 156.57 },
      {},
      { medicareEmployee: 3_887.52, medicareEmployer: 3_449.35, periods: 20 },
    );
    expect(report.findings).toEqual([]);
  });

  /** With no employer column there is nothing to derive the wages from. */
  it("cannot run without an employer Medicare column", () => {
    const report = run({ "Employee Medicare": 4_000 }, {}, { medicareEmployee: 4_000, periods: 20 });
    expect(report.findings).toEqual([]);
  });
});

describe("the report's own lines", () => {
  /**
   * Review item 4: the year is decided by period end because Clarivo stores no
   * pay date, and the panel says so rather than leaving a reader to assume the
   * product knows when the money moved.
   */
  it("says which year, decided how, and that the pay date is what decides", () => {
    const report = run({ "Employee Social Security": 100 });
    expect(report.taxYear).toBe("2026");
    expect(report.yearNote).toContain("placed by its end date");
    expect(report.yearNote).toContain("the pay date is what decides");
    expect(report.basis).toBe("Based on this company being set to the United States.");
  });

  /** Without a formatter, two decimals — what a pure test asserts against. */
  it("falls back to plain two-decimal figures with no formatter", () => {
    const report = runUsStatutoryCheck({
      company: US,
      period: { start: "2026-11-01", end: "2026-11-14" },
      rows: [{ employeeId: "PO-0101", components: { "Employee Social Security": 11_500 } }],
    });
    expect(report.findings[0]?.message).toContain("is 11500.00, above the 2026 maximum of 11439.00");
  });

  /**
   * A year that starts late is a floor too, and saying "the likely crossing
   * point" about four months nobody uploaded would be a guess dressed as a
   * finding.
   */
  it("words a leading gap as a floor rather than a crossing point", () => {
    const report = run(
      { "Employee Social Security": 11_500 },
      { period: { start: "2026-05-03", end: "2026-05-16" } },
    );
    expect(report.gaps).toEqual([{ start: "2026-01-01", end: "2026-05-02" }]);
    expect(report.findings[0]?.message).toContain("Nothing is uploaded for 1 Jan – 2 May 2026");
    expect(report.findings[0]?.message).not.toContain("crossing point");
  });
});
