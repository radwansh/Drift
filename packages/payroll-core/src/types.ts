import type { Category } from "./annual/types";
export interface PeriodBoundaries {
  periodType: "monthly" | "weekly" | "bi_monthly" | "bi_weekly";
  start: Date;
  end: Date;
  label: string;
}

export interface EmployeeRecord {
  externalId: string;
  name: string;
  department: string | null;
  components: Record<string, number | null>;
  grossSalary: number;
  netSalary: number;
  /**
   * `employee_snapshots.hire_date` / `.termination_date`, verbatim (PR 6.4).
   *
   * Optional, because a company that mapped neither column still compares: the
   * life-event detection simply finds nothing, which is the honest answer
   * rather than a guess from presence.
   */
  hireDate?: string | null;
  terminationDate?: string | null;
  /**
   * `employee_snapshots.dimensions` — the register's own categorical
   * columns, by the name the admin accepted in the wizard (review PR 5.5).
   *
   * Here because one rule needs it: an FLSA status is a fact about the
   * person on that row, not about the money, and `Exempt` sat in a column
   * nothing read. Absent for a caller that has none, which is every
   * non-US register and every pure test that does not care.
   */
  dimensions?: Readonly<Record<string, string>>;
  /**
   * `employee_snapshots.fte` (review PR 5.7).
   *
   * A base-pay movement that an FTE change explains is the payroll working:
   * the message says so rather than leaving the reader to find out, and the
   * duplicate-payment rule will not fire while it moved. May legitimately
   * exceed 1 — some registers express overtime as FTE.
   */
  fte?: number | null;
}

/** The five statuses. A stored column, and what every consumer switches on. */
export type ComparisonStatus = "unchanged" | "increased" | "decreased" | "new" | "departed";

/**
 * **A life event, kept separate from the five statuses** (PR 6.4).
 *
 * Not a sixth and seventh `status` value: `status` is stored on
 * `comparison_results`, buckets the distribution and is what existing code
 * switches on, so widening it would change the meaning of rows already in the
 * database. This is orthogonal — somebody can be "decreased" *and* "leaving",
 * and the reader needs both facts rather than one of them.
 *
 *   `leaving`            a termination date in this period, or termination pay
 *   `first_full_period`  hired part-way through the previous period
 *   `id_reused`          name **and** hire date both differ across the pair
 */
export type ComparisonLifeEvent = "leaving" | "first_full_period" | "id_reused";

export interface MatchedPair {
  employeeExternalId: string;
  employeeName: string;
  department: string | null;
  current: EmployeeRecord | null;
  previous: EmployeeRecord | null;
  status: ComparisonStatus;
}

export interface ComponentDelta {
  component: string;
  previousValue: number | null;
  currentValue: number | null;
  absoluteDiff: number | null;
  percentageDiff: number | null;
}

export interface ComparisonOutput {
  employeeExternalId: string;
  employeeName: string;
  department: string | null;
  currentComponents: Record<string, number | null>;
  previousComponents: Record<string, number | null>;
  componentDeltas: ComponentDelta[];
  currentGross: number | null;
  previousGross: number | null;
  currentNet: number | null;
  previousNet: number | null;
  grossDelta: number | null;
  netDelta: number | null;
  status: ComparisonStatus;
  /** PR 6.4. Null for the ordinary case, which is most rows. */
  lifeEvent: ComparisonLifeEvent | null;
  /** The current row's hire date, else the previous row's. */
  hireDate: string | null;
  terminationDate: string | null;
  /** The hire date falls inside the current period — a joiner, by date. */
  joinedInPeriod: boolean;
  /** The termination date falls inside the current period — a leaver, by date. */
  leftInPeriod: boolean;
  anomalyFlags: Array<{
    type: string;
    severity: "info" | "warning" | "critical";
    description: string;
  }> | null;
}

/** A period-over-period money total and its movement. */
import type { DriverBridge } from "./driver-bridge";

export interface PeriodTotal {
  previous: number;
  current: number;
  absolute: number;
  percentage: number | null;
}

