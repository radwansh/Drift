import { sql } from "drizzle-orm";
import {
  buildEmployeeFile,
  roundToMinorUnits,
  minorUnits,
  isUsCompany,
  runUsStatutoryCheck,
  usStatutoryKeysOf,
  type EmployeeFlag,
  type EmployeeSnapshotRow,
  type UsYearToDate,
} from "@saas/payroll-core";
import { formatMoney } from "@/components/annual/annual-utils";
import { parseRows } from "./parse-rows";
import { readUsYearToDate } from "./us-statutory";
import {
  statutoryYearBasisOfSettings,
  statutoryYearDateOf,
  type StatutoryYearBasis,
} from "./statutory-year";
import { readSuperCompliance, countPeriodsWithoutCheck } from "./payday-super";
import { companyJurisdiction } from "./company-jurisdiction";
import { SnapshotRowSchema, toSnapshotRows } from "./employee-file/snapshots";
import { periodIdBinds, type EmployeeFileScope } from "./employee-file/scope";
import type { MemberContext } from "./trpc";

/**
 * **"Exceptions this year"** (review PR 9.3 item 4).
 *
 * The review's finding was that none of the planted mistakes is costed
 * anywhere: AU 31,197.87 and US "at least 12,746.54" of real money sat in the
 * fixtures with no screen putting a figure on any of it. Items 1 and 2 put
 * `exposure: { amount, basis }` on a flag and stored the Payday Super results;
 * this is the year-level reader that adds them up.
 *
 * ## Why it reuses the Employee File engine rather than writing its own rules
 *
 * The per-employee half calls `buildEmployeeFile` once per employee and reads
 * `file.flags`. That is deliberate and it is the whole point: a year table
 * naming its own exceptions off its own SQL would be a **second** opinion about
 * the same register, and the first time the two disagreed — a flag on the
 * annual table that the employee's own file does not show, or the reverse — a
 * payroll manager would have no way to tell which was wrong. The engine is
 * pure, so one call per employee is arithmetic, not I/O.
 *
 * It also inherits, for free and by construction, every narrowing the Employee
 * File already makes and that a fresh implementation would have to re-derive:
 * nothing is compared across employment spells, so a recycled id is two people
 * here as well; duplicate rows are summed and the slot flagged rather than one
 * row being picked arbitrarily; and the current spell alone drives the flags.
 *
 * ## Why it is not folded into `getSummary`
 *
 * `getSummary` is asserted at exactly two batched round trips
 * (`annual-router.test.ts`), and this costs its own queries — the scope batch,
 * one snapshot read, the super pair, and at most one `readUsYearToDate` per tax
 * year in range. Folding it in would fail that test rather than quietly cost
 * four requests on every dashboard view. It is its own procedure for the same
 * reason `getSuperCompliance` is: a different question, with a different
 * cadence. It changes when a period lands, not when somebody moves the year
 * selector.
 *
 * ## Three sources, kept apart and labelled
 *
 * `source` on a group says where a figure came from, because the three carry
 * different weight and a reader is entitled to know which is which:
 *
 *   - `file` — the Employee File's own flags, computed from the register.
 *   - `super` — the **stored** Payday Super check (5.8). Certain and uncertain
 *     are separate figures; the uncertain half rests on whether leave loading
 *     counts towards qualifying earnings, which the ATO's draft guidance has
 *     not finalised, and it is **not** in `totals.total`.
 *   - `statutory` — the US checks, summed across the year's periods.
 *
 * ## Every total is a floor, and says so
 *
 * `unquantified` counts flags with no defensible amount — see `FlagExposure`.
 * A gross figure printed without it reads as "that is all of it", which is the
 * one thing this panel must never say. `uncheckedSuperPeriods` is the same
 * shape of honesty: a period uploaded before migration 0015 has no stored
 * check, and a zero shortfall for it would be a clean bill of health nobody
 * earned.
 *
 * ## A known limit, stated rather than discovered
 *
 * One query returns the year's whole register and one file is built per
 * employee, so the work grows with employees times periods: a 50-person year
 * is 1,300 rows and 50 engine calls, a 2,000-person bi-weekly year is 52,000
 * rows and 2,000. That is fine at the first size and will not be at the
 * second. The fix when it bites is a narrower first pass — the three
 * SQL-expressible flags the Employee File list already computes, used to pick
 * which employees get a full file — and **not** a second set of rules written
 * in SQL, which is the thing this module exists to avoid. Nothing is paginated
 * or truncated today, because a partial answer about exceptions is worse than
 * a slow one.
 */

