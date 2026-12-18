import type { EmployeeRecord, ComparisonOutput, FlagExposure } from "./types";
import { smallestUnit, DEFAULT_MINOR_UNITS } from "./money";
import { classifyComponent } from "./annual/classify";
import { detectExemptOvertime } from "./us/exempt-overtime";
import { detectMatchStopped } from "./us/retirement-match";
import { hourlyRateMovement, type HourlyRateMovement } from "./hourly-rate";
import { basePayOf, detectPartPeriodPay, isPartPeriod, workingDayShare } from "./part-period";
import type { PeriodWindow } from "./life-events";
import { classifyComponentWithReason } from "./annual/classify";
import type { Category } from "./annual/types";

/**
 * Per-employee exceptions a payroll manager would act on.
 *
 * Step 5 of docs/PAYROLL_AUDIT_FIX_PLAN.md replaced what was here. The old set
 * was three rules, and measured across the twelve `samples/2025` registers it
 * produced **3,166 flags, none critical, 100% of them the same rule**: any
 * component equal to zero, raised twice per employee. On a 150-person month
 * where nobody worked overtime that is 300 flags saying nothing.
 *
 * Meanwhile a 40% base-salary rise — the single most important per-employee
 * event on a pay run — fired nothing at all, and the "large net change" rule
 * divided by the sum of components rather than by net and required that *no*
 * component had changed, so any real driver disqualified it.
 *
 * What replaced it is an exception list: things that are either arithmetically
 * impossible or worth a human looking at, with severity that discriminates.
 * Nothing was ever `critical` before.
 *
 * The vocabulary from `annual/classify.ts` is reused rather than duplicated —
 * one synonym table for both halves of the product, so a register whose base
 * salary column is `Rateb Asasi` gets the same treatment here as it does in
 * the annual engine.
 */

export interface AnomalyFlag {
  type: string;
  severity: "info" | "warning" | "critical";
  description: string;
  /**
   * **What this finding puts at stake** (review PR 9.3), or `null` where no
   * amount is defensible. See `FlagExposure` in `types.ts` for why not zero.
   */
  exposure: FlagExposure | null;
}

export interface AnomalyResult {
  employeeId: string;
  employeeName: string;
  type: string;
  severity: "info" | "warning" | "critical";
  description: string;
  /** Review PR 9.3. */
  exposure: FlagExposure | null;
}

/**
 * Per-company thresholds. Payroll varies too much between companies for one
 * set of numbers to be right: a 10% base movement is routine where pay is
 * largely variable and remarkable where it is not.
 *
 * These live in `companies.settings`, which is jsonb, so no migration.
 */
export interface AnomalyTolerances {
  /** Net movement, as a percentage of the employee's own previous net. */
  netChangePct: number;
  /** Base-salary movement, as a percentage of their own previous base. */
  baseChangePct: number;
  /**
   * A movement below this absolute amount never flags, whatever the
   * percentage. Zero by default — a floor is useful but its right value is
   * currency- and company-specific, so it is opted into rather than guessed.
   */
  minAbsolute: number;
}

export const DEFAULT_TOLERANCES: AnomalyTolerances = {
  // 20% keeps the threshold the old net rule intended, now measured against
  // net rather than against the sum of components.
  netChangePct: 20,
  baseChangePct: 10,
  minAbsolute: 0,
};