export interface AggregatedSummary {
  /**
   * The headline figure, and it is **net** — what actually left the bank.
   *
   * It used to be the sum of every mapped component, which is neither gross nor
   * net: with positive deduction columns it came to gross plus total
   * deductions, running 42% above the true net movement on the sample
   * registers while being labelled "total payroll" by the dashboard, the AI
   * narrative and the audit summary. `totalNet` carries the same movement with
   * both period figures beside it; this stays because several consumers read
   * it, and it is now the same number.
   */
  totalPayrollVariance: { absolute: number; percentage: number | null };
  /** Net, summed from each employee's own net rather than from components. */
  totalNet: PeriodTotal;
  /** Gross, for anything costing the payroll rather than paying it. */
  totalGross: PeriodTotal;
  /**
   * **Every employer cost on the register** (review PR 9.2), summed from the
   * components in `EMPLOYER_COST_CATEGORIES`.
   *
   * Absolute per key over the whole register, not per employee, which is
   * exactly what `buildCategoryTotals` does for the annual engine — so the
   * comparison and the annual view cannot disagree about what a period of
   * employer cost came to.
   */
  totalEmployerCosts: PeriodTotal;
  /**
   * **What the pay run costs the employer**: gross plus every employer cost
   * (review PR 9.2). The Dashboard's first KPI, with net and gross demoted to
   * its caption.
   *
   * The summary carried net and gross alone, and the headline was net — so
   * the employer's own cost was invisible on the screen built to approve a pay
   * run. AU February to March 2027: net rose 64,436.21 and the pay run cost
   * rose **106,347.21**, the difference being a 72,000.00 bonus's tax and
   * super. US to 14 November 2026: net +8,258.69 against a cost of
   * **+14,399.22**.
   */
  totalEmploymentCost: PeriodTotal;
  /**
   * **The two halves of the net movement**, over continuing employees (review
   * PR 9.2): the sum of the positive per-employee net changes, and of the
   * negative ones.
   *
   * Not derivable from `totalNet`, which is their sum and hides both — a
   * month where 24 people gained 999.44 and 6 lost 2,205.65 nets to
   * −1,206.21 and reads as a quiet month. Joiners and leavers are excluded,
   * because a first or final pay is not a movement in anybody's pay.
   */
  increasesTotal: number;
  decreasesTotal: number;
  /**
   * **Why the cost moved** (review PR 9.1), on the total-employment-cost basis.
   *
   * Nothing in the product answered that question: there were no driver fields
   * at all, and the "Variance by pay component" chart plotted every column on
   * one money axis — so Australian February to March 2027 drew bars summing to
   * 141,940.71 against a gross change of +99,755.21, because PAYG withholding,
   * employer super and overtime **hours** were all in it.
   *
   * The lines sum to `totalEmploymentCost.absolute` exactly, by construction.
   * See `driver-bridge.ts` for what lands in `other` and why.
   */
  drivers: DriverBridge;
  /**
   * Employees whose gross or net was absent, so the totals above exclude them.
   * A null figure must never read as zero — that is how a wrong total hides.
   * Counted per side, so one employee missing both counts twice.
   */
  incompleteTotals: { grossMissing: number; netMissing: number };
  employeesAffected: { total: number; increased: number; decreased: number; unchanged: number };
  /**
   * First appearance in this register, and absence from it.
   *
   * Kept, and still the same numbers — several consumers read them, and they
   * are the honest answer for a company that mapped no dates. They are the
   * **caption** on the dashboard cards now ("3 no longer paid"), not the
   * headline: presence is not the same question as employment.
   */
  newEmployees: number;
  departedEmployees: number;
  /**
   * **Joined and left by date** (PR 6.4), which is what the cards lead with.
   *
   * Null when no row in either register carries the date, where 0 would be a
   * claim. May→June 2027 reported 0 departures with Kieran Doyle's termination
   * dated the 11th on his own row.
   */
  joinedByDate: number | null;
  leftByDate: number | null;
  /** How many rows carry each life event, for the "N leaving" style captions. */
  lifeEvents: { leaving: number; firstFullPeriod: number; idReused: number };
  largestIncrease: { employeeName: string; department: string | null; amount: number } | null;
  largestDecrease: { employeeName: string; department: string | null; amount: number } | null;
  averageChange: { absolute: number; percentage: number | null };
  distribution: Array<{ label: string; count: number; color: string }>;
  /**
   * Money only. Quantities and ignored columns are not here — see
   * `quantityBreakdown`. `category` is carried so a chart can group earnings,
   * deductions and employer costs rather than plotting them on one axis.
   */
  componentBreakdown: Array<{
    component: string;
    totalChange: number;
    employeeCount: number;
    category: Category;
  }>;
  /**
   * **One note for a thing that happened to everybody**, instead of one
   * warning each.
   *
   * An annual bonus, a pay rise, an enterprise-agreement increase: when the
   * same component moves the same way for more than half the people compared,
   * that is one event. The US year paid a bonus to 43 of 43 in March 2025 and
   * 44 of 44 in March 2026, and each produced a warning per person.
   */
  companyNotes: Array<{
    component: string;
    direction: "up" | "down";
    /** How many of the compared employees moved that way. */
    employeeCount: number;
    comparedCount: number;
    totalChange: number;
  }>;
  /**
   * Hours, days and anything else `other_quantity` or `absence_days`.
   *
   * Its own list because these are **not money**: they went into the component
   * breakdown and were drawn on a currency axis, so "Ordinary Hours" led the
   * Australian chart. Format with `formatRatio`, never `formatMoney`.
   */
  quantityBreakdown: Array<{
    component: string;
    totalChange: number;
    employeeCount: number;
    category: Category;
  }>;
  departmentBreakdown: Array<{
    department: string;
    headcountCurrent: number;
    headcountPrevious: number;
    totalCurrent: number;
    totalPrevious: number;
    absoluteChange: number;
    percentageChange: number | null;
  }>;
  topMovers: Array<{
    employeeName: string;
    department: string | null;
    previousNet: number;
    currentNet: number;
    changeAmount: number;
    changePercentage: number | null;
  }>;
  anomalies: Array<{
    employeeId: string;
    employeeName: string;
    type: string;
    severity: "info" | "warning" | "critical";
    description: string;
  }>;
}