/** One employee behind a group's figure. */
export interface AnnualExceptionEmployee {
  externalId: string;
  /** The **latest** name the id carried, per `array_agg`, never `MAX()`. */
  name: string | null;
  department: string | null;
  /** Summed over this employee's flags in this group. */
  amount: number;
  /** How many flags of this type the employee has in the year. */
  flags: number;
  /** The slot the largest of them is on, for "March 2027". */
  slotLabel: string | null;
  /** The worst one's own sentence, already formatted in the company's currency. */
  description: string;
}

export interface AnnualExceptionGroup {
  /** The flag code, or the super / statutory finding code. */
  type: string;
  source: "file" | "super" | "statutory";
  severity: "warning" | "critical";
  /** Distinct employees with a flag of this type in the year. */
  employees: number;
  /** Flags of this type in the year. An employee can be flagged on many slots. */
  flags: number;
  /** Summed exposure over the flags of this type that carry one. */
  amount: number;
  /** Flags of this type with no defensible amount. Never counted as zero. */
  unquantified: number;
  /**
   * Whether this group's amount is inside `totals.total`.
   *
   * False for the uncertain super alone. The row is still in the table with its
   * figure, marked excluded, rather than being dropped: a reader is owed the
   * amount *and* owed the fact that the headline does not include it. Hiding
   * the row would understate the year; folding it in would state as settled a
   * question the ATO's draft guidance has not settled.
   */
  inTotal: boolean;
  /**
   * The basis sentence, when every quantified flag of this type gives the same
   * one — which they do, because the basis is a property of the rule and not of
   * the employee. Null when they differ, rather than picking one arbitrarily.
   */
  basis: string | null;
  /** Most money first. */
  worst: AnnualExceptionEmployee[];
}

export interface AnnualExceptions {
  groups: AnnualExceptionGroup[];
  totals: {
    /**
     * Every **certain** quantified exposure in the year: the file's flags, the
     * super the check calls outright, and the US statutory excess. The
     * uncertain super is deliberately outside it — see `uncertain`.
     */
    total: number;
    flags: number;
    super: number;
    statutory: number;
    /**
     * Flags whose amount is in `total`, and flags whose amount is not —
     * either none is defensible or it measures a movement rather than a claim.
     * A count, never a zero: the panel has to be able to say "and 12 more
     * findings this does not price".
     */
    counted: number;
    uncounted: number;
    /** Distinct employees with at least one exception in the year. */
    employeesFlagged: number;
    /** Employees whose file was built, which is the denominator. */
    employeesRead: number;
  };
  /**
   * Named, printed beside the total and **not inside it**: the amount that
   * rests on whether leave loading counts towards super.
   */
  uncertain: { super: number };
  /**
   * Periods in range with no stored Payday Super check. Non-zero means the
   * super figure above is a floor for a reason that re-uploading the period
   * fixes.
   */
  uncheckedSuperPeriods: number;
  /** Tax years the US checks ran over, and the days of them not uploaded. */
  statutoryNote: string | null;
  /** True when any source reported a gap, so every figure is an "at least". */
  incomplete: boolean;
}

/** The money half of `exposure`, or null where there is none. */
function exposureOf(flag: EmployeeFlag): number | null {
  const amount = flag.exposure?.amount;
  if (amount === undefined || !Number.isFinite(amount)) return null;
  return Math.abs(amount);
}

/**
 * **Whether a flag type's amounts belong in the year's total.**
 *
 * `FlagExposure.counted` is a property of the **rule**, not of the employee,
 * so every flag of one type agrees and a group is wholly in the total or wholly
 * out of it. That is what lets an excluded group keep its figure: the table
 * prints its sum under "Shown, not counted" rather than a dash, which says far
 * more than hiding it would.
 *
 * A flag with no exposure at all counts as in: there is nothing to add, and
 * `id_reused_by_another_person` is a critical finding that belongs in the main
 * table rather than in a list of things the total declines to price.
 *
 * Why `base_rate_change` is out, concretely. A base movement is the size of a
 * **step**. QH-1020's hourly rate was keyed as 64.50 instead of 46.50 for
 * November and December and then corrected, so the year holds a step up of
 * 2,964.00, a December at the wrong rate with no step at all, and a step down
 * of 2,657.72 — while the overpayment is 6,712.08, which is none of them, and
 * is not derivable from any of them because Clarivo cannot know 46.50 was the
 * right rate. QH-1004's doubled February is the other failure: that money is
 * already priced once as `possible_duplicate_payment`, and March's step down
 * of 13,173.33 is the same money a second time.
 */