export interface AnomalyOptions {
  tolerances?: Partial<AnomalyTolerances>;
  /** Currency minor units, for "is this a real movement at all" (step 8a). */
  decimals?: number;
  /**
   * **The company's own answer for what a component is**, from
   * `component_categories`, falling back to the built-in vocabulary.
   *
   * Without it this detector asked `classifyComponent` directly, so the
   * answers a payroll admin gave in the upload wizard — the ones the gate and
   * the annual engine both honour — never reached the comparison. On a US
   * register where "Regular Earnings" had been answered `base_salary`, base
   * pay was computed from Holiday Pay and PTO Pay alone, so **every period in
   * which somebody took no leave, their base "fell 100%"**: 581
   * `base_rate_change` warnings across 47 comparisons, 479 of them "fell
   * 100.0%", 158 of those for salaried staff who by definition did not change
   * pay. With the saved answers honoured the same year raises 6.
   *
   * Omitted, it is `classifyComponent`, which is what the pure tests use and
   * what a company that has answered nothing gets.
   */
  categoryOf?: (componentKey: string) => Category;
  /**
   * **This employee's variable pay in earlier periods**, newest first — the
   * `bonus_commission` total of each, from however many the caller has.
   *
   * Only `checkNetChange` reads it, and only to decide whether a commission
   * is *ordinary*. A US sales team is paid commission monthly on a
   * fortnightly payroll, so their net swings every other period by design:
   * **320 of the 345 net-change warnings** that year were at least 80%
   * explained by bonus and commission, and a flag that fires every fortnight
   * is one a payroll manager stops reading.
   *
   * Omitted, a movement explained by variable pay is still downgraded — the
   * history only ever *escalates* it back, when this period's figure is more
   * than twice the largest the caller supplied. So a caller with no history
   * is quieter than one with it, never noisier, and that is the safe
   * direction for an option a pure test will not pass.
   */
  variablePayHistory?: readonly number[];
  /**
   * **This employee's base pay in the periods before the pair**, newest
   * first — the `base_salary` total of each, from however many the caller
   * has (review PR 5.7).
   *
   * Only the duplicate-payment rule reads it, and only as the sample for a
   * median: a month's salary paid twice is 2x the median of the months
   * before it, which is a fact about the series and not about the pair. The
   * previous period's own base joins the sample here, so a caller supplies
   * the periods **before** the pair and nothing else.
   *
   * **Part periods are left out, by the caller and here.** A period holding
   * the person's hire or termination date, or opening an employment spell, is
   * a fraction of a month's pay rather than a month's pay, and a median of
   * months cannot take one as a sample. `isPartPeriod` is the test; the
   * caller applies it to the periods it supplies and this file applies it to
   * the previous side, which joins the sample here rather than in the caller.
   *
   * **Two samples at least, after that exclusion, or the rule does not fire.**
   * PO-0402 goes from 870.00 to 1,740.00 — exactly 2x — because his first
   * period was a half period and his second is his first full one. With the
   * pair itself supplying one sample, a caller with no history cannot reach
   * two, so that period is skipped.
   *
   * That guard alone was not enough, and the gap was specific: it only ever
   * caught a part period sitting in the **pair**. Once a starter has one full
   * period behind them the part period moves into the history, the sample
   * reaches two, and the median is the mean of a part month and a full one —
   * which the next full month is almost exactly twice. A starter with 2
   * working days in their first month and 21 in their second produces a
   * critical in their third, on a payroll where nothing went wrong. Seven new
   * starters and rehires across two Australian construction years were
   * flagged this way.
   *
   * A period with no base pay at all is not a sample either: it is an unpaid
   * month, and callers leave it out.
   */
  basePayHistory?: readonly number[];
  /**
   * How a flag prints an amount. Injected, because this package has no
   * currency: `apps/web` passes the same `formatMoney` every card uses.
   *
   * Only the exempt-overtime message reads it today (review PR 5.5). PR 7.2
   * is the work of taking every other message through it; until then the
   * rest print a raw number and this is the hook they will use.
   */
  formatMoney?: (amount: number) => string;
  /**
   * **The two periods' own windows**, as `ComparisonOptions` already carries
   * them (review PR 5.9).
   *
   * Only the part-period rule reads them, and only for the **leaver** half:
   * the current period holds a termination date, so the days employed can be
   * counted inside it, and the previous period is the full one to measure
   * against. The joiner half is not reachable from here at all — somebody
   * hired this period has no previous row, so there is no pair — and lives in
   * `employee/flags.ts`, where the whole series is in hand.
   *
   * Omitted, the rule does not run. A window is the measure itself here, not
   * an adjustment to it, so guessing one from a period end would be inventing
   * the denominator.
   *
   * There is no `holidays` option beside them, though `part-period.ts`
   * accepts one: nothing in the product has a public-holiday calendar to
   * supply, and an option no caller can fill reads as configuration that
   * exists. The hole is stated once, where the counting happens.
   */
  currentPeriod?: PeriodWindow;
  previousPeriod?: PeriodWindow;
}

/**
 * Past this share of the movement, variable pay is the explanation rather
 * than a contributor, and the flag becomes a note that says so.
 */
const VARIABLE_PAY_SHARE = 0.8;

/**
 * Above this multiple of the largest earlier figure, a commission stops being
 * ordinary — a salesperson's best month in a year is worth a look even though
 * commission is variable by nature.
 */
const VARIABLE_PAY_SPIKE = 2;

