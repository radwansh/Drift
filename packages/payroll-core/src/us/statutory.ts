import { classifyComponentWithReason } from "../annual/classify";
import { addDays } from "../annual/dates";
import type { Category } from "../annual/types";
import { formatDateRange } from "../date-text";
import { minorUnits, roundToMinorUnits, smallestUnit } from "../money";
import {
  isUsCompany,
  isUsCompanyByCountry,
  US_CURRENCY_CODE,
  usBasis,
} from "./jurisdiction";
import type { JurisdictionCompany } from "../au/jurisdiction";
import { usRatesFor, type UsRates } from "./rates";

/**
 * The US statutory checks (review PR 5.3, `docs/US_PAYROLL_SPEC.md` sections 2,
 * 3 and 8).
 *
 * **What it reports is a figure from the uploaded registers, never a legal
 * conclusion.** US spec section 8 draws the same line AU spec section 8 draws,
 * and `au/payday-super.ts`'s doc comment is the precedent this one follows:
 *
 *   - "Social Security withheld in the uploaded periods is above the 2026
 *     maximum" is a finding.
 *   - "This employer under-withheld", "this payroll is non-compliant" and "this
 *     is a breach" are legal conclusions, and the product must not state them.
 *
 * Three things make every figure here a **floor** rather than a total, and the
 * wording has to carry that:
 *
 *   1. **Clarivo sees the periods somebody uploaded**, not the year. The US
 *      fixture has 9–22 Aug 2026 missing on purpose, and that is the period
 *      PO-0101 actually crosses the wage base in. Every year-to-date sentence
 *      says "in the uploaded periods", and says "at least" where a day of the
 *      year before this period is not covered.
 *   2. **Clarivo holds no pay date.** The limits apply to wages *paid* in the
 *      year; a period is placed by its **end date** until review PR 5.8 stores
 *      a pay date, and `yearNote` says so.
 *   3. **Rounding accrues per period.** PO-0101's 2025 Social Security totals
 *      10,918.21 against a 10,918.20 maximum — one cent, from 26 periods of
 *      per-period rounding, and not a finding. The tolerance is **half a cent
 *      per period uploaded**, which is the review's own figure.
 *
 * And the things no payroll register can settle, which are therefore never
 * asserted: whether a deduction is Section 125 (so the check tests the **tax
 * withheld**, not the wages); an employee's age, so a catch-up is named as a
 * mechanism rather than an excuse; their prior-year wages with this employer,
 * so the Roth catch-up rule is stated and never applied; and whether an
 * employee's "Exempt" status survives the FLSA duties tests, which is review
 * PR 5.5's rule and not this one's.
 *
 * **FUTA and SUTA are not here.** Review item 7 makes them optional (P2); see
 * `rates.ts` for the figures the review states and what has to be re-read
 * before they are trusted.
 */

/* ------------------------------ what it found ----------------------------- */

/** Why the check did not run at all. Mirrors `PaydaySuperStatus`. */
export type UsStatutoryStatus =
  | "ran"
  /** Gate 1: the company is not American, as far as Clarivo can tell. */
  | "not_american"
  /** Gate 2: no column on this register is a US statutory column. */
  | "no_statutory_column"
  /** No signed-off figures for the tax year the period ends in. */
  | "no_rate_table";

export type UsStatutoryWarningCode =
  /**
   * The register carries OASDI, Medicare or 401(k) columns but Clarivo does not
   * read the company as American. The worse of the two wrong-jurisdiction
   * directions, for the same reason as `super_column_not_american`: the
   * employer with the real exposure gets nothing and never learns why.
   */
  | "statutory_column_not_american"
  /**
   * Clarivo reads the company as American but nothing on the register is a
   * statutory column, so there is nothing to check. Normal, not a finding: a
   * Gross-to-Net summary carries totals and no tax lines.
   */
  | "american_without_statutory_column";

export interface UsStatutoryWarning {
  code: UsStatutoryWarningCode;
  message: string;
}

