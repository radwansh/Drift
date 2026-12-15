export type PeriodType = "monthly" | "weekly" | "bi_monthly" | "bi_weekly";
export type ForecastMethod = "run_rate" | "average" | "prior_year";

export type Category =
  | "base_salary"
  | "allowance"
  | "bonus_commission"
  | "overtime"
  | "other_earning"
  | "income_tax"
  | "social_security_employee"
  | "other_deduction"
  /** 401(k), 403(b), Roth deferrals; Australian salary-sacrifice super. */
  | "retirement_employee"
  /** Medical, dental, vision, HSA, FSA — the employee's own share. */
  | "benefits_employee"
  | "absence_deduction"
  /** The compulsory contribution: US Social Security, Australian SG. */
  | "social_security_employer"
  /** FUTA, SUTA, Australian state payroll tax, workers' compensation. */
  | "payroll_tax_employer"
  /** The 401(k) match; Australian super **above** the guarantee. */
  | "retirement_employer"
  /** Employer-paid health insurance. */
  | "benefits_employer"
  | "other_employer_cost"
  | "absence_days"
  /** Regular hours worked: ordinary time, the hours a salary is stated over. */
  | "hours_worked"
  /** Overtime hours, separate from the hours they are worked on top of. */
  | "overtime_hours"
  | "other_quantity"
  | "ignore"
  | "uncategorised";

export const EARNING_CATEGORIES: readonly Category[] = [
  "base_salary",
  "allowance",
  "bonus_commission",
  "overtime",
  "other_earning",
];

export const EMPLOYEE_DEDUCTION_CATEGORIES: readonly Category[] = [
  "income_tax",
  "social_security_employee",
  "retirement_employee",
  "benefits_employee",
  "other_deduction",
  "absence_deduction",
];

export const EMPLOYER_COST_CATEGORIES: readonly Category[] = [
  "social_security_employer",
  "payroll_tax_employer",
  "retirement_employer",
  "benefits_employer",
  "other_employer_cost",
];

/**
 * **What a government compels, as against what the employer chose to give.**
 *
 * The "Taxes and social security" KPI added *every* employer cost, so a US
 * year counted 334,480.00 of health insurance and 79,010.17 of 401(k) match
 * as tax — 413,490.17 of benefits — and read 1,327,381.42 beside a Statutory
 * panel on the same page reading 893,580.69. Both came off the same summary.
 */
export const STATUTORY_EMPLOYER_CATEGORIES: readonly Category[] = [
  "social_security_employer",
  "payroll_tax_employer",
];

/** Employer-funded benefits and retirement: chosen, not compelled. */
export const BENEFITS_AND_RETIREMENT_EMPLOYER_CATEGORIES: readonly Category[] = [
  "retirement_employer",
  "benefits_employer",
];

/**
 * **The categories that are counted, not paid** (review PR 11.2).
 *
 * Every hours column used to land in `other_quantity`, so the US year reported
 * one figure of 76,846.9 that was 72,632 regular hours and 4,214.9 overtime
 * hours added together — a number that states nothing, and from which no
 * overtime share can be taken. `hours_worked` and `overtime_hours` separate
 * them; `other_quantity` keeps the FTE column and anything else counted.
 *
 * Never pass one of these through `formatMoney` — see the note on
 * `quantityBreakdown` in CLAUDE.md.
 */
export const QUANTITY_CATEGORIES = [
  "absence_days",
  "hours_worked",
  "overtime_hours",
  "other_quantity",
] as const;

export type QuantityCategory = (typeof QUANTITY_CATEGORIES)[number];

/** Narrowing guard, so a `Category` can be bucketed without a cast. */
export function isQuantityCategory(category: Category): category is QuantityCategory {
  return (QUANTITY_CATEGORIES as readonly Category[]).includes(category);
}

export const MONEY_CATEGORIES: readonly Category[] = [
  ...EARNING_CATEGORIES,
  ...EMPLOYEE_DEDUCTION_CATEGORIES,
  ...EMPLOYER_COST_CATEGORIES,
];