export function detectAnomalies(
  current: EmployeeRecord | null,
  previous: EmployeeRecord | null,
  comparisonOutput: ComparisonOutput,
  opts: AnomalyOptions = {},
): AnomalyFlag[] {
  const flags: AnomalyFlag[] = [];
  const tol = { ...DEFAULT_TOLERANCES, ...opts.tolerances };
  const decimals = opts.decimals ?? DEFAULT_MINOR_UNITS;
  const quantum = smallestUnit(decimals);
  // The company's saved answers, else the built-in vocabulary.
  const categoryOf = opts.categoryOf ?? classifyComponent;

  // Impossible values are checked on the current period alone, so they are
  // caught for a joiner too — a new employee with net above gross is the same
  // defect as a continuing one, and the old guard returned early for both.
  checkImpossibleValues(flags, comparisonOutput, quantum);

  /**
   * **Overtime paid to an employee marked Exempt** (review PR 5.5), on the
   * current period alone and so **before** the pair guard: a joiner's first
   * period is the one most likely to carry the wrong FLSA status, and it has
   * no previous row to pair with.
   *
   * The rule is `us/exempt-overtime.ts`'s, and it gates itself on the
   * register carrying an FLSA column rather than on the company's country.
   */
  if (current) {
    const exempt = detectExemptOvertime(current, {
      categoryOf,
      formatMoney: opts.formatMoney,
    });
    if (exempt) {
      flags.push({
        type: "exempt_overtime",
        // A warning, never a breach: 29 CFR 541.604(a) allows it outright.
        severity: "warning",
        description: exempt.description,
        // The overtime itself, which is the figure a reader would check the
        // FLSA status against. Not a liability — the payment is lawful.
        exposure: { amount: exempt.overtime, basis: "the overtime paid", counted: true },
      });
    }
  }

  if (!current || !previous) {
    return flags;
  }

  checkNetChange(flags, comparisonOutput, tol, quantum, categoryOf, opts.variablePayHistory);

  /**
   * **Review PR 5.7: the rate, the pay, or the duplicate — one of the three.**
   *
   * They are three accounts of the same movement, so raising more than one
   * reports it twice. The order is by precision: a doubling the series
   * explains outranks a rate move, and a rate move outranks base pay, which
   * is the figure that cannot tell a rate from the hours behind it.
   */
  const rate = hourlyRateMovement(
    comparisonOutput.currentComponents,
    comparisonOutput.previousComponents,
    categoryOf,
  );
  const money = opts.formatMoney ?? defaultMoney;

  const duplicate = checkDuplicatePayment(
    flags,
    comparisonOutput,
    current,
    previous,
    rate,
    tol,
    quantum,
    categoryOf,
    money,
    opts.basePayHistory,
    opts.previousPeriod,
  );

  if (!duplicate) {
    if (rate !== null) checkHourlyRateChange(flags, rate, tol, quantum, money);
    else
      checkBaseRateChange(
        flags,
        comparisonOutput,
        current,
        previous,
        tol,
        quantum,
        categoryOf,
        money,
      );
  }
  checkNewComponentWithValue(flags, comparisonOutput, quantum);
  checkEmployerContributionMissing(flags, comparisonOutput, quantum, categoryOf, money);

  /**
   * **The employer match stopped while the deferral continued** (review PR
   * 5.4). `us/retirement-match.ts` owns the rule and the wording, so the
   * Employee File says the same thing about the same employee.
   *
   * Deliberately beside `employer_contribution_missing` rather than folded
   * into it: that rule is about a column that was **never mapped**, and this
   * one about a figure that **went to zero** in a company that was
   * contributing a fortnight ago. One is a mapping problem and the other is a
   * payroll one, and a reader needs to know which.
   */
  const matchStopped = detectMatchStopped(
    comparisonOutput.currentComponents,
    comparisonOutput.previousComponents,
    { categoryOf, formatMoney: opts.formatMoney, quantum },
  );
  if (matchStopped) {
    flags.push({
      type: "employer_match_stopped",
      // A warning: a cap reached, a true-up, or an eligibility rule the
      // register cannot show would each explain it.
      severity: "warning",
      description: matchStopped.description,
      /**
       * **The deferral, not "the match owed".** Clarivo cannot see the match
       * formula, so it cannot say what is owed; the deferral is the figure the
       * register carries and the one a matching employer's contribution is
       * computed from. On the US year PO-0104's five-period gap comes to
       * 591.35, which is the review's figure precisely because that company
       * matches at 100%.
       */
      exposure: {
        amount: Math.abs(matchStopped.deferral),
        basis: "the deferral with no employer contribution beside it",
        counted: true,
      },
    });
  }

  /**
   * **A leaver paid for the whole period** (review PR 5.9).
   *
   * The half of the rule a pair can see: the termination date falls inside
   * the current window, and the previous period is the full one to measure
   * against. `part-period.ts` owns the arithmetic and the wording, so the
   * Employee File's series half says the same thing about the same person.
   *
   * Two guards, both the quiet direction. The windows must be supplied — the
   * count of working days *is* the measure, so there is nothing to infer from
   * a period end. And the previous period must be a whole one itself: a
   * person hired in it and gone in this one has no full period in the pair,
   * and a share of a share is not a figure anybody should act on.
   *
   * It survives the life-event downgrade on purpose. That rewrites the
   * **pay-movement** flags for a leaver, because leaving explains a movement;
   * this flag is *about* the leaving, and "they left mid-period" is the
   * premise of the finding rather than an excuse for it.
   */
  if (opts.currentPeriod && opts.previousPeriod) {
    const previousIsWhole = workingDayShare(opts.previousPeriod, previous) === null;
    if (previousIsWhole) {
      const part = detectPartPeriodPay(
        {
          period: opts.currentPeriod,
          components: current.components,
          hireDate: current.hireDate,
          terminationDate: current.terminationDate,
          fullPeriodComponents: previous.components,
        },
        { categoryOf, formatMoney: opts.formatMoney, quantum },
      );
      // "hired" cannot reach here — a joiner has no previous row — but the
      // reason is checked rather than assumed, because a period holding both
      // dates would read as a hire and the next period is what that wants.
      if (part !== null && part.reason === "left") {
        flags.push({
          type: "part_period_overpaid",
          // A warning. A contractual notice period, a garden-leave
          // arrangement or pay in lieu would each explain it, and none of
          // the three is visible on a register.
          severity: "warning",
          description: part.description,
          // The base pay above the working days employed, which is what the
          // rule measured — not the whole period's base.
          exposure: {
            amount: part.over,
            basis: "base pay above the working days employed",
            counted: true,
          },
        });
      }
    }
  }

  return flags;
}

