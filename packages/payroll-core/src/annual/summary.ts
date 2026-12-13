import type {
  AnnualPeriodInput,
  Category,
  CategoryTotals,
  ExpectedSlot,
  ForecastMethod,
  Money,
  PeriodKind,
  PeriodType,
  QuantityCategory,
} from "./types";
import {
  BENEFITS_AND_RETIREMENT_EMPLOYER_CATEGORIES,
  EMPLOYEE_DEDUCTION_CATEGORIES,
  EMPLOYER_COST_CATEGORIES,
  QUANTITY_CATEGORIES,
  STATUTORY_EMPLOYER_CATEGORIES,
  isQuantityCategory,
} from "./types";
import { classifyComponent, classifyComponentWithReason, ambiguityFor } from "./classify";
import { buildCategoryTotals, sumCategories } from "./categoryTotals";
import {
  buildForecast,
  periodToPeriodVariation,
  VARIABLE,
  VOLATILE_MIN_VARIATION,
  type HeldHeadcount,
  type OneOffsExcluded,
} from "./forecast";
import { computeHeadcountFlows, type HeadcountFlows } from "./headcount";
import { leaveTagOf, leaveTotalsOf, type LeaveTag } from "./leave";
import {
  collectLeavers,
  computeWorkforceTenure,
  SMALL_GROUP_HEADCOUNT,
  type LeaverRecord,
  type LeaverType,
  type WorkforceTenure,
} from "./attrition";
import { computeYoY, type YoYResult } from "./yoy";
import {
  computeBudgetView,
  type BudgetBasis,
  type BudgetPhasingMode,
  type BudgetView,
} from "./budget";
import { countSupersededUploads, dedupePeriods, generateExpectedPeriods } from "./periods";
import {
  normaliseFiscalStartMonth,
  DEFAULT_STATUTORY_YEAR_BASIS,
  type StatutoryYearBasis,
} from "./fiscal";
import { groupBySlot, splitCoverage } from "./slots";
import * as warn from "./warnings";
import type { AnnualWarning } from "./warnings";
import { average, pct, roundMoney } from "./math";
import { computeMonthlyView, type MonthlyPeriodInput, type MonthlyView } from "./monthly";
import { minorUnits, smallestUnit } from "../money";

/**
 * **Paid leave, which the product could not see** (review PR 11.1).
 *
 * Every figure is inside `base_salary` and stays there: this view reports it,
 * it does not reclassify it. See `leave.ts` for why the tag is read from the
 * component key rather than from the classifier rule alone.
 */
export interface LeaveView {
  /** Every tagged component, across the year. */
  total: Money;
  byTag: Partial<Record<LeaveTag, Money>>;
  /** Paid leave over base salary. The AU year is 5.7%. */
  shareOfBase: number | null;
  /** Personal and sick leave, the part HR is asked about. */
  personal: Money;
  /**
   * Employee-periods with a positive personal-leave amount — 130 on the AU
   * year. `null` where no aggregate carries row counts, which is not 0.
   */
  personalOccurrences: number | null;
  /**
   * Leave days, where a days or hours column is mapped. `null` means the
   * figures are **amount only**, and the panel says so rather than printing 0.
   */
  days: number | null;
  /** The components behind the figures, largest first. */
  components: {
    key: string;
    tag: LeaveTag;
    category: Category;
    total: Money;
    occurrences: number | null;
  }[];
}

/**
 * **Who left, why, and from where** (review PR 11.3).
 *
 * `leavers` names individuals, so the router strips the names and the final
 * pay for a role without pay-detail access — a viewer sees the counts and the
 * types, which is what the review asks for.
 */
export interface AttritionView {
  leavers: LeaverRecord[];
  /** How many of each type. The AU year is 3 involuntary, 2 voluntary or unknown. */
  byType: Partial<Record<LeaverType, number>>;
  tenure: WorkforceTenure;
}

export interface DepartmentTotalsInput {
  department: string;
  components: readonly {
    key: string;
    total: number;
    negRows?: number;
    posRows?: number;
  }[];
  headcounts: readonly number[];
  /**
   * The department's FTE across the range, summed from `employee_snapshots.fte`
   * (review PR 11.2). `null` or absent means no FTE column is mapped.
   */
  fteTotal?: number | null;
  /**
   * Department gross and net straight from SQL (step 15). Without these the
   * department cost has to be reconstructed from components, which is what led
   * to employee deductions being added on top of earnings (finding C6).
   */
  gross?: number;
  net?: number;
}

export interface DepartmentView {
  department: string;
  avgHeadcount: number;
  actual: Money;
  /**
   * The department's **full-year** cost, not the part still to come — the
   * column has always been labelled "Full year" and the field was called
   * `forecast`, which is the kind of mislabel review PR 8.4 is about.
   */
  fullYear: Money;
  shareOfTotal: number | null;
  /**
   * **Full-year cost over average heads** (review PR 8.4).
   *
   * It was cost *to date* over average heads, sitting in a row beside a
   * column headed "Full year": US Warehouse 2026 read 56,446.93 for 22
   * periods against 2025's full-year 66,271.46, which looks like a 14.8% fall
   * in what a warehouse employee costs. Annualised it is 66,199.60 — flat.
   * A part-year numerator over a whole-year peer is not a comparison.
   */
  costPerHeadFullYear: Money;
  /** Cost to date over average heads. Shown as the secondary figure. */
  costPerHeadYtd: Money;
  /**
   * **Joiners, leavers and turnover for this department** (review PR 11.3),
   * from the company definitions applied to this department's rows — never a
   * second derivation.
   */
  joiners: number;
  leavers: number;
  /**
   * Leavers over this department's average **employed** headcount. That is the
   * mean of the period-end employed figures, not `avgHeadcount` above, which
   * is the register's row count: Site Operations is 4 over 24.83 = 16.1%.
   */
  turnoverRate: number | null;
  avgHeadcountEmployed: number | null;
  /**
   * **True where the department is too small for a rate to mean much.**
   *
   * Safety & Quality is 1 leaver over an average of 1.92 people — 52%, which
   * is arithmetically right and says almost nothing about the department. The
   * UI shows the note rather than hiding the figure.
   */
  smallGroup: boolean;
  /**
   * **Paid leave inside this department's base pay** (review PR 11.1), and the
   * personal/sick part of it, which is the one HR is asked about.
   */
  leaveTotal: Money;
  personalLeaveTotal: Money;
  /**
   * **Overtime hours, by the department that worked them** (review PR 11.2).
   *
   * `null` when no overtime-hours column is mapped — not zero, which would say
   * the department worked none. Where a department genuinely worked none and
   * the column *is* mapped, the figure is 0.
   */
  overtimeHours: number | null;
  /** Regular hours worked. `null` on the same rule. */
  hoursWorked: number | null;
  /** Average FTE: the department's FTE total over the periods it appears in. */
  avgFte: number | null;
  absencesDays: number;
  absencesAmount: Money;
}

export interface BridgeLine {
  gross: Money;
  employerCosts: Money;
  totalEmploymentCost: Money;
  employeeDeductions: Money;
  /** Gross not accounted for by mapped earnings (step 11). */
  earningsBalance: Money;
  /** Gross minus net minus mapped deductions. */
  balance: Money;
  net: Money;
}

export interface Coverage {
  expected: number;
  uploaded: number;
  percent: number | null;
  lastPeriodEnd: string | null;
  missing: ExpectedSlot[];
  /** Past slots whose figures were estimated rather than uploaded (step 14). */
  estimatedLabels: string[];
}