function countedOf(flag: EmployeeFlag): boolean {
  return flag.exposure === null ? true : flag.exposure.counted;
}

interface Accumulator {
  type: string;
  source: AnnualExceptionGroup["source"];
  severity: "warning" | "critical";
  inTotal: boolean;
  amount: number;
  flags: number;
  unquantified: number;
  bases: Set<string>;
  byEmployee: Map<
    string,
    {
      amount: number;
      flags: number;
      best: { amount: number; slotLabel: string | null; description: string } | null;
    }
  >;
}

class Groups {
  private readonly groups = new Map<string, Accumulator>();
  private readonly employees = new Set<string>();

  add(
    key: {
      type: string;
      source: AnnualExceptionGroup["source"];
      severity: "warning" | "critical";
      inTotal: boolean;
    },
    externalId: string,
    entry: {
      amount: number | null;
      basis: string | null;
      slotLabel: string | null;
      description: string;
    },
  ) {
    const id = `${key.source}:${key.type}`;
    let group = this.groups.get(id);
    if (!group) {
      group = {
        type: key.type,
        source: key.source,
        severity: key.severity,
        inTotal: key.inTotal,
        amount: 0,
        flags: 0,
        unquantified: 0,
        bases: new Set<string>(),
        byEmployee: new Map(),
      };
      this.groups.set(id, group);
    }
    // A critical flag anywhere in the group makes the group critical: the table
    // is sorted by money and a reader scanning severities must not see a row
    // marked "warning" that contains a critical finding.
    if (key.severity === "critical") group.severity = "critical";

    group.flags += 1;
    this.employees.add(externalId);

    let per = group.byEmployee.get(externalId);
    if (!per) {
      per = { amount: 0, flags: 0, best: null };
      group.byEmployee.set(externalId, per);
    }
    per.flags += 1;

    if (entry.amount === null) {
      group.unquantified += 1;
      // Still worth naming, so a group that is entirely unquantified lists
      // somebody rather than rendering an empty expansion.
      if (!per.best)
        per.best = { amount: 0, slotLabel: entry.slotLabel, description: entry.description };
      return;
    }

    group.amount += entry.amount;
    per.amount += entry.amount;
    if (entry.basis) group.bases.add(entry.basis);
    if (!per.best || entry.amount > per.best.amount)
      per.best = {
        amount: entry.amount,
        slotLabel: entry.slotLabel,
        description: entry.description,
      };
  }

  get employeesFlagged() {
    return this.employees.size;
  }

  finish(
    names: ReadonlyMap<string, { name: string | null; department: string | null }>,
    round: (v: number) => number,
    worstLimit: number,
  ): { groups: AnnualExceptionGroup[]; counted: number; uncounted: number } {
    let counted = 0;
    let uncounted = 0;
    const groups = [...this.groups.values()].map((group) => {
      // A group outside the total contributes none of its flags to `counted`,
      // however many carry an amount: not a cent of it is in the headline, and
      // "12 costed" beside a total that excludes all twelve is the one thing
      // these counters exist to prevent.
      const priced = group.inTotal ? group.flags - group.unquantified : 0;
      counted += priced;
      uncounted += group.flags - priced;
      const worst = [...group.byEmployee.entries()]
        .map(([externalId, per]) => ({
          externalId,
          name: names.get(externalId)?.name ?? null,
          department: names.get(externalId)?.department ?? null,
          amount: round(per.amount),
          flags: per.flags,
          slotLabel: per.best?.slotLabel ?? null,
          description: per.best?.description ?? "",
        }))
        .sort((a, b) => b.amount - a.amount || a.externalId.localeCompare(b.externalId))
        .slice(0, worstLimit);
      return {
        type: group.type,
        source: group.source,
        severity: group.severity,
        inTotal: group.inTotal,
        employees: group.byEmployee.size,
        flags: group.flags,
        // Rounded once, at the group, not per employee: `worst` is a sample and
        // its rounded figures need not add to the group's own.
        amount: round(group.amount),
        unquantified: group.unquantified,
        basis: group.bases.size === 1 ? [...group.bases][0]! : null,
        worst,
      };
    });
    // Money first, then the biggest population, then the code, so the order is
    // stable between two identical requests.
    groups.sort((a, b) => b.amount - a.amount || b.flags - a.flags || a.type.localeCompare(b.type));
    return { groups, counted, uncounted };
  }
}