export function collectAnomalies(results: ComparisonOutput[]): AnomalyResult[] {
  const all: AnomalyResult[] = [];
  for (const r of results) {
    if (r.anomalyFlags) {
      for (const flag of r.anomalyFlags) {
        all.push({
          employeeId: r.employeeExternalId,
          employeeName: r.employeeName,
          ...flag,
        });
      }
    }
  }
  return all;
}

/**
 * Arithmetic that cannot be right, whatever the payroll system intended.
 *
 * Both were undetected. The audit found a fixture where net was 7,000 on a
 * gross of 5,000 and another where net was negative, and the only flags raised
 * said "Net changed by 45.5% but no individual component changed" — true about
 * the data, and a completely wrong diagnosis.
 */
function checkImpossibleValues(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  quantum: number,
): void {
  const { currentNet, currentGross } = comp;

  if (currentNet !== null && currentNet < -quantum) {
    flags.push({
      type: "negative_net",
      severity: "critical",
      description: `Net pay is negative (${currentNet}). An employee cannot be paid less than nothing.`,
      exposure: { amount: Math.abs(currentNet), basis: "the negative net", counted: true },
    });
  }

  if (currentNet !== null && currentGross !== null && currentNet - currentGross > quantum) {
    flags.push({
      type: "net_exceeds_gross",
      severity: "critical",
      description:
        `Net pay (${currentNet}) is above gross (${currentGross}). ` +
        "Deductions cannot be negative in total, so either a column is mapped to the wrong " +
        "side or the register is wrong.",
      exposure: { amount: currentNet - currentGross, basis: "net above gross", counted: true },
    });
  }
}

/**
 * Net moved beyond tolerance, **naming the driver**.
 *
 * The rule this replaces only fired when no component had changed, which is
 * the one case where there is nothing to name. Measured, it meant a real
 * +24.0% net movement with a visible cause stayed silent, and the flag that
 * did fire was the least useful version of itself.
 */