export type UsStatutoryFindingCode =
  /** Employee OASDI withheld this year is above the year's maximum. */
  | "social_security_over_maximum"
  /** The employer's own OASDI column, checked separately (review item 2). */
  | "employer_social_security_over_maximum"
  /** Section 402(g)(1) elective deferrals above the year's limit. */
  | "elective_deferral_over_limit"
  /** Medicare wages past $200,000 with the employee's Medicare still at 1.45%. */
  | "additional_medicare_not_withheld";

export interface UsStatutoryFinding {
  code: UsStatutoryFindingCode;
  employeeId: string;
  severity: "critical" | "warning";
  /**
   * The year-to-date figure the finding is about, across the uploaded periods
   * including this one. A **floor** when `incomplete`.
   *
   * For `additional_medicare_not_withheld` this is Medicare **wages**, derived
   * from the employer's Medicare column; everywhere else it is a tax or a
   * deduction, because the review's rule is to test the amount withheld.
   */
  yearToDate: number;
  /** The maximum, limit or threshold `yearToDate` was measured against. */
  limit: number;
  /**
   * The money this **period** puts at stake: the part of `overYearToDate` that
   * is not already in the periods before it. Review PR 9.3's rule — an
   * exception says how much money is involved — and the figure that sums
   * across a year's periods to the real excess rather than counting the first
   * period's over-withholding six times.
   */
  over: number;
  /** The same, cumulative across the uploaded periods. */
  overYearToDate: number;
  /** True when a day of the year before this period is not uploaded. */
  incomplete: boolean;
  /** One sentence a payroll admin can act on. Never a legal conclusion. */
  message: string;
}

export interface UsStatutoryReport {
  status: UsStatutoryStatus;
  /** Why the company was, or was not, treated as American — in words. */
  basis: string;
  /** The calendar year the period's end date falls in. */
  taxYear: string | null;
  /** The figures used, when the check ran. */
  rates: UsRates | null;
  /** Review item 4: which year, decided how, in words. */
  yearNote: string;
  /**
   * Days of the tax year, before this period starts, that no uploaded period
   * covers. Non-empty is what turns every total into an "at least".
   */
  gaps: { start: string; end: string }[];
  /**
   * Deferral columns left **out** of the 402(g) total because they have their
   * own limit — a 457(b), SIMPLE or SEP column. Named rather than summed, so a
   * reader can see which bucket a figure does not include.
   */
  separateLimitDeferralKeys: string[];
  warnings: UsStatutoryWarning[];
  findings: UsStatutoryFinding[];
  totals: {
    critical: number;
    warning: number;
    /**
     * `over` summed across this period's findings — both halves of Social
     * Security, deliberately: the employee's was withheld from them and the
     * employer's was paid on top, and the employer reclaims both.
     */
    over: number;
  };
  /** The headline, in the panel's voice. */
  message: string;
}

/* ------------------------------- the input -------------------------------- */

export interface UsStatutoryRow {
  employeeId: string;
  components: Readonly<Record<string, number | null>>;
}

/**
 * What an employee's earlier uploaded periods in this tax year add up to.
 *
 * Every figure is the **sum of every row** of those periods, not one row per
 * employee: `payroll_periods.total_gross` sums every row too, so a duplicate
 * employee row is included for the same reason the Employee File includes it
 * (CLAUDE.md, "Duplicate employee rows: three answers"). What is de-duplicated
 * upstream is the **period** — a re-upload of the same dates must not be
 * counted twice, which would manufacture a critical finding out of nothing.
 */
export interface UsYearToDate {
  socialSecurityEmployee: number;
  socialSecurityEmployer: number;
  medicareEmployee: number;
  medicareEmployer: number;
  electiveDeferral: number;
  /**
   * How many of this year's periods this employee has a row in, for the
   * rounding tolerance. Per employee rather than per company, because a
   * mid-year starter has accrued fewer periods of rounding.
   */
  periods: number;
}