/**
 * The period's FTE total, or `null` when no FTE column is mapped.
 *
 * **Found by the classifier rule, not by a category**, because there is no FTE
 * category: `quantity-fte` places the column in `other_quantity` alongside PTO
 * hours and anything else a register counts, so the category alone cannot tell
 * them apart. The category is still checked — an admin who recategorises the
 * column to money has said it is not a count, and it drops out of the figure
 * rather than being summed into it.
 *
 * Summing an FTE column across a period's rows gives that period's total FTE;
 * averaging those totals over the uploaded periods gives the year's average,
 * the same shape as average headcount.
 */
function fteTotalOf(totals: CategoryTotals): number | null {
  let total: number | null = null;
  for (const [key, entry] of Object.entries(totals.byKey)) {
    if (!isQuantityCategory(entry.category)) continue;
    if (classifyComponentWithReason(key).rule !== "quantity-fte") continue;
    total = (total ?? 0) + entry.total;
  }
  return total;
}

export interface AnnualSummaryOptions {
  year: number;
  periodType: PeriodType;
  currency: string;
  allPeriodTypes: PeriodType[];
  allCurrencies: string[];
  periods: AnnualPeriodInput[];
  forecastMethod: ForecastMethod | undefined;
  previousYear?: { periods: AnnualPeriodInput[] };
  previousYearLastEmployeeIds?: string[];
  savedCategories?: Record<string, Category>;
  departments?: DepartmentTotalsInput[];
  /**
   * Estimate missing past slots so "full year" means a whole year (step 14,
   * finding A7). On by default: with June missing, a 12-month budget was being
   * compared against an 11-month actual, hiding roughly USD 390K of variance.
   */
  estimateMissing?: boolean;
  /**
   * First month of the company's fiscal year, 1-12 (step 45). 1 is the calendar
   * year and the default. Every year boundary in the engine derives from this
   * through fiscal.ts.
   */
  fiscalStartMonth?: number;
  /**
   * Which date decides what **tax** year a register's wages count in (review
   * PR 10 item 4).
   *
   * Echoed onto the summary rather than applied here, and it does not select
   * these periods: `periods` is still the year by period end, because the slot
   * calendar places a register by its own dates. What this gives the reader is
   * the convention the statutory limits were measured under — stated on the
   * screen and in the workbook rather than assumed.
   */
  statutoryYearBasis?: StatutoryYearBasis;
  /**
   * The company's budget for the year, if it has set one (review PR 8.3).
   *
   * Threaded through the engine rather than computed in the card, because
   * the budget-to-date position is arithmetic over the slot calendar and
   * the same figures belong in the workbook and the written insights. The
   * router loads it inside the batch it already sends, so it costs no round
   * trip.
   */
  budget?: {
    amount: number;
    basis: BudgetBasis;
    phasing?: { month: number; amount: number }[];
    mode?: BudgetPhasingMode;
  } | null;
}

export interface AnnualPeriodRow {
  /** `ExpectedSlot.label`: dated on a weekly or bi-weekly cadence (PR 10). */
  label: string;
  /** `ExpectedSlot.code`: `BW17`, `W5`, `Jan` — for a dense chart axis. */
  code: string;
  /**
   * The pay date, when one is mapped; `null` otherwise (review PR 10).
   *
   * Only an `actual` row can carry one: an estimated, missing or forecast slot
   * has no upload and therefore no pay date, and guessing one would put money
   * in a cash-basis month on the strength of a cadence.
   */
  payDate: string | null;
  /**
   * The slot's start date, ISO (review PR 10 item 2).
   *
   * Carried so the workbook can print a period's two dates as dates — sortable
   * and filterable in a spreadsheet — rather than only inside `label`'s prose.
   */
  start: string;
  /**
   * The slot's end date, ISO.
   *
   * Still carried, and still what the written insights sort and compare on:
   * `label` is now dated, but it is prose and parsing prose back into a date
   * is not something this package will ever do.
   */
  end: string;
  kind: PeriodKind;
  gross: Money;
  net: Money;
  /** Gross plus employer costs (step 16, finding C7). */
  totalEmploymentCost: Money;
  /** Employer on-costs alone, for the statutory chart. */
  employerCosts: Money;
  /**
   * **Employed at the period end** — a row in the period, hired on or before
   * it, and not terminated on or before it. Null for a slot nobody uploaded.
   *
   * It was the register's **row count**, which is "people paid" and a different
   * figure: June 2027 of the Australian year has 50 rows and 49 people still
   * employed, and that one-person gap is why the KPI card and the Employee File
   * list contradicted each other on the same company.
   */
  headcount: number | null;
  /** Distinct ids with non-zero gross. Printed under the headline as "N paid". */
  paid: number | null;
  joiners: number | null;
  leavers: number | null;
}

/** Review PR 11.2. Every member is `null` when its column is not mapped. */
export interface HoursView {
  /** Regular hours worked: `hours_worked` across the uploaded periods. */
  worked: number | null;
  overtime: number | null;
  /** Overtime over regular plus overtime, as a percentage. */
  overtimeShare: number | null;
  /** Overtime hours per average head. */
  overtimePerHead: number | null;
  /** Overtime hours per average FTE, where an FTE column is mapped. */
  overtimePerFte: number | null;
  /**
   * The mean of each uploaded period's FTE total.
   *
   * There is no FTE *category* — `quantity-fte` is a classifier **rule**, and
   * the column sits in `other_quantity` beside anything else counted — so this
   * is found by the rule, which is why an admin recategorising the column to
   * money takes it out of the figure rather than corrupting it.
   */
  avgFte: number | null;
  /** Full-year total employment cost over average FTE. */
  costPerFte: Money | null;
}