function checkNetChange(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  tol: AnomalyTolerances,
  quantum: number,
  categoryOf: (key: string) => Category,
  variablePayHistory: readonly number[] | undefined,
): void {
  const { netDelta, previousNet } = comp;
  if (netDelta === null || previousNet === null || previousNet === 0) return;
  if (Math.abs(netDelta) < Math.max(quantum, tol.minAbsolute)) return;

  const pct = (Math.abs(netDelta) / Math.abs(previousNet)) * 100;
  if (pct < tol.netChangePct) return;

  const driver = largestDriver(comp);
  const direction = netDelta > 0 ? "rose" : "fell";
  const variable = variablePayMovement(comp, categoryOf);

  /**
   * **Variable pay moving is the payroll working, not an anomaly.**
   *
   * Measured against the movement in **gross**, not net: commission is taxed,
   * so a 1,930.50 commission never shows as 1,930.50 of net and the share
   * would read above 1. Gross is where the payment actually lands.
   */
  const movement = Math.abs(comp.grossDelta ?? netDelta);
  const explained = movement > 0 && Math.abs(variable.delta) / movement >= VARIABLE_PAY_SHARE;

  /** A best-ever month is still worth a look, however variable the item. */
  const largestBefore = Math.max(0, ...(variablePayHistory ?? []).map(Math.abs));
  const spike =
    largestBefore > 0 && Math.abs(variable.current) > largestBefore * VARIABLE_PAY_SPIKE;

  if (explained && !spike && variable.names.length > 0) {
    const names = formatList(variable.names);
    flags.push({
      type: "net_change_beyond_tolerance",
      severity: "info",
      description:
        `Net ${direction} ${pct.toFixed(1)}%, mostly from ${names} ` +
        `(${variable.delta > 0 ? "+" : ""}${variable.delta}). ` +
        "Variable pay moves between periods; this is within the usual pattern.",
      exposure: null,
    });
    return;
  }

  flags.push({
    type: "net_change_beyond_tolerance",
    severity: "warning",
    /**
     * **A movement is not an amount at stake** (review PR 9.3). Net moved, and
     * the component behind it has its own flag with its own figure — valuing
     * this one too would count the same money twice in the approval total.
     */
    exposure: null,
    description: driver
      ? `Net ${direction} ${pct.toFixed(1)}%, mostly from "${driver.component}" (${driver.absoluteDiff! > 0 ? "+" : ""}${driver.absoluteDiff}).`
      : `Net ${direction} ${pct.toFixed(1)}% with no component movement to explain it. ` +
        "Gross or net disagrees with the mapped columns.",
  });
}

/** The `bonus_commission` side of a pair: what moved, and by how much. */
function variablePayMovement(
  comp: ComparisonOutput,
  categoryOf: (key: string) => Category,
): { delta: number; current: number; names: string[] } {
  let delta = 0;
  const names: string[] = [];

  for (const d of comp.componentDeltas) {
    if (categoryOf(d.component) !== "bonus_commission") continue;
    if (d.absoluteDiff === null || d.absoluteDiff === 0) continue;
    delta += d.absoluteDiff;
    names.push(d.component);
  }

  let current = 0;
  for (const [key, value] of Object.entries(comp.currentComponents)) {
    if (value === null) continue;
    if (categoryOf(key) === "bonus_commission") current += value;
  }

  return { delta, current, names };
}