export interface UsStatutoryInput {
  company: JurisdictionCompany;
  /** The period being uploaded, YYYY-MM-DD. */
  period: { start: string; end: string };
  rows: readonly UsStatutoryRow[];
  /** Saved `component_categories`, which win on the category. */
  answeredCategories?: Readonly<Record<string, Category>>;
  /**
   * Year-to-date figures from the periods already uploaded, per employee id.
   * Absent means Clarivo holds no earlier period of this year — which is
   * itself worth saying, so `gaps` says it.
   */
  priorYearToDate?: Readonly<Record<string, UsYearToDate>>;
  /**
   * The periods of this tax year already uploaded, so the check can see which
   * days of the year it cannot account for. Company-level, not per employee: a
   * period nobody uploaded is missing for everyone, while an employee with no
   * row in an uploaded period was simply not paid in it.
   */
  uploadedPeriods?: readonly { start: string; end: string }[];
  /**
   * How to print an amount. `payroll-core` is pure and knows no currency, so
   * the formatter is injected — the same arrangement `AnomalyOptions`,
   * `TerminationPayOptions` and `ExemptOvertimeOptions` use, and the reason
   * every figure in a message reads "USD 11,439.00" the way the screens do
   * rather than "11439". Omitted, it falls back to two decimals, which is what
   * a pure test wants to assert against.
   */
  formatMoney?: (amount: number) => string;
}

/* ---------------------------- finding the columns -------------------------- */

/**
 * The rule names the checks key off, exactly as review item 2 requires: "use
 * the classifier's rule name from 3.1 (`us-social-security` versus
 * `us-medicare`), not a second word list". A rule name is a decision
 * `classify.ts` already made and `us-vocabulary.test.ts` already pins; a second
 * word list here would be a second thing to keep in step with it.
 */
const US_SOCIAL_SECURITY_RULE = "us-social-security";
const US_MEDICARE_RULE = "us-medicare";
const US_DEFERRAL_RULE = "us-401k-deferral";

/**
 * Deferral plans that are **not** section 402(g) plans, and so not part of the
 * elective-deferral total.
 *
 * This is the one place a word test is unavoidable, and the reason is worth
 * stating: `US.retirementPlan` in `classify.ts` claims `401(k)`, `403(b)`,
 * `457(b)`, SIMPLE and SEP with the single rule `us-401k-deferral`, because for
 * *placing a column* they are all the employee's deferral. For *checking a
 * limit* they are not: a governmental 457(b) has its own limit under
 * 457(e)(15), so summing a 401(k) and a 457(b) against one 402(g) limit
 * invents an excess, and SIMPLE's own limit is lower, so summing it in hides
 * one. The classifier is left alone — the spec's own section 4.1 table pins
 * that rule name for all five — and the split is made here, where the limit is.
 */
const SEPARATE_LIMIT_PLAN = /\b457 ?b\b|\bsimple ira\b|\bsep ira\b/;

export interface UsStatutoryKeys {
  socialSecurityEmployee: string[];
  socialSecurityEmployer: string[];
  medicareEmployee: string[];
  medicareEmployer: string[];
  /** Section 402(g) deferrals: 401(k), 403(b), Roth 401(k), the TSP. */
  electiveDeferral: string[];
  /** 457(b), SIMPLE and SEP: their own limits, named and never summed in. */
  separateLimitDeferral: string[];
}

function emptyKeys(): UsStatutoryKeys {
  return {
    socialSecurityEmployee: [],
    socialSecurityEmployer: [],
    medicareEmployee: [],
    medicareEmployer: [],
    electiveDeferral: [],
    separateLimitDeferral: [],
  };
}

/** True when any list has a key in it: gate 2, and nothing else. */
export function hasUsStatutoryColumns(keys: UsStatutoryKeys): boolean {
  return (
    keys.socialSecurityEmployee.length > 0 ||
    keys.socialSecurityEmployer.length > 0 ||
    keys.medicareEmployee.length > 0 ||
    keys.medicareEmployer.length > 0 ||
    keys.electiveDeferral.length > 0 ||
    keys.separateLimitDeferral.length > 0
  );
}

/**
 * Which of a register's columns each check reads.
 *
 * **The rule says what kind of column it is and the category says which side**,
 * and a saved category wins on the side — the `saved ?? classifyComponent`
 * order every engine in this repo uses. The consequence is deliberate and
 * matches `payday-super.ts`'s gate 2: a payroll admin who moves `Employee
 * Social Security` off the statutory line has said it is not a Social Security
 * contribution, and the check stops reading it rather than overriding them.
 *
 * Exported because `apps/web` needs the same key lists to read year-to-date
 * figures out of Postgres, and two implementations of "which column is the
 * OASDI one" would be two things able to disagree about the same register.
 */
