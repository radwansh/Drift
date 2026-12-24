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

/**
 * **What a flag puts at stake** (review PR 9.3).
 *
 * An anomaly was `{ type, severity, description }` and carried no amount, so
 * nothing on any screen could say how much money a finding was about. None of
 * the seven planted Australian mistakes was costed anywhere, and the three that
 * are overpayments come to 19,885.41 of the year's 31,197.87.
 *
 * ## Why `null` rather than `0`
 *
 * `amount` is a magnitude, never a signed movement, and a flag with no
 * defensible figure carries `exposure: null`. Zero would be summed into the
 * "to check before approval" total and read as "nothing at stake", which is a
 * claim; `null` is counted separately and reported as "and N more with no
 * amount". The flags that legitimately have none are the ones that are not
 * about money leaving: a net movement (which is a movement, and whose base
 * component is already valued by its own flag), a new or removed component, and
 * `employer_contribution_missing`, which is a **mapping** gap — the employer
 * column is unmapped, not unpaid, and nobody owes the employee contribution.
 *
 * ## Why `basis` is a sentence and not a code
 *
 * The same `base_rate_change` type is raised by two rules with two measures —
 * the rate move times the hours for an hourly register, the change in base pay
 * for one with no hours column — so a reader needs to be told which figure they
 * are looking at. It is also what keeps the total checkable: an amount whose
 * meaning is not stated is an amount nobody can verify.
 */
export interface FlagExposure {
  /** Money at stake, always positive. */
  amount: number;
  /** What the figure is, in words: "the rise in base pay", not a code. */
  basis: string;
  /**
   * **Whether this amount belongs in an approval total.**
   *
   * Two different things get an amount under review PR 9.3 and only one of them
   * is money anybody might owe:
   *
   *   - `true` — a **claim**. Something is wrong and this is its size: a
   *     duplicate payment, pay after a termination date, overtime paid to an
   *     exempt employee, a stopped employer match, a negative net, a part
   *     period paid as a whole one, a super shortfall, withholding above a
   *     statutory maximum.
   *   - `false` — a **measurement**. A figure worth printing on the finding
   *     and wrong to add up: `base_rate_change` is the one case today. The
   *     review's item 1 asks for "the change in base" on a base change, and it
   *     is the right number to show beside the movement.
   *
   *     A base movement is the **size of a step**, not an amount of money, and
   *     the Australian fiscal year has both ways that goes wrong. QH-1020's
   *     hourly rate was keyed as 64.50 instead of 46.50 for two months and
   *     then corrected: the register shows a step up of 2,964.00 in November,
   *     a December at the wrong rate with no step at all, and a step down of
   *     2,657.72 in January. The real overpayment is 6,712.08, which is
   *     neither step and is not derivable from either — Clarivo cannot know
   *     46.50 was the right rate. QH-1004's doubled February is the other way:
   *     the money is already counted once as `possible_duplicate_payment`, and
   *     March's step down of 13,173.33 would count it a second time. Summing
   *     a year's base movements is adding up steps, not money.
   *
   * So the amount is kept and the total is not polluted. A screen that wants
   * the figure reads `amount`; a screen that adds up reads `counted` first.
   */
  counted: boolean;
}

/**
 * **What is open to check, in money** (review PR 9.3).
 *
 * The sum the Dashboard's "To check before approval" tile leads with, plus the
 * two things that keep it honest: a split by flag type, so a reader can see
 * what the total is made of, and a count of the flags that carry no amount, so
 * a total of 13,173.33 beside eleven other findings does not read as
 * "13,173.33 is all of it".
 *
 * **Open means warning or critical.** An `info` flag has been explained —
 * a life event, a variable-pay pattern, a company-wide note — and its money is
 * not at stake. Counting those would put every first and final pay of the
 * period into the approval total.
 */
export interface ExposureSummary {
  /** The sum of every open flag's amount that is `counted`. */
  total: number;
  /** Per flag type, largest amount first. `counted` types only. */
  byType: Array<{ type: string; amount: number; count: number }>;
  /** Open flags whose amount is in `total`. */
  counted: number;
  /**
   * Open flags whose amount is **not** in `total` — either none is defensible
   * or the figure measures a movement rather than a claim (`FlagExposure.
   * counted`). Counted as findings, never valued at zero: the tile has to be
   * able to say "13,173.33, and eleven more findings this does not price".
   */
  uncounted: number;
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
    /** Review PR 9.3. Null where no amount is defensible — see `FlagExposure`. */
    exposure: FlagExposure | null;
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
   * **Gross and net are zero on both sides, and the register still holds pay.**
   *
   * Not a rounding artefact and not a quiet month: it means the register's own
   * total columns never reached `employee_snapshots`, so every figure built on
   * gross or net is zero while the components are intact. A screen that reads
   * gross or net must say so rather than print the number — the failure this
   * exists for did not look like a failure. An Australian register's
   * pay-run-cost card read `AUD 1,124,666.80` under the label "gross plus
   * employer costs" when that figure was the employer superannuation alone,
   * and the real gross was `11,312,550.04`.
   *
   * Optional, so every stored summary written before this flag existed still
   * parses. Absent means "not measured", never "checked and fine".
   */
  grossNetUnmapped?: boolean;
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
   * **What is open to check, in money** (review PR 9.3). Summed from the same
   * `anomalies` list below, so the tile and the panel cannot disagree.
   */
  exposure: ExposureSummary;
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
  /**
   * **The variance distribution** (review PR 7.4).
   *
   * `label` stays `string` rather than the engine's own union: the array is
   * stored inside `comparison_runs.result_summary`, and a summary written
   * before the bands were renamed carries the old five. Narrowing the type
   * would make every stored row fail to parse.
   *
   * `color` is **optional and no longer written**. It put red on decreases and
   * green on increases — the opposite of Ink & Signal, where rust is up and
   * cobalt is down — and the chart has always ignored it in favour of
   * `bucketColor`, so it travelled in every stored summary as a wrong answer
   * nobody read. It stays on the type to keep old rows readable.
   */
  distribution: Array<{ label: string; count: number; color?: string }>;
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
    /**
     * **The median absolute movement of this component**, across the people
     * it moved for — the yardstick that tells an ordinary monthly swing from
     * an individual outlier.
     *
     * A company note used to silence *every* individual net-change warning
     * its component drove, however large. Overtime and base pay move for
     * most of a construction workforce every month, so a keying error that
     * multiplied one person's overtime tenfold was downgraded alongside the
     * 815 ordinary movements it hid behind. The comparator refuses to
     * downgrade a movement more than three times this figure.
     *
     * Computed over the movers only, and as a magnitude: the note's own
     * `direction` carries the sign, and a median over signed values on a
     * component that moved both ways would sit near zero and make every
     * mover an outlier.
     */
    medianAbsMove: number;
  }>;
  /**
   * Hours, days and anything else on `QUANTITY_CATEGORIES`.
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
    /** Review PR 9.3. Null where no amount is defensible. */
    exposure: FlagExposure | null;
  }>;
}