/** "Bonus", "Bonus and Commission", "Bonus, Commission and Tips". */
function formatList(names: readonly string[]): string {
  const quoted = names.map((n) => `"${n}"`);
  if (quoted.length <= 1) return quoted[0] ?? "";
  return `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

/** The detector's own two-decimal grouping, where no formatter is injected. */
function defaultMoney(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * An FTE as a payroll register writes it: "1.0", "0.5", "0.75".
 *
 * One decimal at least, because "FTE unchanged at 1" reads like a count of
 * people; never rounded to one, because 0.75 is a real FTE and 0.8 is not it.
 */
function formatFte(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

/** "80", "76.5" — never "80.00", because hours are not money. */
function formatHours(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * **A move in the hourly rate, on hours that explain nothing** (review PR 5.7).
 *
 * The rate comes from the earnings column that pairs with the hours column,
 * never from total base — see `hourly-rate.ts` for why, and for the 780 US
 * employee-pairs the other measure reports.
 *
 * `tol.minAbsolute` is deliberately **not** applied: it is a floor in the
 * company's currency for a period's pay, and a rate is not a period's pay.
 * A 100-unit floor would silence every rate move there is.
 */
function checkHourlyRateChange(
  flags: AnomalyFlag[],
  rate: HourlyRateMovement,
  tol: AnomalyTolerances,
  quantum: number,
  money: (amount: number) => string,
): void {
  if (Math.abs(rate.currentRate - rate.previousRate) < quantum) return;
  if (Math.abs(rate.changePct) < tol.baseChangePct) return;

  const hours = rate.similarHours
    ? `on similar hours (${formatHours(rate.currentHours)} against ` +
      `${formatHours(rate.previousHours)})`
    : `with hours moving from ${formatHours(rate.previousHours)} to ` +
      `${formatHours(rate.currentHours)}`;

  flags.push({
    type: "base_rate_change",
    severity: "warning",
    description:
      `Hourly rate ${rate.changePct > 0 ? "rose" : "fell"} ` +
      `${Math.abs(rate.changePct).toFixed(1)}%, from ${money(rate.previousRate)} to ` +
      `${money(rate.currentRate)}, ${hours}.`,
    /**
     * **The rate move at this period's hours**, which is what the move cost or
     * saved in this register — not the move in base pay, because base also
     * carries the hours change this rule has just separated out.
     */
    exposure: {
      amount: Math.abs((rate.currentRate - rate.previousRate) * rate.currentHours),
      basis: "the rate move at this period's hours",
      // A rate move is a measurement, not a claim: see `FlagExposure.counted`.
      counted: false,
    },
  });
}

/**
 * A change to what someone is paid per period, which is the control a payroll
 * manager actually runs. There was no rule for it: a 40% base rise with
 * nothing else changed produced no flag of any kind.
 *
 * **Review PR 5.7: it says what it can.** Without an hours column this
 * cannot tell a rate change from an hours change, so rather than implying a
 * rate it names the two facts that would explain the movement without one —
 * the FTE either side, and whether any leave is on the register. "Base pay
 * rose 38.7%, from 7656.999999999999 to 10621" described a keying mistake
 * exactly like noise.
 */
function checkBaseRateChange(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  current: EmployeeRecord,
  previous: EmployeeRecord,
  tol: AnomalyTolerances,
  quantum: number,
  categoryOf: (key: string) => Category,
  money: (amount: number) => string,
): void {
  const previousBase = sumBase(comp.previousComponents, categoryOf);
  const currentBase = sumBase(comp.currentComponents, categoryOf);
  if (previousBase === 0) return;

  const delta = currentBase - previousBase;
  if (Math.abs(delta) < Math.max(quantum, tol.minAbsolute)) return;

  const pct = (Math.abs(delta) / Math.abs(previousBase)) * 100;
  if (pct < tol.baseChangePct) return;

  const context = [fteClause(current.fte, previous.fte), leaveClause(comp, categoryOf)].filter(
    (part): part is string => part !== null,
  );

  flags.push({
    type: "base_rate_change",
    severity: "warning",
    description:
      `Base pay ${delta > 0 ? "rose" : "fell"} ${pct.toFixed(1)}%, ` +
      `from ${money(previousBase)} to ${money(currentBase)}` +
      `${context.length > 0 ? `, with ${context.join(" and ")}` : ""}.`,
    /**
     * **The change in base pay**, the review's own basis for this flag. On the
     * Australian year it is what the two keying mistakes cost: QH-1020's rate
     * keyed 64.50 for 46.50 is 2,964.00 in November and 3,748.08 in December,
     * the 6,712.08 of the answer key.
     */
    // Not `counted`: an unexplained base movement is worth showing and wrong
    // to add up. See `FlagExposure.counted`.
    exposure: { amount: Math.abs(delta), basis: "the change in base pay", counted: false },
  });
}

/**
 * "FTE unchanged at 1.0", "FTE moving from 1.0 to 0.5", or nothing.
 *
 * Without the leading "with": the caller joins the clauses it has and
 * supplies one, so a message with only the leave clause does not read "with
 * with" and one with both does not read "with ... and with ...".
 */
function fteClause(
  current: number | null | undefined,
  previous: number | null | undefined,
): string | null {
  if (current === null || current === undefined) return null;
  if (previous === null || previous === undefined) return null;
  // The same fixed epsilon `employee/changelog.ts` uses, and for the same
  // reason: on JPY, KRW, VND and XAF the currency's smallest unit is 1, so a
  // 1.0 to 0.5 change would never clear it.
  if (Math.abs(current - previous) <= 0.001) {
    return `FTE unchanged at ${formatFte(current)}`;
  }
  return `FTE moving from ${formatFte(previous)} to ${formatFte(current)}`;
}

/**
 * Whether leave is on either register, which moves base pay on its own.
 *
 * The quantity side reads the `absence_days` **category**, so a company's own
 * answer decides it. The money side reads the classifier's `paid-leave`
 * **rule**, which a saved answer cannot yet override — `component_categories`
 * stores a category and no rule until review PR 5.4 adds the column. A
 * phrase, not a gate: it names what a reader should look at and suppresses
 * nothing.
 */
function leaveClause(comp: ComparisonOutput, categoryOf: (key: string) => Category): string | null {
  const named: string[] = [];
  for (const components of [comp.currentComponents, comp.previousComponents]) {
    for (const [key, value] of Object.entries(components)) {
      if (value === null || value === 0) continue;
      const leave =
        categoryOf(key) === "absence_days" ||
        classifyComponentWithReason(key).rule === "paid-leave";
      if (leave && !named.includes(key)) named.push(key);
    }
  }
  if (named.length === 0) return "no leave in either period";
  return `${formatList(named)} on the register, which moves base pay on its own`;
}

/**
 * **A month's salary paid twice** (review PR 5.7).
 *
 * AU mistake 5: QH-1004's February base is 26,346.66 against January's
 * 13,173.33, and the only flag was "Base pay rose 100.0%, from 13173.33 to
 * 26346.66" — a warning among hundreds, worded like every other movement.
 *
 * **An exact multiple of the median, not of the previous period.** The
 * previous period can itself be a part period or a double, and a median over
 * the series is what makes "exactly twice" mean twice the normal month. Two
 * samples at least, which is also what skips an employee's first full period
 * — see `AnomalyOptions.basePayHistory`.
 *
 * **Silent while something explains it.** A doubled FTE doubles the pay, and
 * a doubled rate is a rate change: either way the figure is explained and
 * this is the wrong account of it. Returns whether it fired, so the caller
 * raises one flag for the movement rather than three.
 */
function checkDuplicatePayment(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  current: EmployeeRecord,
  previous: EmployeeRecord,
  rate: HourlyRateMovement | null,
  tol: AnomalyTolerances,
  quantum: number,
  categoryOf: (key: string) => Category,
  money: (amount: number) => string,
  history: readonly number[] | undefined,
  previousWindow: PeriodWindow | undefined,
): boolean {
  const previousBase = sumBase(comp.previousComponents, categoryOf);
  const currentBase = sumBase(comp.currentComponents, categoryOf);
  if (previousBase <= 0 || currentBase <= 0) return false;

  /**
   * **A part period is not a sample.** The previous side joins the median's
   * sample here rather than in the caller, so the exclusion the callers apply
   * to `basePayHistory` has to be applied to it too — otherwise a starter
   * whose first period is the previous one contributes a fraction of a
   * month's pay to a median of months.
   *
   * With no window there is nothing to test, and the previous side joins as
   * before: the rule is then exactly as quiet as it was, never noisier.
   */
  const previousIsPart =
    previousWindow !== undefined &&
    isPartPeriod(previousWindow, {
      hireDate: previous.hireDate,
      terminationDate: previous.terminationDate,
    });

  const sample = [
    ...(previousIsPart ? [] : [previousBase]),
    ...(history ?? []).filter((base) => base > 0),
  ];
  if (sample.length < 2) return false;

  // An FTE change explains a multiple outright.
  if (fteMoved(current.fte, previous.fte)) return false;
  // So does a rate change, and that is the other rule's finding.
  if (rate !== null && Math.abs(rate.changePct) >= tol.baseChangePct) return false;

  const middle = median(sample);
  if (middle <= 0) return false;

  for (const multiple of [2, 3]) {
    // The tolerance grows with the multiple, because so does the rounding:
    // two halves of a cent are a cent.
    if (Math.abs(currentBase - middle * multiple) > quantum * multiple) continue;

    flags.push({
      type: "possible_duplicate_payment",
      // Critical: it is money out of the account, and the register cannot
      // tell anybody whether it was meant.
      severity: "critical",
      description:
        `Possible duplicate payment: base pay of ${money(currentBase)} is exactly ` +
        `${multiple}x the median of ${money(middle)} across this employee's ` +
        `${sample.length} earlier periods, with no FTE or rate change.`,
      /**
       * **The pay above a normal month**, not the whole month: one of the two
       * payments was due. QH-1004's February base is 26,346.66 against a
       * median of 13,173.33, so the figure is 13,173.33 — the answer key's.
       */
      exposure: {
        amount: currentBase - middle,
        basis: `base pay above the median of this employee's ${sample.length} earlier periods`,
        counted: true,
      },
    });
    return true;
  }

  return false;
}