export interface AnnualSummary {
  year: number;
  periodType: PeriodType;
  currency: string;
  allPeriodTypes: PeriodType[];
  allCurrencies: string[];
  forecastMethod: ForecastMethod;
  methodsAvailable: ForecastMethod[];
  assumptions: string[];
  /**
   * Step 12a: the roster the projection held, and how it moved getting there.
   * `null` when there is nothing to forecast. Carried here as well as in
   * `assumptions` so the chart can label its projected rows with the figure
   * rather than the reader having to find the sentence.
   */
  heldHeadcount: HeldHeadcount | null;
  warnings: AnnualWarning[];
  coverage: Coverage;
  missingLabels: string[];
  categories: CategoryTotals;
  /**
   * Per-category forecast (estimated gaps plus the future) and full year, so the
   * components table can show To date / Forecast / Full year side by side
   * (step 36, KPI 5).
   */
  categoryForecast: Partial<Record<Category, number>>;
  categoryFullYear: Partial<Record<Category, number>>;
  /**
   * One-offs inside the uploaded periods that the forecast does not repeat
   * (step 6). Already counted in `categories.byCategory` and in the actual
   * bridge; reported separately so the exclusion is named on screen rather than
   * left for the reader to notice.
   */
  oneOffsExcluded: OneOffsExcluded;
  /**
   * The budget, phased, with its to-date and full-year positions
   * (review PR 8.3). `null` when the company has set none.
   */
  budget: BudgetView | null;
  /**
   * **The same remaining slots, priced off last year instead** (review PR
   * 8.1 step 4), for the variable lines that move by more than a quarter of
   * their own level period to period.
   *
   * `null` when there is no prior year to align to, when nothing is that
   * volatile, or when the user has already chosen `prior_year`. Nothing else
   * in this summary reads it: it is a second figure to print beside the
   * first, never a substitution.
   */
  forecastAlternative: {
    method: ForecastMethod;
    categories: Category[];
    byCategory: Partial<Record<Category, Money>>;
  } | null;
  quantities: Partial<Record<QuantityCategory, number>>;
  bridge: { actual: BridgeLine; forecast: BridgeLine; fullYear: BridgeLine };
  forecastPerPeriod: {
    label: string;
    gross: Money;
    employeeDeductions: Money;
    employerCosts: Money;
    net: Money;
  }[];
  periods: AnnualPeriodRow[];
  /**
   * Which date decides the **tax** year for statutory year-to-date limits
   * (review PR 10 item 4): `period_end` for every company that has not changed
   * it, `pay_date` for one that has. It does not decide which periods are in
   * `periods` — see the note on the option of the same name.
   */
  statutoryYearBasis: StatutoryYearBasis;
  /**
   * **The same money as calendar months** (review PR 10 item 1).
   *
   * `accrual` apportions each period across the months it touches by weekdays;
   * `cash` puts each period whole in the month it was paid in. Both are
   * derived from `periods`, so the panel's basis toggle costs no request and
   * neither view can drift from the period table beside it.
   */
  monthly: { accrual: MonthlyView; cash: MonthlyView };
  headcount: HeadcountFlows;
  avgHeadcountYtd: number;
  avgHeadcountFullYear: number;
  /**
   * **Hours and overtime** (review PR 11.2).
   *
   * Every figure is `null` when the column it needs is not mapped, and
   * `null` means "not known" — never zero. A company with no hours column has
   * not worked no overtime, and a panel that printed 0.0 would say it had.
   *
   * The share is a percentage of hours **attended**, so its denominator is
   * regular plus overtime. Dividing by regular alone would read above 100% for
   * a week of mostly overtime, and dividing by a bucket holding both was the
   * bug this PR exists to fix.
   */
  hours: HoursView;
  /**
   * **The year's paid leave** (review PR 11.1) — inside base pay, reported
   * rather than reclassified.
   */
  leave: LeaveView;
  /** **Who left, why and from where** (review PR 11.3). */
  attrition: AttritionView;
  statutory: {
    effectiveTaxRate: number | null;
    employeeSocialSecurityRate: number | null;
    /** Every employer cost over gross, not social security alone. */
    employerOnCostRate: number | null;
    employerOnCostTotal: Money;
    /** Social security + employer payroll taxes: what is compelled. */
    statutoryEmployerTotal: Money;
    /** Income tax + employee social security + statutory employer. */
    taxesAndSocialSecurity: Money;
    /** The 401(k) match and the health premium: chosen, not compelled. */
    benefitsAndRetirementEmployer: Money;
  };
  mix: {
    fixed: Money;
    variable: Money;
    variablePayShare: number | null;
    overtimePctOfBase: number | null;
  };
  yoy: YoYResult;
  departments: DepartmentView[];
}

/**
 * **Hold back more than 2% of the year's gross and say so** (review PR 8.1).
 *
 * A share rather than an amount, because payroll-core has no currency and
 * because the same 80,090.00 bonus is worth naming on a 3.1m payroll and is
 * noise on a 300m one. 2% is roughly a quarter of a monthly payroll, which is
 * the point at which a forecast that excludes it stops matching a reader's
 * own mental run rate.
 */
const ONE_OFFS_MATERIAL_SHARE = 0.02;

function resolveFor(saved?: Record<string, Category>) {
  return (key: string): Category => saved?.[key] ?? classifyComponent(key);
}

/**
 * The question a column raises, unless the user has already answered it
 * (step 11).
 *
 * The suppression belongs here rather than in the classifier, beside the
 * override it depends on: a saved category is the answer, so a column that has
 * one is never asked about again. Asked once per company per column.
 */
function ambiguityOfFor(saved?: Record<string, Category>) {
  return (key: string) => (saved?.[key] ? undefined : ambiguityFor(key));
}

/**
 * `decimals` is the currency's minor units (step 8a-ii). Both balancing lines
 * are rounded to the same quantum as the two sides they reconcile, which is
 * what keeps the bridge honest at three decimals: round gross to a cent and
 * `balance` to a cent, and three fils vanish with `balance` still reading zero.
 */
function buildBridge(
  gross: Money,
  employerCosts: Money,
  employeeDeductions: Money,
  earningsBalance: Money,
  balance: Money,
  net: Money,
  decimals: number,
): BridgeLine {
  const round = (value: number) => roundMoney(value, decimals);
  const g = round(gross);
  const ec = round(employerCosts);
  return {
    gross: g,
    employerCosts: ec,
    totalEmploymentCost: round(g + ec),
    employeeDeductions: round(employeeDeductions),
    earningsBalance: round(earningsBalance),
    balance: round(balance),
    net: round(net),
  };
}