export function usStatutoryKeysOf(
  componentKeys: Iterable<string>,
  answeredCategories: Readonly<Record<string, Category>> = {},
): UsStatutoryKeys {
  const keys = emptyKeys();
  for (const key of componentKeys) {
    const reason = classifyComponentWithReason(key);
    const category = answeredCategories[key] ?? reason.category;

    if (reason.rule === US_SOCIAL_SECURITY_RULE) {
      if (category === "social_security_employee") keys.socialSecurityEmployee.push(key);
      else if (category === "social_security_employer") keys.socialSecurityEmployer.push(key);
      continue;
    }
    if (reason.rule === US_MEDICARE_RULE) {
      if (category === "social_security_employee") keys.medicareEmployee.push(key);
      else if (category === "social_security_employer") keys.medicareEmployer.push(key);
      continue;
    }
    if (reason.rule === US_DEFERRAL_RULE && category === "retirement_employee") {
      const text = key.toLowerCase().replace(/[^a-z0-9]+/g, " ");
      if (SEPARATE_LIMIT_PLAN.test(text)) keys.separateLimitDeferral.push(key);
      else keys.electiveDeferral.push(key);
    }
  }
  return keys;
}

/* --------------------------------- helpers -------------------------------- */

function sumKeys(
  components: Readonly<Record<string, number | null>>,
  keys: readonly string[],
): number {
  let total = 0;
  for (const key of keys) {
    const value = components[key];
    // Absolute, as `payday-super.ts` does: some exports write a deduction
    // negative and some positive, and a maximum is about the magnitude.
    if (value !== null && value !== undefined) total += Math.abs(value);
  }
  return total;
}

interface Excess {
  /** Prior plus this period. */
  yearToDate: number;
  /** How much of `yearToDate` is above the limit. */
  overYearToDate: number;
  /** How much of that this period added. */
  over: number;
}

function excessOf(
  prior: number,
  current: number,
  limit: number,
  round: (v: number) => number,
): Excess {
  const yearToDate = round(prior + current);
  const overYearToDate = round(Math.max(0, yearToDate - limit));
  const priorOver = round(Math.max(0, round(prior) - limit));
  return { yearToDate, overYearToDate, over: round(overYearToDate - priorOver) };
}

/**
 * The days of the tax year, up to the day before `until`, that no uploaded
 * period covers.
 *
 * Why this is company-level day arithmetic rather than a period count: a count
 * cannot tell a missing fortnight from a year that simply started late, and the
 * review's sentence names the missing period's own dates. A period that
 * straddles the year boundary is clamped to the year start, which is what makes
 * the US fixture's 28 Dec – 10 Jan register cover 1 January rather than leaving
 * a ten-day phantom gap in front of it.
 */
function gapsBefore(
  periods: readonly { start: string; end: string }[],
  yearStart: string,
  until: string,
): { start: string; end: string }[] {
  const gaps: { start: string; end: string }[] = [];
  const sorted = [...periods]
    .map((p) => ({ start: p.start < yearStart ? yearStart : p.start, end: p.end }))
    .sort((a, b) => a.start.localeCompare(b.start));

  let cursor = yearStart;
  for (const p of sorted) {
    if (p.start > cursor) gaps.push({ start: cursor, end: addDays(p.start, -1) });
    const next = addDays(p.end, 1);
    if (next > cursor) cursor = next;
  }
  if (cursor < until) gaps.push({ start: cursor, end: addDays(until, -1) });
  return gaps.filter((g) => g.start <= g.end && g.start < until);
}

/** The gap sentence, or "" — the review's own wording for the near case. */
function gapSentence(
  gaps: readonly { start: string; end: string }[],
  hadPriorPeriod: boolean,
): string {
  const last = gaps[gaps.length - 1];
  if (!last) return "";
  const range = formatDateRange(last.start, last.end);
  return hadPriorPeriod
    ? `The period ${range} is not uploaded and is the likely crossing point.`
    : `Nothing is uploaded for ${range}, so this is a floor.`;
}

/* ------------------------------- the check -------------------------------- */