/**
 * Every category, as a tuple, so a caller can build a zod enum from it.
 *
 * The list was written out by hand in `routers/annual.ts` as `CategoryEnum`;
 * step 11b needs the same enum in a second router, and a second copy is a
 * second thing to keep in step with the union. `CATEGORY_LABELS` below is
 * `Record<Category, string>`, so a test comparing this against its keys catches
 * a category added to the union and not to this tuple.
 */
export const ALL_CATEGORIES = [
  "base_salary",
  "allowance",
  "bonus_commission",
  "overtime",
  "other_earning",
  "income_tax",
  "social_security_employee",
  "other_deduction",
  "retirement_employee",
  "benefits_employee",
  "absence_deduction",
  "social_security_employer",
  "payroll_tax_employer",
  "retirement_employer",
  "benefits_employer",
  "other_employer_cost",
  "absence_days",
  "hours_worked",
  "overtime_hours",
  "other_quantity",
  "ignore",
  "uncategorised",
] as const satisfies readonly Category[];

export type Money = number;

export const CATEGORY_LABELS: Record<Category, string> = {
  base_salary: "Base salary",
  allowance: "Allowances",
  bonus_commission: "Bonus & commission",
  overtime: "Overtime",
  other_earning: "Other earnings",
  income_tax: "Income tax",
  social_security_employee: "Employee social security",
  other_deduction: "Other deductions",
  retirement_employee: "Retirement (employee)",
  benefits_employee: "Benefits (employee)",
  absence_deduction: "Absence",
  social_security_employer: "Employer social security",
  payroll_tax_employer: "Employer payroll taxes",
  retirement_employer: "Retirement (employer)",
  benefits_employer: "Benefits (employer)",
  other_employer_cost: "Other employer costs",
  absence_days: "Absence days",
  hours_worked: "Hours worked",
  overtime_hours: "Overtime hours",
  other_quantity: "Other quantities",
  ignore: "Ignored",
  uncategorised: "Uncategorised",
};

/** A per-period, per-component aggregated row (output of query Q2). */
export interface ComponentAggregate {
  key: string;
  total: number;
  negRows: number;
  posRows: number;
}

/** A normalized payroll period fed to the annual calculation engine. */
export interface AnnualPeriodInput {
  id: string;
  periodType: PeriodType;
  currency: string;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string; // YYYY-MM-DD
  /**
   * **When the money left the bank** (review PR 10 items 1 and 4).
   *
   * `payroll_periods.pay_date`, which is nullable and null for most uploads:
   * it is set only where a pay-date column was mapped. The cash basis of the
   * monthly view and the pay-date year boundary both need it, and both fall
   * back to `periodEnd` without it — a fallback they report rather than hide,
   * because "paid on the last day of the period" is false for every payroll
   * that pays in arrears.
   */
  payDate?: string | null;
  /**
   * **What kind of pay run this is** (review PR 12.7): `regular`,
   * `supplementary` or `replacement`.
   *
   * Only `supplementary` changes anything — it exempts the period from
   * de-duplication, so a second run carrying the regular period's dates is
   * summed into the slot rather than replacing it. Absent or null keeps the
   * pre-0017 rule, because a period uploaded before the column existed recorded
   * no kind and calling it regular would be a guess.
   */
  runKind?: string | null;
  /**
   * The period's total FTE, summed from `employee_snapshots.fte`
   * (review PR 11.2).
   *
   * `null`/absent means no FTE column is mapped, which is not the same as 0.0
   * FTE — see `NumericOrNull` in `parse-rows.ts` for why the SQL does not
   * COALESCE it.
   */
  fteTotal?: number | null;
  createdAt: string; // ISO timestamp
  headcount: number;
  gross: number;
  net: number;
  components: ComponentAggregate[];
  /**
   * The ids paid in the period. Kept for callers that have nothing more — the
   * no-date fallback in `employee/employment.ts` reads it.
   */
  employeeIds?: string[];
  /**
   * One row per employee, carrying `hire_date`, `termination_date` and gross.
   *
   * What makes "employed at the period end" answerable at all (PR 6.1). The
   * router loads it inside the existing batched query, so it costs no extra
   * round trip; `headcount` above stays the register's **row count**, which is
   * what the reconciliation tie-outs need, and is no longer what the KPI card
   * leads with.
   */
  employmentRows?: EmploymentRowInput[];
}