function fteMoved(
  current: number | null | undefined,
  previous: number | null | undefined,
): boolean {
  if (current === null || current === undefined) return false;
  if (previous === null || previous === undefined) return false;
  return Math.abs(current - previous) > 0.001;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * A component appearing for the first time *with a value*.
 *
 * The old rule flagged a new key whatever it held, and separately flagged
 * every zero-valued component, so a register that simply listed a column it
 * had not used before produced two flags and a register where nobody worked
 * overtime produced one per employee. A new key holding nothing is not an
 * event.
 */
function checkNewComponentWithValue(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  quantum: number,
): void {
  const previousKeys = new Set(Object.keys(comp.previousComponents));
  const currentKeys = new Set(Object.keys(comp.currentComponents));

  for (const [key, value] of Object.entries(comp.currentComponents)) {
    if (previousKeys.has(key)) continue;
    if (value === null || Math.abs(value) < quantum) continue;
    flags.push({
      type: "new_component_with_value",
      severity: "info",
      // A first appearance is usually a pay item starting, not money at
      // risk; and its effect on pay is already inside the movement flags.
      exposure: null,
      description: `"${key}" appears for the first time, at ${value}.`,
    });
  }

  // Kept, and symmetric. The plan's rule list does not mention removal, but a
  // paid component disappearing is the same class of event as one appearing —
  // an allowance that stopped is worth a line. The noise this step removed
  // came from the zero-value rule, not from add and remove, so dropping this
  // would have been a silent loss of signal rather than a reduction in it.
  for (const [key, value] of Object.entries(comp.previousComponents)) {
    if (currentKeys.has(key)) continue;
    if (value === null || Math.abs(value) < quantum) continue;
    flags.push({
      type: "component_removed_with_value",
      severity: "info",
      exposure: null,
      description: `"${key}" is no longer present; it was ${value}.`,
    });
  }
}

/**
 * An employee contribution with no employer counterpart.
 *
 * Statutory schemes are almost always paid by both sides, so an employee
 * deduction with nothing beside it usually means the employer column was not
 * mapped — which understates employer cost and the on-cost rate without
 * touching gross or net, so nothing else notices.
 */
function checkEmployerContributionMissing(
  flags: AnomalyFlag[],
  comp: ComparisonOutput,
  quantum: number,
  categoryOf: (key: string) => Category,
  money: (amount: number) => string,
): void {
  let employeeContribution = 0;
  let employerSeen = false;

  for (const [key, value] of Object.entries(comp.currentComponents)) {
    const category = categoryOf(key);
    if (category === "social_security_employee" && value !== null) {
      employeeContribution += Math.abs(value);
    }
    if (category === "social_security_employer") employerSeen = true;
  }

  if (employeeContribution > quantum && !employerSeen) {
    flags.push({
      type: "employer_contribution_missing",
      severity: "warning",
      /**
       * **A mapping gap is not an amount at stake** (review PR 9.3). The
       * employer column is unmapped, not unpaid, and nobody owes the
       * *employee's* contribution — putting that figure in an approval total
       * would invent a liability out of a column nobody mapped.
       */
      exposure: null,
      description:
        // Review PR 5.4: `${employeeContribution}` printed a raw float, so a
        // routine 1104.4800000000002 reached the flag. Review PR 7.2's rule.
        `Social security is deducted from the employee (${money(employeeContribution)}) with no ` +
        "employer contribution beside it. The employer column may not be mapped.",
    });
  }
}

/** The component that moved most, for naming the cause of a net movement. */
function largestDriver(comp: ComparisonOutput) {
  let best: ComparisonOutput["componentDeltas"][number] | null = null;
  for (const d of comp.componentDeltas) {
    if (d.absoluteDiff === null) continue;
    if (!best || Math.abs(d.absoluteDiff) > Math.abs(best.absoluteDiff!)) best = d;
  }
  return best && best.absoluteDiff !== null && best.absoluteDiff !== 0 ? best : null;
}

/**
 * Total of every component the vocabulary reads as base salary.
 *
 * One definition, in `part-period.ts` (review PR 5.9): a rule that compares
 * base pay across two periods and a rule that compares it against a share of
 * one period have to mean the same thing by "base pay".
 */
const sumBase = basePayOf;