/**
 * Runs the checks.
 *
 * **Gate 1 is the company and gate 2 is the register**, the Payday Super
 * pattern with the halves swapped (see `jurisdiction.ts` for why):
 *
 *     runUsStatutoryCheck = isUsCompany(company)
 *                        && the register has at least one column a US
 *                           statutory rule claimed
 *
 * Gate 2 is what makes the weak USD proxy cheap. A Lebanese or Gulf register on
 * the `currency_code` default carries no OASDI, Medicare or 401(k) column, so
 * nothing runs and nothing false is said — and it gives the "no statutory
 * column" case for free, which is **not** a finding: a Gross-to-Net summary
 * carries totals and no tax lines at all.
 *
 * Both directions of a wrong-jurisdiction match are surfaced rather than
 * silent: the report always carries its `basis` in words, and a register with
 * OASDI columns whose company is not read as American gets a warning naming the
 * fix.
 */
export function runUsStatutoryCheck(input: UsStatutoryInput): UsStatutoryReport {
  const { company, period, rows } = input;
  const answered = input.answeredCategories ?? {};
  const decimals = minorUnits(US_CURRENCY_CODE);
  const round = (v: number) => roundToMinorUnits(v, decimals);
  /** Half a cent, per period uploaded. The review's own tolerance. */
  const perPeriodTolerance = smallestUnit(decimals) / 2;
  const basis = usBasis(company);
  const taxYear = period.end.slice(0, 4);
  const yearStart = `${taxYear}-01-01`;
  const yearNote =
    `Measured over the ${taxYear} calendar year, with each period placed by its end date. ` +
    "The limits apply to wages paid in the year, so the pay date is what decides, and Clarivo " +
    "does not store one yet.";

  const componentKeys = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row.components)) componentKeys.add(key);
  const keys = usStatutoryKeysOf(componentKeys, answered);

  const warnings: UsStatutoryWarning[] = [];
  const uploaded = input.uploadedPeriods ?? [];
  const gaps = gapsBefore(uploaded, yearStart, period.start);
  const incomplete = gaps.length > 0;
  const gapNote = gapSentence(gaps, uploaded.length > 0);

  const empty = (status: UsStatutoryStatus, message: string): UsStatutoryReport => ({
    status,
    basis,
    taxYear,
    rates: null,
    yearNote,
    gaps,
    separateLimitDeferralKeys: keys.separateLimitDeferral,
    warnings,
    findings: [],
    totals: { critical: 0, warning: 0, over: 0 },
    message,
  });

  if (!isUsCompany(company)) {
    if (hasUsStatutoryColumns(keys)) {
      const named = [
        ...keys.socialSecurityEmployee,
        ...keys.socialSecurityEmployer,
        ...keys.medicareEmployee,
        ...keys.medicareEmployer,
        ...keys.electiveDeferral,
        ...keys.separateLimitDeferral,
      ];
      warnings.push({
        code: "statutory_column_not_american",
        message:
          `This register has US statutory columns (${named.join(", ")}), ` +
          `but Clarivo does not read this company as American. ${basis} Set the country in Settings to ` +
          "enable the Social Security and 401(k) checks.",
      });
    }
    return empty(
      "not_american",
      "The US statutory checks did not run, because Clarivo does not read this company as American.",
    );
  }

  if (!hasUsStatutoryColumns(keys)) {
    // Only said to a company that **answered** United States. Off the USD
    // default it is a US-flavoured notice nobody asked for, and the register
    // that triggers it is usually another country's — see
    // `isUsCompanyByCountry`.
    if (isUsCompanyByCountry(company)) {
      warnings.push({
        code: "american_without_statutory_column",
        message:
          "This register has no Social Security, Medicare or retirement-plan column, so the US " +
          "statutory checks could not be run. A report that carries only totals — gross, taxable and " +
          "net — has no tax lines to check.",
      });
    }
    return empty(
      "no_statutory_column",
      "This register has no Social Security, Medicare or retirement-plan column, so the US statutory " +
        "checks could not be run.",
    );
  }

  const rates = usRatesFor(period.end);
  if (!rates) {
    return empty(
      "no_rate_table",
      `Clarivo has no signed-off US figures for ${taxYear}. The Social Security wage base, the elective ` +
        "deferral limit and the catch-up amounts are re-set every year and are not carried forward.",
    );
  }

  const money = input.formatMoney ?? ((amount: number) => amount.toFixed(decimals));
  const atLeast = incomplete ? "at least " : "";
  const findings: UsStatutoryFinding[] = [];

  for (const row of rows) {
    const prior = input.priorYearToDate?.[row.employeeId];
    const periods = (prior?.periods ?? 0) + 1;
    const tolerance = perPeriodTolerance * periods;

    /** The sentence tail every finding shares: this period's share, then the gap. */
    const tail = (e: Excess): string => {
      const parts: string[] = [];
      if (e.over !== e.overYearToDate) parts.push(`${money(e.over)} of that is in this period.`);
      if (gapNote) parts.push(gapNote);
      return parts.length > 0 ? ` ${parts.join(" ")}` : "";
    };

    // --- Social Security, employee side. The maximum is the published tax.
    if (keys.socialSecurityEmployee.length > 0) {
      const e = excessOf(
        prior?.socialSecurityEmployee ?? 0,
        sumKeys(row.components, keys.socialSecurityEmployee),
        rates.maximumEmployeeSocialSecurityTax,
        round,
      );
      if (e.overYearToDate > tolerance) {
        findings.push({
          code: "social_security_over_maximum",
          employeeId: row.employeeId,
          severity: "critical",
          yearToDate: e.yearToDate,
          limit: rates.maximumEmployeeSocialSecurityTax,
          over: e.over,
          overYearToDate: e.overYearToDate,
          incomplete,
          message:
            `Social Security withheld this year in the uploaded periods is ${money(e.yearToDate)}, above ` +
            `the ${rates.taxYear} maximum of ${money(rates.maximumEmployeeSocialSecurityTax)} — ` +
            `${atLeast}${money(e.overYearToDate)} over.${tail(e)}`,
        });
      }
    }

    // --- Social Security, employer side, on its own columns (review item 2).
    if (keys.socialSecurityEmployer.length > 0) {
      const e = excessOf(
        prior?.socialSecurityEmployer ?? 0,
        sumKeys(row.components, keys.socialSecurityEmployer),
        rates.maximumEmployeeSocialSecurityTax,
        round,
      );
      if (e.overYearToDate > tolerance) {
        findings.push({
          code: "employer_social_security_over_maximum",
          employeeId: row.employeeId,
          severity: "critical",
          yearToDate: e.yearToDate,
          limit: rates.maximumEmployeeSocialSecurityTax,
          over: e.over,
          overYearToDate: e.overYearToDate,
          incomplete,
          message:
            `Employer Social Security for this employee this year in the uploaded periods is ` +
            `${money(e.yearToDate)}, above the ${rates.taxYear} maximum of ` +
            `${money(rates.maximumEmployeeSocialSecurityTax)} — ${atLeast}${money(e.overYearToDate)} over. ` +
            `The employer's 6.2% stops at the same wage base as the employee's.${tail(e)}`,
        });
      }
    }

    // --- Section 402(g) elective deferrals.
    if (keys.electiveDeferral.length > 0) {
      const e = excessOf(
        prior?.electiveDeferral ?? 0,
        sumKeys(row.components, keys.electiveDeferral),
        rates.electiveDeferralLimit,
        round,
      );
      if (e.overYearToDate > tolerance) {
        const roth =
          rates.rothCatchUpPriorYearWageThreshold === null
            ? ""
            : ` From ${rates.taxYear} a catch-up must be designated Roth where the employee's ` +
              `${Number(rates.taxYear) - 1} wages with this employer were above ` +
              `${money(rates.rothCatchUpPriorYearWageThreshold)}.`;
        const excluded =
          keys.separateLimitDeferral.length === 0
            ? ""
            : ` ${keys.separateLimitDeferral.join(", ")} has its own limit and is not counted here.`;
        findings.push({
          code: "elective_deferral_over_limit",
          employeeId: row.employeeId,
          severity: "warning",
          yearToDate: e.yearToDate,
          limit: rates.electiveDeferralLimit,
          over: e.over,
          overYearToDate: e.overYearToDate,
          incomplete,
          message:
            `Elective deferrals this year in the uploaded periods are ${money(e.yearToDate)}, above the ` +
            `${rates.taxYear} limit of ${money(rates.electiveDeferralLimit)} — ` +
            `${atLeast}${money(e.overYearToDate)} over. A catch-up raises the limit by ` +
            `${money(rates.catchUpFrom50)} from age 50, and by ${money(rates.catchUpFrom60To63)} for ages ` +
            `60 to 63.${roth} Clarivo holds no date of birth and no prior-year wage figure, so this is a ` +
            `figure to check against the plan.${excluded}${tail(e)}`,
        });
      }
    }

    // --- Additional Medicare, from the employer's column and never the
    //     employee's (review item 3): the employee's includes the 0.9%, so
    //     dividing it by 1.45% overstates the wages and would hide the finding
    //     exactly when it is true.
    if (keys.medicareEmployer.length > 0 && keys.medicareEmployee.length > 0) {
      const employerYtd = round(
        (prior?.medicareEmployer ?? 0) + sumKeys(row.components, keys.medicareEmployer),
      );
      const employeeYtd = round(
        (prior?.medicareEmployee ?? 0) + sumKeys(row.components, keys.medicareEmployee),
      );
      const wages = round(employerYtd / rates.medicareRate);
      const priorWages = round((prior?.medicareEmployer ?? 0) / rates.medicareRate);
      const e = excessOf(priorWages, round(wages - priorWages), rates.additionalMedicareThreshold, round);

      // "Still exactly 1.45%" is the employee's column matching the employer's:
      // no 0.9% anywhere in it. A figure between the two is a partial year of
      // Additional Medicare, which is what correct withholding looks like.
      if (e.overYearToDate > 0 && Math.abs(employeeYtd - employerYtd) <= tolerance) {
        const owed = round(e.overYearToDate * rates.additionalMedicareRate);
        const thisPeriod = round(e.over * rates.additionalMedicareRate);
        findings.push({
          code: "additional_medicare_not_withheld",
          employeeId: row.employeeId,
          severity: "warning",
          yearToDate: wages,
          limit: rates.additionalMedicareThreshold,
          over: thisPeriod,
          overYearToDate: owed,
          incomplete,
          message:
            `Medicare wages this year in the uploaded periods reach ${money(wages)}, above the ` +
            `${money(rates.additionalMedicareThreshold)} Additional Medicare threshold, but the employee's ` +
            `Medicare of ${money(employeeYtd)} is still exactly 1.45% of them — so none of the 0.9% appears ` +
            `to have been withheld, which is ${atLeast}${money(owed)}. It applies to the employee's wages ` +
            `above the threshold and has no employer half. The wages are derived from the employer's ` +
            `Medicare at 1.45%, because the employee's column would include the 0.9%.`,
        });
      }
    }
  }

  const critical = findings.filter((f) => f.severity === "critical").length;
  const warning = findings.filter((f) => f.severity === "warning").length;
  const over = round(findings.reduce((sum, f) => sum + f.over, 0));

  const parts: string[] = [];
  if (critical > 0) {
    parts.push(
      `Social Security on this register takes ${critical === 1 ? "an employee" : `${critical} lines`} past ` +
        `the ${rates.taxYear} wage base.`,
    );
  }
  if (warning > 0) {
    parts.push(
      `${warning} other statutory ${warning === 1 ? "figure" : "figures"} ${warning === 1 ? "is" : "are"} ` +
        "worth checking.",
    );
  }
  if (parts.length === 0) {
    parts.push(
      `Every employee on this register is inside the ${rates.taxYear} Social Security wage base and the ` +
        "elective deferral limit, across the periods Clarivo holds.",
    );
  }
  if (incomplete) {
    parts.push("Some of this year is not uploaded, so every year-to-date figure here is a floor.");
  }

  return {
    status: "ran",
    basis,
    taxYear,
    rates,
    yearNote,
    gaps,
    separateLimitDeferralKeys: keys.separateLimitDeferral,
    warnings,
    findings,
    totals: { critical, warning, over },
    message: parts.join(" "),
  };
}