export interface ReadAnnualExceptionsOptions {
  /** How many employees to name per group. The table expands; it does not page. */
  worstPerGroup?: number;
}

/**
 * Reads the year's exceptions for one company, in the Employee File's own
 * scope.
 *
 * The scope is resolved by the caller and passed in, because the procedure
 * needs it for the response's own year label and cadence anyway, and resolving
 * it twice would cost a second batch.
 */
export async function readAnnualExceptions(
  ctx: MemberContext,
  scope: EmployeeFileScope,
  opts: ReadAnnualExceptionsOptions = {},
): Promise<AnnualExceptions> {
  const worstLimit = opts.worstPerGroup ?? 5;
  const decimals = minorUnits(scope.currency);
  const round = (v: number) => roundToMinorUnits(v, decimals);
  const money = (amount: number) => formatMoney(amount, scope.currency);

  const empty: AnnualExceptions = {
    groups: [],
    totals: {
      total: 0,
      flags: 0,
      super: 0,
      statutory: 0,
      counted: 0,
      uncounted: 0,
      employeesFlagged: 0,
      employeesRead: 0,
    },
    uncertain: { super: 0 },
    uncheckedSuperPeriods: 0,
    statutoryNote: null,
    incomplete: false,
  };

  // `IN ()` is a Postgres syntax error, and a year with no period has nothing
  // to read — the same early return both Employee File procedures have.
  if (scope.periodIdsInRange.length === 0) return empty;

  // Min and max rather than first and last: `scope.periods` is the surviving
  // set after de-duplication and nothing promises it is in date order.
  const from = scope.periods.reduce<string | null>(
    (earliest, period) =>
      earliest === null || period.periodStart < earliest ? period.periodStart : earliest,
    null,
  );
  const to = scope.periods.reduce<string | null>(
    (latest, period) => (latest === null || period.periodEnd > latest ? period.periodEnd : latest),
    null,
  );

  const ids = periodIdBinds(scope.periodIdsInRange);

  /**
   * One statement for the whole year, every employee, every row — **not**
   * de-duplicated.
   *
   * Duplicates arrive and are summed, because `payroll_periods.total_gross`
   * sums every row too and the Employee File is authoritative for the register
   * tie-out (CLAUDE.md, "Duplicate employee rows: three answers"). There is no
   * `DISTINCT ON` here for the same reason there is none in the engine: every
   * row of a period shares `created_at`, so a `created_at DESC` tie-break picks
   * an arbitrary row and possibly a different one between two runs.
   *
   * The period list was already narrowed to `company_id = ctx.companyId` by
   * `resolveEmployeeFileScope`, so **the id list is the tenant boundary** —
   * `employee_snapshots` carries no `companyId` of its own.
   */
  const [rowsRes, jurisdiction, superReport, uncheckedSuperPeriods] = await Promise.all([
    ctx.db.execute(sql`
      SELECT r.id,
             r.payroll_period_id      AS "payrollPeriodId",
             r.employee_external_id   AS "employeeExternalId",
             r.employee_name          AS "employeeName",
             r.department,
             r.gross_salary           AS "grossSalary",
             r.net_salary             AS "netSalary",
             r.currency_code          AS "currencyCode",
             r.components,
             r.hire_date              AS "hireDate",
             r.termination_date       AS "terminationDate",
             r.fte,
             r.dimensions
      FROM employee_snapshots r
      WHERE r.payroll_period_id IN (${ids})
      -- Deterministic arrival order, exactly as employeeFile.get needs it:
      -- employee/slots.ts takes a slot's name, department, dimensions, FTE and
      -- hire date by the order the rows arrive in. Unordered is not stable,
      -- even for the same plan.
      ORDER BY r.employee_external_id, r.payroll_period_id, r.id
    `),
    companyJurisdiction(ctx.db, ctx.companyId),
    from && to
      ? readSuperCompliance(ctx.db, {
          companyId: ctx.companyId,
          from,
          to,
          currencyCode: scope.currency,
        })
      : null,
    from && to
      ? countPeriodsWithoutCheck(ctx.db, {
          companyId: ctx.companyId,
          from,
          to,
          currencyCode: scope.currency,
        })
      : 0,
  ]);

  const rows = toSnapshotRows(parseRows(SnapshotRowSchema, rowsRes.rows, "employee snapshot"));

  /** Per employee, in arrival order, so each file sees its rows as `get` does. */
  const byEmployee = new Map<string, EmployeeSnapshotRow[]>();
  for (const row of rows) {
    const list = byEmployee.get(row.employeeExternalId);
    if (list) list.push(row);
    else byEmployee.set(row.employeeExternalId, [row]);
  }

  const groups = new Groups();
  const names = new Map<string, { name: string | null; department: string | null }>();

  for (const [externalId, employeeRows] of byEmployee) {
    const file = buildEmployeeFile({
      externalId,
      expected: scope.expected,
      periods: scope.periods,
      cadence: scope.periodType,
      currency: scope.currency,
      rows: employeeRows,
      savedCategories: scope.savedCategories,
      tolerances: scope.tolerances,
      supersededUploads: scope.supersededCount,
      slotsPerYear: scope.slotsPerYear,
      // The same formatter every card uses, so a sentence here reads
      // "USD 2,358.98" and not "2358.98" (review PR 5.2).
      formatMoney: money,
    });

    names.set(externalId, {
      // `latestName` is the engine's own latest-in-range answer, which is
      // `array_agg(... ORDER BY period_end DESC)[1]` and never `MAX()`: the
      // alphabetical maximum returns whichever holder of a recycled id sorts
      // last, which is how QH-1018 read "Darren Pike" months after he left.
      name: file.latestName,
      department: file.latestDepartment,
    });

    for (const flag of file.flags) {
      // `info` is a note, not an exception. The life-event rewrite turns a
      // pay-movement warning into an `info` note precisely because the
      // movement is explained, and a year table that charged for those would
      // bill every new starter's first full period.
      if (flag.severity === "info") continue;
      groups.add(
        {
          type: flag.type,
          source: "file",
          severity: flag.severity,
          inTotal: countedOf(flag),
        },
        externalId,
        {
          amount: exposureOf(flag),
          basis: flag.exposure?.basis ?? null,
          slotLabel: flag.slotLabel,
          description: flag.description,
        },
      );
    }
  }

  /* ------------------------------ Payday Super ----------------------------- */

  /**
   * The **stored** check from 5.8, not a re-run: the review's item 2 is "use
   * the stored Payday Super results", because the check needs the pay date and
   * the qualifying-earnings decision the upload made, and re-deciding them here
   * would be a second opinion about a figure the admin has already seen.
   *
   * Certain and uncertain are two groups, and the uncertain one is marked
   * `inTotal: false` rather than being left out of the table. A reader is owed
   * the figure and owed the fact that it is not in the headline — 728.15 of the
   * Australian year's 11,312.46 rests on whether leave loading counts towards
   * qualifying earnings, which the ATO's draft guidance has not finalised.
   */
  const superCertain = round(superReport?.totals.shortfall ?? 0);
  const superUncertain = round(superReport?.totals.uncertainShortfall ?? 0);

  for (const finding of superReport?.findings ?? []) {
    const slotLabel =
      superReport?.periods.find((p) => p.payrollPeriodId === finding.payrollPeriodId)?.periodEnd ??
      null;
    // **The outcome is what splits them, not the amount.** A stored finding
    // carries one `shortfall`, and `readSuperCompliance`'s own totals put a
    // `below` employee's in `shortfall` and an `uncertain` employee's in
    // `uncertainShortfall`. Adding every finding's `shortfall` to the certain
    // group gave the Australian year 11,312.46 there *and* 728.15 again in the
    // uncertain group — the same money twice, once in the total and once beside
    // it.
    if (finding.outcome === "below" && finding.shortfall > 0)
      groups.add(
        {
          type: "super_guarantee_shortfall",
          source: "super",
          severity: "critical",
          inTotal: true,
        },
        finding.employeeExternalId,
        {
          amount: finding.shortfall,
          basis: "the shortfall against the Super Guarantee charge percentage",
          slotLabel,
          description: finding.message,
        },
      );
    // An employee can be `below` in one period and `uncertain` in another, so
    // these are not exclusive and the shortfall is not double-counted: the
    // stored row carries the two amounts apart.
    if (finding.outcome === "uncertain" && finding.shortfall > 0)
      groups.add(
        {
          type: "super_guarantee_uncertain",
          source: "super",
          severity: "warning",
          inTotal: false,
        },
        finding.employeeExternalId,
        {
          amount: finding.shortfall,
          basis: "an amount that rests on whether leave loading counts towards super",
          slotLabel,
          description: finding.message,
        },
      );
  }

  /* --------------------------- US statutory limits -------------------------- */

  /**
   * Run per period, in date order, and the per-period `over` summed.
   *
   * **Why per period rather than once on the year's last register.** Reading
   * `overYearToDate` off the final period would be one query and no
   * accumulation — and it would miss every employee with no row in that
   * period. `runUsStatutoryCheck` iterates the rows it is given, so a leaver
   * who crossed the wage base in June and left in August would have no finding
   * at all. `over` exists for exactly this: it is "the part of `overYearToDate`
   * that is not already in the periods before it", so summing it across the
   * year's periods gives the real excess rather than counting the first
   * crossing period's over-withholding six times.
   *
   * **Why the tax year, not the selected year.** Every US limit is a calendar
   * year's, and `runUsStatutoryCheck` takes the year from the period's own end
   * date. A fiscal year straddling two calendar years therefore carries two tax
   * years, and the accumulator is keyed per tax year so a July-start company
   * cannot have January's withholding counted against June's limit.
   *
   * **The one query per tax year** seeds the accumulator with whatever of that
   * tax year sits *before* the selected range — nothing at all for a calendar
   * year, and the first half of the year for a fiscal one. From there the
   * running total is kept here, from rows already in memory. That is the same
   * sum `readUsYearToDate` does in SQL, over the same key lists from the same
   * `usStatutoryKeysOf` call, and it is the one place the two overlap: the
   * decision about *which column is the OASDI one* is made once, and only the
   * addition happens twice.
   */
  let statutoryTotal = 0;
  let statutoryNote: string | null = null;
  let statutoryIncomplete = false;

  // `jurisdiction &&` is the type narrowing, not a second gate: a company with
  // no row cannot be American either, and `isUsCompany` is what decides.
  if (jurisdiction && isUsCompany(jurisdiction)) {
    const componentKeys = new Set<string>();
    for (const row of rows) for (const key of Object.keys(row.components)) componentKeys.add(key);
    const keys = usStatutoryKeysOf(componentKeys, scope.savedCategories);

    const rowsByPeriod = new Map<string, EmployeeSnapshotRow[]>();
    for (const row of rows) {
      const list = rowsByPeriod.get(row.payrollPeriodId);
      if (list) list.push(row);
      else rowsByPeriod.set(row.payrollPeriodId, [row]);
    }

    /**
     * **Which date decides the tax year** (review PR 10 item 4).
     *
     * The period end unless the company has said pay date, which is what US
     * wage bases and W-2s go by: the 2026 Social Security maximum applies to
     * wages *paid* in 2026. It has to move the **grouping** as well as the
     * seed query, or a December register paid in January would be summed into
     * the earlier year here and the later year in SQL.
     */
    const basis: StatutoryYearBasis = statutoryYearBasisOfSettings(ctx.companySettings);
    const taxYearOf = (period: { id: string; periodEnd: string }) =>
      statutoryYearDateOf(basis, {
        end: period.periodEnd,
        payDate: scope.payDateByPeriodId[period.id] ?? null,
      }).slice(0, 4);

    const ordered = [...scope.periods].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
    const taxYears = new Map<string, typeof ordered>();
    for (const period of ordered) {
      const year = taxYearOf(period);
      const list = taxYears.get(year);
      if (list) list.push(period);
      else taxYears.set(year, [period]);
    }

    const gapYears: string[] = [];
    for (const [taxYear, periods] of taxYears) {
      const first = periods[0];
      if (!first) continue;
      const seed = await readUsYearToDate(ctx.db, {
        companyId: ctx.companyId,
        currencyCode: scope.currency,
        period: {
          start: first.periodStart,
          end: first.periodEnd,
          payDate: scope.payDateByPeriodId[first.id] ?? null,
        },
        keys,
        statutoryYearBasis: basis,
      });
      const ytd = new Map<string, UsYearToDate>(
        Object.entries(seed.priorYearToDate).map(([id, value]) => [id, { ...value }]),
      );
      const uploadedPeriods = [
        ...seed.uploadedPeriods,
        ...periods.map((p) => ({ start: p.periodStart, end: p.periodEnd })),
      ];

      for (const period of periods) {
        // One row per employee for the period, every duplicate summed — what
        // `readUsYearToDate` does in SQL, and what stops a duplicated row
        // producing the same finding twice.
        const perEmployee = new Map<string, Record<string, number>>();
        for (const row of rowsByPeriod.get(period.id) ?? []) {
          let components = perEmployee.get(row.employeeExternalId);
          if (!components) {
            components = {};
            perEmployee.set(row.employeeExternalId, components);
          }
          for (const [key, value] of Object.entries(row.components)) {
            if (value === null || !Number.isFinite(value)) continue;
            components[key] = (components[key] ?? 0) + value;
          }
        }

        const report = runUsStatutoryCheck({
          company: jurisdiction,
          period: { start: period.periodStart, end: period.periodEnd },
          rows: [...perEmployee].map(([employeeId, components]) => ({ employeeId, components })),
          answeredCategories: scope.savedCategories,
          priorYearToDate: Object.fromEntries(ytd),
          uploadedPeriods,
          formatMoney: money,
        });

        if (report.gaps.length > 0) {
          statutoryIncomplete = true;
          if (!gapYears.includes(taxYear)) gapYears.push(taxYear);
        }

        for (const finding of report.findings) {
          // `over` and not `overYearToDate`: this period's share. Summed over
          // the year's periods it is the cumulative excess exactly once.
          if (finding.over <= 0) continue;
          statutoryTotal += finding.over;
          groups.add(
            {
              type: finding.code,
              source: "statutory",
              severity: finding.severity,
              inTotal: true,
            },
            finding.employeeId,
            {
              amount: finding.over,
              basis: `the amount above the ${taxYear} limit of ${money(finding.limit)}`,
              slotLabel: period.periodEnd,
              description: finding.message,
            },
          );
        }

        // Advance the running total, per employee, over the same key lists.
        for (const [employeeId, components] of perEmployee) {
          const prior = ytd.get(employeeId) ?? {
            socialSecurityEmployee: 0,
            socialSecurityEmployer: 0,
            medicareEmployee: 0,
            medicareEmployer: 0,
            electiveDeferral: 0,
            periods: 0,
          };
          ytd.set(employeeId, {
            socialSecurityEmployee:
              prior.socialSecurityEmployee + sumKeys(components, keys.socialSecurityEmployee),
            socialSecurityEmployer:
              prior.socialSecurityEmployer + sumKeys(components, keys.socialSecurityEmployer),
            medicareEmployee: prior.medicareEmployee + sumKeys(components, keys.medicareEmployee),
            medicareEmployer: prior.medicareEmployer + sumKeys(components, keys.medicareEmployer),
            electiveDeferral: prior.electiveDeferral + sumKeys(components, keys.electiveDeferral),
            periods: prior.periods + 1,
          });
        }
      }
    }

    if (taxYears.size > 0)
      statutoryNote =
        `Measured over ${[...taxYears.keys()].join(" and ")}, each period placed by its end date.` +
        (gapYears.length > 0
          ? ` Some days of ${gapYears.join(" and ")} are not uploaded, so the figure is a floor.`
          : "");
  }

  /* ------------------------------- assembly -------------------------------- */

  const finished = groups.finish(names, round, worstLimit);
  // `inTotal` as well as `source`: an excluded group keeps its figure for the
  // table and must not reach the headline.
  const flagTotal = round(
    finished.groups
      .filter((group) => group.source === "file" && group.inTotal)
      .reduce((sum, group) => sum + group.amount, 0),
  );
  const statutory = round(statutoryTotal);

  return {
    groups: finished.groups,
    totals: {
      total: round(flagTotal + superCertain + statutory),
      flags: flagTotal,
      super: superCertain,
      statutory,
      counted: finished.counted,
      uncounted: finished.uncounted,
      employeesFlagged: groups.employeesFlagged,
      employeesRead: byEmployee.size,
    },
    uncertain: { super: superUncertain },
    uncheckedSuperPeriods,
    statutoryNote,
    incomplete: statutoryIncomplete || uncheckedSuperPeriods > 0 || finished.uncounted > 0,
  };
}

/** `ABS` over the keys on one statutory line, matching `us-statutory.ts`'s SQL. */
function sumKeys(components: Readonly<Record<string, number>>, keys: readonly string[]): number {
  let total = 0;
  for (const key of keys) total += Math.abs(components[key] ?? 0);
  return total;
}