/**
 * The dates the employment definitions need, restated here so `annual/types.ts`
 * does not import from `employee/`.
 *
 * Structurally identical to `EmploymentRow` in `employee/employment.ts`, which
 * is the owner of the meaning; a mismatch is a type error at the call site
 * rather than a silent divergence.
 */
export interface EmploymentRowInput {
  employeeExternalId: string;
  employeeName?: string | null;
  hireDate: string | null;
  terminationDate: string | null;
  gross: number;
  /**
   * The department on this row (review PR 11.3). A leaver belongs to the
   * department on their **last** row, not their first.
   */
  department?: string | null;
  /**
   * The component keys on this row, supplied **only for a row carrying a
   * termination date** (review PR 11.3).
   *
   * It is how a leaver's type is inferred: a final pay holding notice,
   * redundancy or severance is an involuntary exit. Restricted to leaver rows
   * on purpose — the keys of every row of every period would be the whole
   * components JSON dragged through a query that does not need it, which is
   * the fault the roster CTE's explicit column list exists to avoid.
   */
  finalPayKeys?: readonly string[] | null;
}

export interface ExpectedSlot {
  /**
   * **What a reader sees** (review PR 10 item 2).
   *
   * Dated on a weekly or bi-weekly cadence — "9–22 Aug 2026" — and the month
   * and year on a monthly one. It used to be `BW17`, a number with no dates
   * in it anywhere on screen or in the workbook, so the one slot of the US
   * year nobody uploaded was reported as "BW17, estimated" and a reader had no
   * way to tell which fortnight that was, let alone whether they still had the
   * file. `formatDateRange` writes it, the same formatter every flag message
   * uses, so the month and year appear once where both ends share them.
   */
  label: string;
  /**
   * **The short form, for a dense axis**: `BW17`, `W5`, `Jan`, `B1 Jan`.
   *
   * A bar chart with 26 dated labels on its axis is unreadable, which is why
   * the counted form still exists — but it is the *second* label now rather
   * than the only one. Charts put this on the axis and the dated `label` in
   * the tooltip and in `ChartFrame`'s hidden data table, so the accessible
   * copy of a chart names its periods by date.
   */
  code: string;
  start: string;
  end: string;
  index: number;
}

export interface CategoryTotals {
  byCategory: Partial<Record<Category, number>>;
  quantities: Partial<Record<QuantityCategory, number>>;
  byKey: Record<string, { category: Category; total: number }>;
  mixedSignKeys: string[];
  uncategorisedKeys: string[];
  /**
   * Columns the vocabulary could not place, each with the question to ask
   * (step 11). A subset of `uncategorisedKeys`: these are uncategorised
   * because the classifier declined to guess, not because nothing matched,
   * and they get a question of their own rather than the generic notice.
   */
  ambiguousKeys: { key: string; question: string }[];
}

/**
 * "estimated" is a past slot with no upload whose figures were projected
 * (step 14) — distinct from "forecast", which is the future. The UI draws them
 * differently: estimated outlined, missing hatched, forecast at 40% opacity.
 */
export type PeriodKind = "actual" | "estimated" | "forecast" | "missing";

export interface PeriodResult {
  label: string;
  start: string;
  end: string;
  kind: PeriodKind;
  gross: Money;
  net: Money;
  /** Gross plus employer costs. Replaces the old on-costs-only `employerCost`. */
  totalEmploymentCost: Money;
  headcount: number | null;
  joiners: number | null;
  leavers: number | null;
}