export function computeSummary(opts: AnnualSummaryOptions): AnnualSummary {
  const {
    year,
    periodType,
    currency,
    allPeriodTypes,
    allCurrencies,
    forecastMethod,
    savedCategories,
    previousYear,
    previousYearLastEmployeeIds,
    budget: budgetInput,
  } = opts;
  const resolve = resolveFor(savedCategories);
  // Derived once here and threaded down (step 8a-ii): every money figure in
  // this engine rounds to the company currency's own minor units. An unknown
  // code falls back to 2, which is what the whole engine did before.
  const decimals = minorUnits(currency);
  const round = (value: number) => roundMoney(value, decimals);
  const estimateMissing = opts.estimateMissing ?? true;
  const fiscalStartMonth = normaliseFiscalStartMonth(opts.fiscalStartMonth);

  const warnings: AnnualWarning[] = [];
  if (allPeriodTypes.length > 1) warnings.push(warn.mixedCadence(allPeriodTypes));
  if (allCurrencies.length > 1) warnings.push(warn.mixedCurrency(allCurrencies));

  const superseded = countSupersededUploads(opts.periods);
  if (superseded > 0) warnings.push(warn.duplicatesIgnored(superseded));

  const deduped = dedupePeriods(opts.periods);
  let expected: ExpectedSlot[] = generateExpectedPeriods(
    periodType,
    year,
    deduped[0]?.periodStart,
    fiscalStartMonth,
  );
  if (expected.length === 0) {
    expected = generateExpectedPeriods(periodType, year, undefined, fiscalStartMonth);
  }

  // One slot model drives coverage, labels, merging and alignment (step 10).
  const coverageSplit = splitCoverage(deduped, periodType, expected);
  const actual = coverageSplit.covered.map((c) => c.period);
  const actualSlots = coverageSplit.covered.map((c) => c.slot);
  const missing = coverageSplit.missingPast;
  const remaining = coverageSplit.remaining;

  if (actual.length === 0) {
    warnings.push(warn.noData());
  } else {
    if (missing.length > 0) warnings.push(warn.missingPeriods(missing));
    if (actual.length < 3) warnings.push(warn.lowHistory(actual.length));
  }

  /**
   * **27 fortnights, or 53 weeks** (review PR 10 item 3).
   *
   * Off `expected`, not off the uploads: the calendar decides how many pay runs
   * a year holds, and it is a fact about the year whether or not anybody has
   * uploaded them yet. That matters — the warning's job is to be on screen
   * *before* the full-year forecast is read, not after the 27th register lands.
   *
   * The extra slots named are the last ones, which is where the grid actually
   * puts them: `generateExpectedPeriods` fills forward from the anchor and
   * keeps every slot whose end falls inside the year, so a 27th fortnight is
   * the one at the end rather than an extra squeezed in somewhere.
   */
  const usualSlots = periodType === "weekly" ? 52 : periodType === "bi_weekly" ? 26 : 0;
  if (usualSlots > 0 && expected.length > usualSlots) {
    warnings.push(
      warn.extraPayPeriod({
        slots: expected.length,
        usual: usualSlots,
        cadence: periodType === "weekly" ? "weekly" : "bi_weekly",
        extraLabels: expected.slice(usualSlots).map((slot) => slot.label),
      }),
    );
  }

  const periodRows = actual.map((p) =>
    buildCategoryTotals(p.components, resolve, ambiguityOfFor(savedCategories)),
  );
  const ytdCategories = sumCategories(periodRows.map((r) => r.byCategory));
  const ytdGross = round(actual.reduce((a, p) => a + p.gross, 0));
  const ytdNet = round(actual.reduce((a, p) => a + p.net, 0));

  const quantityTotals: Partial<Record<QuantityCategory, number>> = {};
  for (const row of periodRows) {
    for (const q of QUANTITY_CATEGORIES) {
      const v = row.quantities[q];
      // Days, not money, so `roundMoney` keeps its two-decimal default here on
      // purpose: a JPY company's absence days must not round to whole days.
      if (typeof v === "number") quantityTotals[q] = roundMoney((quantityTotals[q] ?? 0) + v);
    }
  }

  const actualEmployeeDeductions = sumDeductions(periodRows);
  const actualEmployerCosts = sumEmployerCosts(periodRows);
  const actualBalance = ytdGross - ytdNet - actualEmployeeDeductions;
  const actualEarnings = sumEarnings(periodRows);
  const actualEarningsBalance = ytdGross - actualEarnings;

  // RECONCILIATION_GAP now covers both balancing lines (step 19).
  //
  // Step 4 adds the absolute floor beside the percentage. The percentage alone
  // let 403,335.64 sit unexplained inside a green bridge on a 20M payroll:
  // 2% of gross is money, not noise. The floor is the currency's own minor
  // unit, so anything that survives `roundMoney` is reported and float residue
  // is not — at three decimals a KWD fils counts and a tenth of one does not.
  //
  // The percentage trigger stays, because it is what the *severity* of a gap is
  // judged on and the plan asks for both.
  if (actual.length > 0 && ytdGross > 0) {
    const floor = smallestUnit(decimals);
    /**
     * Tested on the **rounded** balance, which is the figure `round()` puts in
     * the bridge a few lines down. The raw subtraction of two eight-digit
     * figures carries residue of its own — 20,000,000 − 19,999,999.999 is
     * 0.000999998 as doubles — so testing the raw value would let the bridge
     * print a fils while the warning list stayed empty. Rounding first makes
     * the two agree by construction.
     */
    const gapped = (amount: number) => {
      const rounded = Math.abs(round(amount));
      return rounded >= floor || rounded / ytdGross > 0.02;
    };

    if (gapped(actualBalance)) {
      warnings.push(
        warn.reconciliationGap(
          "unreconciled_deductions",
          actualBalance,
          pct(Math.abs(actualBalance), ytdGross),
        ),
      );
    }
    if (gapped(actualEarningsBalance)) {
      warnings.push(
        warn.reconciliationGap(
          "other_earnings_balance",
          actualEarningsBalance,
          pct(Math.abs(actualEarningsBalance), ytdGross),
        ),
      );
    }
  }

  /**
   * Slots **elapsed** to the last upload, counting the ones nobody uploaded.
   *
   * The annualised turnover rate divides by this. It divided by the number of
   * periods *uploaded*, so a year with three interior gaps annualised as though
   * the year had been nine periods long — scaling the rate up by a third for a
   * reason that is a gap in the data rather than a fact about the company.
   */
  const lastActualSlotIndex = actualSlots[actualSlots.length - 1]?.index;
  const periodsElapsed =
    lastActualSlotIndex === undefined
      ? 0
      : expected.filter((s) => s.index <= lastActualSlotIndex).length;

  const headcount = computeHeadcountFlows({
    periods: actual,
    previousYearLastEmployeeIds,
    slotIndexes: actualSlots.map((s) => s.index),
    periodsPerYear: expected.length,
    periodsElapsed,
    // Review PR 10 item 2: the same label the rest of the page uses.
    labelOf: (index) => {
      const slot = expected.find((s) => s.index === index);
      return slot ? { label: slot.label, code: slot.code } : null;
    },
  });
  /**
   * ---- attrition by department (review PR 11.3) ----
   *
   * `computeHeadcountFlows` once per department, over that department's own
   * rows. Nothing is re-derived: a department's turnover is the company
   * definition applied to a subset, so the two cannot disagree about who left.
   *
   * `previousYearLastEmployeeIds` is deliberately not passed — it is a prior
   * *company* roster, and only the no-hire-date fallback reads it. Handing a
   * company roster to a department would make everybody on it look like a
   * continuing member of every department at once.
   */
  const departmentNames = new Set<string>();
  for (const p of actual) {
    for (const r of p.employmentRows ?? []) {
      departmentNames.add(r.department ?? "Unassigned");
    }
  }
  const flowsByDepartment = new Map<string, HeadcountFlows>();
  for (const dept of departmentNames) {
    flowsByDepartment.set(
      dept,
      computeHeadcountFlows({
        periods: actual.map((p) => ({
          ...p,
          employmentRows: (p.employmentRows ?? []).filter(
            (r) => (r.department ?? "Unassigned") === dept,
          ),
        })),
        slotIndexes: actualSlots.map((s) => s.index),
        periodsPerYear: expected.length,
        periodsElapsed,
      }),
    );
  }

  const leavers = collectLeavers(actual.map((p) => ({ rows: p.employmentRows ?? [] })));
  const lastActualPeriod = actual[actual.length - 1];
  const attrition: AttritionView = {
    leavers,
    byType: leavers.reduce<Partial<Record<LeaverType, number>>>((acc, l) => {
      acc[l.type] = (acc[l.type] ?? 0) + 1;
      return acc;
    }, {}),
    tenure: computeWorkforceTenure({
      currentRows: lastActualPeriod?.employmentRows ?? [],
      periodEnd: lastActualPeriod?.periodEnd ?? null,
      leavers,
      allRows: actual.flatMap((p) => p.employmentRows ?? []),
    }),
  };

  const avgHeadcountYtd = headcount.avgHeadcount;
  /**
   * What the forecast holds, and what an estimated or forecast row charts:
   * the last period-end **employed** figure.
   *
   * It held the last *paid* count, so a year whose final upload carried a final
   * pay projected the leaver into every remaining month of the year.
   */
  const lastHeadcount = headcount.heldHeadcount ?? 0;

  const forecastAvailable = remaining.length > 0 && actual.length > 0;
  const previousYearForForecast = previousYear
    ? {
        periods: previousYear.periods,
        expectedCount: generateExpectedPeriods(
          periodType,
          year - 1,
          previousYear.periods[0]?.periodStart,
          fiscalStartMonth,
        ).length,
      }
    : undefined;

  /**
   * Last year's total employment cost by slot index, for a budget phased on
   * last year's shape (review PR 8.3). Aligned through `groupBySlot` against
   * last year's own calendar — not by end date, which is what five places got
   * wrong before `assignSlot` existed — and keyed on the slot index, which is
   * the one thing the two years share.
   */
  const previousYearCostBySlot = previousYear
    ? (() => {
        const prevExpected = generateExpectedPeriods(
          periodType,
          year - 1,
          previousYear.periods[0]?.periodStart,
          fiscalStartMonth,
        );
        const out = new Map<number, number>();
        for (const { slot, period } of groupBySlot(
          previousYear.periods,
          periodType,
          prevExpected,
        )) {
          const row = buildCategoryTotals(period.components, resolve);
          out.set(slot.index, period.gross + sumEmployerCosts([row]));
        }
        return out;
      })()
    : undefined;

  const forecast = buildForecast({
    year,
    periodType,
    method: forecastMethod,
    actual,
    remaining: forecastAvailable ? remaining : [],
    missingPast: estimateMissing && actual.length > 0 ? missing : [],
    elapsedSlotIndexes: actualSlots.map((s) => s.index),
    previousYear: previousYearForForecast,
    resolve,
    fiscalStartMonth,
    decimals,
  });

  /**
   * **A second opinion on the lines that move** (review PR 8.1 step 4).
   *
   * A run rate projects a level, and a level is the wrong shape for a line
   * that swings: AU overtime ramps 7,756.74 → 24,930.86 over five months and
   * collapses to 1,302.36 in January, so whatever single figure the run rate
   * carries forward is wrong in every remaining month. Last year's own
   * seasonality, aligned by slot, is a better-shaped answer — and it is a
   * figure the company can recognise rather than a method it has to trust.
   *
   * Offered, not substituted. The method stays the user's: this is the same
   * engine run with `prior_year` so the table can print its figure beside the
   * run rate's for the categories that need it, and nothing in the bridge, the
   * KPIs or the full year moves. Computed only when there is a prior year to
   * align to and at least one line volatile enough to be worth the comparison,
   * so the ordinary case pays nothing for it.
   */
  const volatileCategories = forecast.methodsAvailable.includes("prior_year")
    ? VARIABLE.filter(
        (cat) =>
          periodToPeriodVariation(
            actual.map((p) => buildCategoryTotals(p.components, resolve).byCategory[cat] ?? 0),
          ) > VOLATILE_MIN_VARIATION,
      )
    : [];

  const forecastAlternative =
    volatileCategories.length > 0 && forecast.method !== "prior_year"
      ? (() => {
          const alt = buildForecast({
            year,
            periodType,
            method: "prior_year",
            actual,
            remaining: forecastAvailable ? remaining : [],
            missingPast: estimateMissing && actual.length > 0 ? missing : [],
            elapsedSlotIndexes: actualSlots.map((s) => s.index),
            previousYear: previousYearForForecast,
            resolve,
            fiscalStartMonth,
            decimals,
          });
          const byCategory: Partial<Record<Category, Money>> = {};
          for (const cat of volatileCategories) {
            byCategory[cat] = round((alt.estimated.totals[cat] ?? 0) + (alt.totals[cat] ?? 0));
          }
          return { method: "prior_year" as const, categories: volatileCategories, byCategory };
        })()
      : null;

  /**
   * Review PR 8.1: say what the forecast is holding back, when it is enough
   * of the year to matter.
   *
   * Raised here for the same reason as the roster warning below: the
   * measurement is the forecast's (it decided per key what was a one-off),
   * the threshold is a product judgement, and warnings are this function's
   * output. Absolute value, so a large negative adjustment held back is
   * declared the same way a large payment is.
   */
  if (ytdGross > 0 && Math.abs(forecast.oneOffs.total) > ytdGross * ONE_OFFS_MATERIAL_SHARE) {
    warnings.push(
      warn.oneOffsMaterial(
        (Math.abs(forecast.oneOffs.total) / ytdGross) * 100,
        forecast.oneOffs.byKey.map((o) => o.key),
      ),
    );
  }

  /**
   * Step 12a: the forecast holds the latest roster, so say so when the roster
   * has been moving.
   *
   * Raised here rather than inside `buildForecast` because warnings are this
   * function's output, and because the threshold is a product judgement while
   * the measurement is arithmetic — `heldHeadcount` carries the figures and
   * `material` carries the decision to show them.
   *
   * This moves no projected figure, and `forecast.backtest.test.ts` asserts
   * every recurring category at every cut, so it cannot start to.
   */
  if (forecast.heldHeadcount?.material) {
    const h = forecast.heldHeadcount;
    warnings.push(
      warn.forecastHoldsHeadcount({
        first: h.first,
        last: h.last,
        periods: h.periods,
        remainingSlots: h.remainingSlots,
      }),
    );
  }

  // Full year = uploaded + estimated past gaps + forecast future (step 14).
  const est = forecast.estimated;
  const fullYearGross = round(ytdGross + est.gross + forecast.gross);
  const fullYearNet = round(ytdNet + est.net + forecast.net);
  const fullYearEmployerCosts = round(
    actualEmployerCosts + est.employerCosts + forecast.employerCosts,
  );
  const fullYearDeductions = round(
    actualEmployeeDeductions + est.employeeDeductions + forecast.employeeDeductions,
  );
  const fullYearBalance = round(actualBalance + est.balance + forecast.balance);
  const fullYearEarningsBalance = round(
    actualEarningsBalance + est.earningsBalance + forecast.earningsBalance,
  );

  /**
   * **Uploaded plus estimated** (review PR 8.3): the position at the last
   * elapsed slot, which is the population the budget's "used" bar is measured
   * over. It read `bridge.actual` — uploaded only — against an "elapsed" that
   * counted the estimated slot, so US 2026 showed 85.0% used against 88.5%
   * elapsed and invited the reader to see an underspend of one whole period.
   */
  const elapsedTotals = {
    gross: round(ytdGross + est.gross),
    net: round(ytdNet + est.net),
    totalEmploymentCost: round(ytdGross + est.gross + actualEmployerCosts + est.employerCosts),
  };

  /**
   * The budget's to-date position, over the slot calendar (review PR 8.3).
   *
   * The elapsed slots are the uploaded ones plus the past gaps the engine
   * estimated, which is the same population `elapsedTotals` sums — so the
   * two sides of the used-versus-elapsed bar cannot drift apart again.
   */
  const budget = budgetInput
    ? computeBudgetView({
        amount: budgetInput.amount,
        basis: budgetInput.basis,
        phasing: budgetInput.phasing,
        mode: budgetInput.mode,
        expected,
        elapsedSlotIndexes: [
          ...actualSlots.map((sl) => sl.index),
          ...missing.map((sl) => sl.index),
        ],
        elapsed: elapsedTotals,
        fullYear: {
          gross: fullYearGross,
          net: fullYearNet,
          totalEmploymentCost: round(fullYearGross + fullYearEmployerCosts),
        },
        priorYearBySlot: previousYearCostBySlot,
        decimals,
      })
    : null;

  // Forecast covers both the estimated past gaps and the future, so the
  // components table's "Full year" column reconciles with the bridge.
  const categoryForecast = sumCategories([est.totals, forecast.totals]);
  const categoryFullYear = sumCategories([ytdCategories, categoryForecast]);

  const signState = new Map<string, { neg: boolean; pos: boolean }>();
  for (const p of actual) {
    for (const c of p.components) {
      const s = signState.get(c.key) ?? { neg: false, pos: false };
      if (c.negRows > 0) s.neg = true;
      if (c.posRows > 0) s.pos = true;
      signState.set(c.key, s);
    }
  }
  const mixedKeys = [...signState.entries()]
    .filter(([key, s]) => s.neg && s.pos && isDedOrEmployer(resolve(key)))
    .map(([key]) => key);
  if (mixedKeys.length > 0) warnings.push(warn.mixedSign(mixedKeys));

  const uncategorisedKeys = Array.from(new Set(periodRows.flatMap((r) => r.uncategorisedKeys)));

  /**
   * Hoisted out of the returned object so paid leave can be taken from exactly
   * the figures the categories panel shows (review PR 11.1). Summed across
   * periods, not overwritten — see the note that used to sit here.
   */
  const ytdByKey = periodRows.reduce<Record<string, { category: Category; total: number }>>(
    (acc, r) => {
      for (const [k, v] of Object.entries(r.byKey)) {
        const running = acc[k];
        acc[k] = { category: v.category, total: (running?.total ?? 0) + v.total };
      }
      return acc;
    },
    {},
  );

  // ---- paid leave (review PR 11.1) ----
  //
  // Occurrences are **employee-periods**, taken from the per-component
  // positive-row counts the aggregates already carry: a component paid to 12
  // people in each of 11 months is 132 occurrences. That is the figure HR asks
  // for ("how much personal leave did we have?") and it is not the number of
  // people, which one id appearing in 11 months would overstate elevenfold.
  const occurrencesByKey = new Map<string, number>();
  for (const p of actual) {
    for (const c of p.components) {
      if (c.posRows > 0) {
        occurrencesByKey.set(c.key, (occurrencesByKey.get(c.key) ?? 0) + c.posRows);
      }
    }
  }

  const leaveTotals = leaveTotalsOf(ytdByKey);
  const leaveComponents = Object.entries(ytdByKey)
    .map(([key, entry]) => ({ key, entry, tag: leaveTagOf(key, entry.category) }))
    .filter((c): c is { key: string; entry: { category: Category; total: number }; tag: LeaveTag } =>
      c.tag !== null,
    )
    .map((c) => ({
      key: c.key,
      tag: c.tag,
      category: c.entry.category,
      total: round(c.entry.total),
      occurrences: occurrencesByKey.get(c.key) ?? null,
    }))
    .sort((a, b) => Math.abs(b.total) - Math.abs(a.total));

  const baseForLeave = ytdCategories.base_salary ?? 0;
  const personalKeys = leaveComponents.filter((c) => c.tag === "personal");
  const personalOccurrences = personalKeys.reduce<number | null>(
    (acc, c) => (c.occurrences === null ? acc : (acc ?? 0) + c.occurrences),
    null,
  );

  /**
   * Days only where a days or hours column is actually mapped. With none, the
   * panel says "amount only" rather than printing 0 days beside a six-figure
   * amount — which would read as "we paid 216,209.12 for no time off".
   */
  const leaveDays = quantityTotals.absence_days ?? null;

  const leave: LeaveView = {
    total: round(leaveTotals.total),
    byTag: Object.fromEntries(
      Object.entries(leaveTotals.byTag).map(([tag, value]) => [tag, round(value)]),
    ) as Partial<Record<LeaveTag, Money>>,
    shareOfBase: pct(leaveTotals.total, baseForLeave),
    personal: round(leaveTotals.byTag.personal ?? 0),
    personalOccurrences,
    days: leaveDays,
    components: leaveComponents,
  };

  // An ambiguous column is uncategorised, so it would otherwise appear in both
  // warnings with two different explanations. It gets the specific question and
  // is taken out of the generic notice.
  const ambiguousByKey = new Map<string, string>();
  for (const row of periodRows) {
    for (const a of row.ambiguousKeys) ambiguousByKey.set(a.key, a.question);
  }
  const ambiguousEntries = [...ambiguousByKey].map(([key, question]) => ({ key, question }));
  if (ambiguousEntries.length > 0) warnings.push(warn.ambiguousComponents(ambiguousEntries));

  const unmatchedKeys = uncategorisedKeys.filter((k) => !ambiguousByKey.has(k));
  if (unmatchedKeys.length > 0) warnings.push(warn.uncategorised(unmatchedKeys));

  /**
   * **The employer-cost figures, defined once so two screens cannot disagree.**
   *
   * They did. `employerOnCostTotal` was every employer cost while
   * `employerOnCostRate` was employer *social security* over gross, so the US
   * year reported an on-cost rate of 7.4% against costs that were 22.13% of
   * gross. Worse, the KPI card added `employerOnCostTotal` to income tax and
   * employee social security and called the sum "Taxes and social security":
   * 334,480.00 of health insurance and 79,010.17 of 401(k) match counted as
   * tax, so the card read 1,327,381.42 beside a Statutory panel on the same
   * page reading 893,580.69.
   *
   * Four figures, each named for what it is. The card and the panel both read
   * from here rather than each adding its own.
   */
  const sumYtd = (categories: readonly Category[]) =>
    categories.reduce((total, c) => total + (ytdCategories[c] ?? 0), 0);

  /** What a government compels: social security plus employer payroll taxes. */
  const statutoryEmployerTotal = sumYtd(STATUTORY_EMPLOYER_CATEGORIES);
  /** What the employer chose to give: the match and the health premium. */
  const benefitsAndRetirementEmployer = sumYtd(BENEFITS_AND_RETIREMENT_EMPLOYER_CATEGORIES);

  const statutory = {
    effectiveTaxRate: pct(ytdCategories.income_tax ?? 0, ytdGross),
    employeeSocialSecurityRate: pct(ytdCategories.social_security_employee ?? 0, ytdGross),
    /** Every employer cost over gross — the same numerator as the total. */
    employerOnCostRate: pct(actualEmployerCosts, ytdGross),
    employerOnCostTotal: round(actualEmployerCosts),
    statutoryEmployerTotal: round(statutoryEmployerTotal),
    /** Income tax + employee social security + **statutory** employer only. */
    taxesAndSocialSecurity: round(
      (ytdCategories.income_tax ?? 0) +
        (ytdCategories.social_security_employee ?? 0) +
        statutoryEmployerTotal,
    ),
    benefitsAndRetirementEmployer: round(benefitsAndRetirementEmployer),
  };

  const fixedMoney = round(
    (ytdCategories.base_salary ?? 0) +
      (ytdCategories.allowance ?? 0) +
      (ytdCategories.other_earning ?? 0),
  );
  const variableMoneyValue = (c: Category) => ytdCategories[c] ?? 0;
  const variableMoney = round(
    variableMoneyValue("bonus_commission") + variableMoneyValue("overtime"),
  );
  const mix = {
    fixed: fixedMoney,
    variable: variableMoney,
    variablePayShare: pct(variableMoney, ytdGross),
    overtimePctOfBase: pct(variableMoneyValue("overtime"), variableMoneyValue("base_salary")),
  };

  /**
   * Hours and overtime (review PR 11.2).
   *
   * `?? null` rather than `?? 0` throughout: a company with no hours column
   * has not worked no overtime, and the panel must be able to say "not mapped"
   * rather than print a confident zero.
   */
  /**
   * **FTE is a snapshot field, not a component** — `employee_snapshots.fte`,
   * which `suggestColumnRole` maps an `FTE` column onto. So the figure comes
   * from the period input, and `fteTotalOf` is only the fallback for a register
   * that happens to carry FTE as a counted column instead.
   */
  const fteByPeriod = actual
    .map((p, i) => {
      const row = periodRows[i];
      return p.fteTotal ?? (row ? fteTotalOf(row) : null);
    })
    .filter((v): v is number => v !== null);
  /**
   * Rounded for display only. Every figure derived from it divides by the
   * **unrounded** mean: dividing the year's cost by a 47.48 that is really
   * 47.4832 moved cost per FTE by AUD 7.90, and compounding a display rounding
   * into an arithmetic one is how two figures on a screen come to disagree.
   */
  const avgFteRaw = fteByPeriod.length > 0 ? average(fteByPeriod) : null;
  const avgFte = avgFteRaw === null ? null : roundMoney(avgFteRaw);
  const hoursWorked = quantityTotals.hours_worked ?? null;
  const overtimeHours = quantityTotals.overtime_hours ?? null;
  const hoursAttended =
    hoursWorked !== null && overtimeHours !== null ? hoursWorked + overtimeHours : null;
  const fullYearEmploymentCost = round(fullYearGross + fullYearEmployerCosts);
  const hours: HoursView = {
    worked: hoursWorked,
    overtime: overtimeHours,
    overtimeShare:
      overtimeHours !== null && hoursAttended !== null ? pct(overtimeHours, hoursAttended) : null,
    overtimePerHead:
      overtimeHours !== null && avgHeadcountYtd > 0
        ? roundMoney(overtimeHours / avgHeadcountYtd)
        : null,
    overtimePerFte:
      overtimeHours !== null && avgFteRaw !== null && avgFteRaw > 0
        ? roundMoney(overtimeHours / avgFteRaw)
        : null,
    avgFte,
    costPerFte:
      avgFteRaw !== null && avgFteRaw > 0 ? round(fullYearEmploymentCost / avgFteRaw) : null,
  };

  const employerCostForPeriod = (p: AnnualPeriodInput): number => {
    const row = buildCategoryTotals(p.components, resolve).byCategory;
    return EMPLOYER_COST_CATEGORIES.reduce((total, c) => total + (row[c] ?? 0), 0);
  };

  const yoy = computeYoY({
    current: actual,
    previous: previousYear?.periods ?? [],
    forecastFullYearGross: forecastAvailable ? fullYearGross : undefined,
    employerCostFor: employerCostForPeriod,
    /**
     * The company's own saved categories reach the year-on-year driver bridge
     * through the same `resolve` every other total here uses (review PR 9.1),
     * so a heading a payroll admin categorised in the wizard is categorised on
     * that panel too.
     */
    categoryTotalsFor: (p) => {
      const totals = buildCategoryTotals(p.components, resolve);
      return { byCategory: totals.byCategory, byKey: totals.byKey };
    },
    fiscalStartMonth,
    decimals,
  });

  // ---- departments (step 15, finding C6) ----
  const companyGrowth = ytdGross > 0 ? fullYearGross / ytdGross : 1;
  const departments: DepartmentView[] = (opts.departments ?? []).map((d) => {
    const components = d.components.map((c) => ({
      key: c.key,
      total: c.total,
      negRows: c.negRows ?? 0,
      posRows: c.posRows ?? 0,
    }));
    const row = buildCategoryTotals(components, resolve);
    const employerCosts = EMPLOYER_COST_CATEGORIES.reduce(
      (acc, c) => acc + (row.byCategory[c] ?? 0),
      0,
    );
    // Cost = gross + employer costs. Employee deductions are already *inside*
    // gross, so adding them (as v1 did) inflated every department by its own
    // withholdings and pushed cost per head above the company average.
    const deptFlows = flowsByDepartment.get(d.department);
    const deptFte = d.fteTotal ?? fteTotalOf(row);
    const deptGross = typeof d.gross === "number" ? d.gross : sumEarnings([row]);
    const actualDep = round(deptGross + employerCosts);
    const avgHeadcount = average(d.headcounts);
    return {
      department: d.department,
      // People, not money: two decimals whatever the currency is.
      avgHeadcount: roundMoney(avgHeadcount),
      actual: actualDep,
      fullYear: round(actualDep * companyGrowth),
      shareOfTotal: null,
      costPerHeadFullYear: avgHeadcount > 0 ? round((actualDep * companyGrowth) / avgHeadcount) : 0,
      costPerHeadYtd: avgHeadcount > 0 ? round(actualDep / avgHeadcount) : 0,
      // Days, not money: likewise kept at the two-decimal default.
      absencesDays: roundMoney(row.quantities.absence_days ?? 0),
      absencesAmount: round(row.byCategory.absence_deduction ?? 0),
      // Hours are counts too, and absent means absent rather than zero
      // (review PR 11.2).
      joiners: deptFlows?.joinerTotal ?? 0,
      leavers: deptFlows?.leaverTotal ?? 0,
      turnoverRate: deptFlows?.turnoverRate ?? null,
      avgHeadcountEmployed:
        deptFlows === undefined ? null : roundMoney(deptFlows.avgHeadcount),
      smallGroup: deptFlows !== undefined && deptFlows.avgHeadcount < SMALL_GROUP_HEADCOUNT,
      leaveTotal: round(leaveTotalsOf(row.byKey).total),
      personalLeaveTotal: round(leaveTotalsOf(row.byKey).byTag.personal ?? 0),
      overtimeHours:
        row.quantities.overtime_hours === undefined
          ? null
          : roundMoney(row.quantities.overtime_hours),
      hoursWorked:
        row.quantities.hours_worked === undefined ? null : roundMoney(row.quantities.hours_worked),
      avgFte: deptFte === null ? null : roundMoney(deptFte / Math.max(d.headcounts.length, 1)),
    };
  });
  const totalDeptActual = departments.reduce((a, d) => a + d.actual, 0);
  for (const d of departments) d.shareOfTotal = pct(d.actual, totalDeptActual);

  // ---- period series (step 16, finding C7) ----
  const slotByIndex = new Map(expected.map((s) => [s.index, s]));
  const rows: AnnualPeriodRow[] = actual.map((p, i) => {
    const byCategory = periodRows[i]?.byCategory;
    const employerCosts = round(
      EMPLOYER_COST_CATEGORIES.reduce((total, c) => total + (byCategory?.[c] ?? 0), 0),
    );
    return {
      label: slotByIndex.get(actualSlots[i]?.index ?? -1)?.label ?? p.periodEnd,
      code: slotByIndex.get(actualSlots[i]?.index ?? -1)?.code ?? p.periodEnd,
      // The register's own dates, not the slot's: an `actual` row is a period
      // somebody uploaded, and a 26th-to-25th cycle does not start on the day
      // its calendar slot does.
      start: p.periodStart,
      end: actualSlots[i]?.end ?? p.periodEnd,
      payDate: p.payDate ?? null,
      kind: "actual" as PeriodKind,
      gross: p.gross,
      net: p.net,
      totalEmploymentCost: round(p.gross + employerCosts),
      employerCosts,
      // Employed at the period end, not the register's row count. `p.headcount`
      // is still the row count and still what the tie-outs reconcile against.
      headcount: headcount.perPeriod[i]?.headcount ?? p.headcount,
      paid: headcount.perPeriod[i]?.paid ?? p.headcount,
      joiners: headcount.perPeriod[i]?.joiners ?? null,
      leavers: headcount.perPeriod[i]?.leavers ?? null,
    };
  });

  for (const ep of forecast.perEstimated) {
    rows.push({
      label: ep.slot.label,
      code: ep.slot.code,
      start: ep.slot.start,
      end: ep.slot.end,
      payDate: null,
      kind: "estimated",
      gross: ep.gross,
      net: ep.net,
      totalEmploymentCost: round(ep.gross + ep.employerCosts),
      employerCosts: ep.employerCosts,
      headcount: lastHeadcount,
      paid: null,
      joiners: null,
      leavers: null,
    });
  }
  // Any gap left unestimated is still drawn, so a missing month never silently
  // disappears from the chart (finding U8).
  if (!estimateMissing) {
    for (const slot of missing) {
      rows.push({
        label: slot.label,
        code: slot.code,
        start: slot.start,
        end: slot.end,
        payDate: null,
        kind: "missing",
        gross: 0,
        net: 0,
        totalEmploymentCost: 0,
        employerCosts: 0,
        headcount: null,
        paid: null,
        joiners: null,
        leavers: null,
      });
    }
  }
  for (const fp of forecast.perPeriod) {
    rows.push({
      label: fp.slot.label,
      code: fp.slot.code,
      start: fp.slot.start,
      end: fp.slot.end,
      payDate: null,
      kind: "forecast",
      gross: fp.gross,
      net: fp.net,
      totalEmploymentCost: round(fp.gross + fp.employerCosts),
      employerCosts: fp.employerCosts,
      headcount: lastHeadcount,
      paid: null,
      joiners: null,
      leavers: null,
    });
  }
  rows.sort((a, b) => {
    const ia = expected.findIndex((s) => s.label === a.label);
    const ib = expected.findIndex((s) => s.label === b.label);
    return (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) - (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
  });

  /**
   * **The calendar-month view, on both bases** (review PR 10 item 1).
   *
   * Derived from `rows`, which are already computed, so it costs no query and
   * cannot disagree with the period table it sits beside. Both bases are
   * returned rather than one plus a parameter, so the panel's toggle is a
   * client-side switch: asking the server again for the same arithmetic over
   * the same rows would be a round trip to compute a different weighting.
   *
   * Computed for every cadence including `monthly`, where it is nearly the
   * identity but not quite — a 26th-to-25th monthly cycle has a different
   * accrual month from its own period, which is exactly the company that needs
   * this most.
   */
  const monthlyInput: MonthlyPeriodInput[] = rows.map((r) => ({
    label: r.label,
    start: r.start,
    end: r.end,
    payDate: r.payDate,
    kind: r.kind,
    gross: r.gross,
    net: r.net,
    employerCosts: r.employerCosts,
    totalEmploymentCost: r.totalEmploymentCost,
  }));
  const monthly = {
    accrual: computeMonthlyView(monthlyInput, { basis: "accrual", decimals }),
    cash: computeMonthlyView(monthlyInput, { basis: "cash", decimals }),
  };

  const coverage: Coverage = {
    expected: expected.length === 0 && actual.length === 0 ? 0 : expected.length,
    uploaded: actual.length,
    percent: expected.length > 0 ? pct(actual.length, expected.length) : null,
    lastPeriodEnd: actual.length > 0 ? (actual[actual.length - 1]?.periodEnd ?? null) : null,
    missing,
    estimatedLabels: forecast.perEstimated.map((e) => e.slot.label),
  };

  const headcountFullYearCounts = [
    ...headcount.perPeriod.map((p) => p.headcount),
    ...forecast.perEstimated.map(() => lastHeadcount),
    ...forecast.perPeriod.map(() => lastHeadcount),
  ];

  return {
    year,
    periodType,
    currency,
    allPeriodTypes,
    allCurrencies,
    forecastMethod: forecast.method,
    methodsAvailable: forecast.methodsAvailable,
    assumptions: forecast.assumptions,
    heldHeadcount: forecast.heldHeadcount,
    warnings,
    coverage,
    missingLabels: missing.map((m) => m.label),
    categories: {
      byCategory: ytdCategories,
      // Sum across periods, not overwrite. `acc[k] = v` left byKey holding the
      // last period alone, so expanding a category showed one month under a
      // year's label, the "Uncategorised components" row contradicted the
      // "Earnings not categorised" row three lines above it in the same table,
      // and the Excel Components sheet headed "Total to date" was December.
      byKey: ytdByKey,
      quantities: quantityTotals,
      mixedSignKeys: mixedKeys,
      uncategorisedKeys,
      // Carried on the summary as well as in the warning, so the category
      // manager can put the question beside the column it is about.
      ambiguousKeys: ambiguousEntries,
    },
    leave,
    attrition,
    categoryForecast: categoryForecast,
    categoryFullYear: categoryFullYear,
    oneOffsExcluded: forecast.oneOffs,
    budget,
    forecastAlternative,
    quantities: quantityTotals,
    bridge: {
      actual: buildBridge(
        ytdGross,
        actualEmployerCosts,
        actualEmployeeDeductions,
        actualEarningsBalance,
        actualBalance,
        ytdNet,
        decimals,
      ),
      forecast: buildBridge(
        round(est.gross + forecast.gross),
        round(est.employerCosts + forecast.employerCosts),
        round(est.employeeDeductions + forecast.employeeDeductions),
        round(est.earningsBalance + forecast.earningsBalance),
        round(est.balance + forecast.balance),
        round(est.net + forecast.net),
        decimals,
      ),
      fullYear: buildBridge(
        fullYearGross,
        fullYearEmployerCosts,
        fullYearDeductions,
        fullYearEarningsBalance,
        fullYearBalance,
        fullYearNet,
        decimals,
      ),
    },
    forecastPerPeriod: forecast.perPeriod.map((fp) => ({
      label: fp.slot.label,
      gross: fp.gross,
      employeeDeductions: fp.employeeDeductions,
      employerCosts: fp.employerCosts,
      net: fp.net,
    })),
    periods: rows,
    statutoryYearBasis: opts.statutoryYearBasis ?? DEFAULT_STATUTORY_YEAR_BASIS,
    monthly,
    headcount,
    avgHeadcountYtd,
    avgHeadcountFullYear: headcountFullYearCounts.length > 0 ? average(headcountFullYearCounts) : 0,
    hours,
    statutory,
    mix,
    yoy,
    departments: [...departments].sort((a, b) => b.actual - a.actual),
  };
}

function isDedOrEmployer(category: Category): boolean {
  return (
    EMPLOYEE_DEDUCTION_CATEGORIES.includes(category) || EMPLOYER_COST_CATEGORIES.includes(category)
  );
}

function sumDeductions(rows: readonly CategoryTotals[]): number {
  return rows.reduce(
    (acc, r) =>
      acc +
      (r.byCategory.income_tax ?? 0) +
      (r.byCategory.social_security_employee ?? 0) +
      (r.byCategory.other_deduction ?? 0) +
      (r.byCategory.absence_deduction ?? 0),
    0,
  );
}

/**
 * Every employer category, not the two that used to be all of them.
 *
 * It named `social_security_employer` and `other_employer_cost` outright, so
 * the moment review PR 8.2 moved the 401(k) match and the health premium into
 * categories of their own, the actual total employment cost silently fell by
 * the whole of both — on the register, not in a forecast.
 */
function sumEmployerCosts(rows: readonly CategoryTotals[]): number {
  return rows.reduce(
    (acc, r) =>
      acc + EMPLOYER_COST_CATEGORIES.reduce((total, c) => total + (r.byCategory[c] ?? 0), 0),
    0,
  );
}

function sumEarnings(rows: readonly CategoryTotals[]): number {
  return rows.reduce(
    (acc, r) =>
      acc +
      (r.byCategory.base_salary ?? 0) +
      (r.byCategory.allowance ?? 0) +
      (r.byCategory.bonus_commission ?? 0) +
      (r.byCategory.overtime ?? 0) +
      (r.byCategory.other_earning ?? 0),
    0,
  );
}
