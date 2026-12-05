import { and, eq, inArray, sql } from "drizzle-orm";
import {
  paydaySuperChecks,
  paydaySuperResults,
  payrollPeriods,
  type DbClient,
} from "@saas/db";
import { superDueDate, type PaydaySuperReport, type SuperDueDate } from "@saas/payroll-core";
import { z } from "zod";
import { parseRows, IntLike, Numeric } from "./parse-rows";

/**
 * **Storing and reading the Payday Super check** (review PR 5.8).
 *
 * Only the wizard's `checkData` ran the check, `ingest` did not, and nothing
 * kept the result — so the Australian year's AUD 11,312.46 of super findings
 * existed for as long as the admin left the modal open and then nowhere. This
 * is the write at ingest and the read the compliance panel uses.
 *
 * The pure half stays in `@saas/payroll-core`: nothing here decides anything
 * about super. It stores what the check said and reads it back.
 */

/** The employees worth a row, and why the fourth outcome is not one. */
const STORED_OUTCOMES = new Set(["below", "uncertain", "not_checkable"]);

export interface PaydaySuperWriteInput {
  companyId: string;
  payrollPeriodId: string;
  report: PaydaySuperReport;
}

/**
 * Writes one check row and one row per stored employee.
 *
 * Called from inside `processUpload`'s guarded block, **before** the period is
 * marked `ready`: the annual queries only read ready periods, so a period is
 * never visible without its super rows, and a failure here rolls the whole
 * import back the same way a failure in `rebuildPeriodComponentTotals` does.
 *
 * One `db.batch`, which neon-http sends as a single transaction, so the check
 * row and its employees cannot land apart.
 *
 * An `at_or_above` employee gets no row. It is the absence of a finding, it is
 * counted on the check row, and storing one a fortnight per employee to record
 * that nothing happened would make this the largest table in the product.
 */
export async function writePaydaySuperResults(
  db: DbClient,
  { companyId, payrollPeriodId, report }: PaydaySuperWriteInput,
): Promise<void> {
  const check = db.insert(paydaySuperChecks).values({
    payrollPeriodId,
    companyId,
    status: report.status,
    basis: report.basis,
    financialYear: report.rates?.financialYear ?? null,
    chargePercentage:
      report.rates === null ? null : String(report.rates.chargePercentage),
    message: report.message,
    totalQualifyingEarnings: String(report.totals.qualifyingEarnings),
    totalExpected: String(report.totals.expected),
    totalActual: String(report.totals.actual),
    totalShortfall: String(report.totals.shortfall),
    totalUncertainShortfall: String(report.totals.uncertainShortfall),
    belowCount: report.totals.below,
    uncertainCount: report.totals.uncertain,
    atOrAboveCount: report.totals.atOrAbove,
    notCheckableCount: report.totals.notCheckable,
  });

  const stored = report.employees.filter((e) => STORED_OUTCOMES.has(e.outcome));
  if (stored.length === 0) {
    await db.batch([check]);
    return;
  }

  const employees = db.insert(paydaySuperResults).values(
    stored.map((e) => ({
      companyId,
      payrollPeriodId,
      employeeExternalId: e.employeeId,
      outcome: e.outcome,
      severity: e.severity,
      qualifyingEarnings: String(e.qualifyingEarnings),
      qualifyingEarningsLow: String(e.qualifyingEarningsLow),
      expected: String(e.expected),
      expectedLow: String(e.expectedLow),
      actual: String(e.actual),
      shortfall: String(e.shortfall),
      uncertainKeys: e.uncertainKeys,
      message: e.message,
    })),
  );

  await db.batch([check, employees]);
}

/** One period's stored check, as the panel reads it. */
export interface SuperCompliancePeriod {
  payrollPeriodId: string;
  periodStart: string;
  periodEnd: string;
  /** Null until a pay date is known, and then so is `due`. */
  payDate: string | null;
  due: SuperDueDate | null;
  status: string;
  basis: string;
  financialYear: string | null;
  chargePercentage: number | null;
  message: string;
  qualifyingEarnings: number;
  expected: number;
  actual: number;
  /** What the check calls, on `below` employees. */
  shortfall: number;
  /** What rests on a column the register cannot settle. */
  uncertainShortfall: number;
  below: number;
  uncertain: number;
  atOrAbove: number;
  notCheckable: number;
}

/** One employee's stored finding. */
export interface SuperComplianceFinding {
  payrollPeriodId: string;
  employeeExternalId: string;
  outcome: string;
  severity: string;
  expected: number;
  actual: number;
  shortfall: number;
  uncertainKeys: string[];
  message: string;
}

export interface SuperComplianceReport {
  periods: SuperCompliancePeriod[];
  findings: SuperComplianceFinding[];
  totals: {
    /** The sum the check calls outright. */
    shortfall: number;
    /** The sum that rests on leave loading counting towards super. */
    uncertainShortfall: number;
    /** The two together, which is the figure a payroll manager asks for. */
    exposure: number;
    below: number;
    uncertain: number;
    notCheckable: number;
    /** Periods whose check ran, as against those it could not. */
    ran: number;
    periods: number;
  };
  /** Periods with a stored check but no pay date, so no due date. */
  periodsWithoutPayDate: number;
}

/**
 * Aliased in the SQL and parsed on the way out, never cast: Postgres returns a
 * column name as written, and a `snake_case` column read as `row.camelCase` is
 * `undefined` with nothing to catch it.
 */
const CheckRowSchema = z.object({
  payrollPeriodId: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  payDate: z.string().nullable(),
  status: z.string(),
  basis: z.string(),
  financialYear: z.string().nullable(),
  chargePercentage: z.string().nullable(),
  message: z.string(),
  totalQualifyingEarnings: Numeric,
  totalExpected: Numeric,
  totalActual: Numeric,
  totalShortfall: Numeric,
  totalUncertainShortfall: Numeric,
  belowCount: IntLike,
  uncertainCount: IntLike,
  atOrAboveCount: IntLike,
  notCheckableCount: IntLike,
});

export interface SuperComplianceScope {
  companyId: string;
  /** Inclusive, on the period **end** — the same boundary the annual year uses. */
  from: string;
  to: string;
  currencyCode?: string;
}

/**
 * The company's stored super position over a date range.
 *
 * Two statements, deliberately not folded into the annual summary: `getSummary`
 * is asserted at exactly two batched round trips and a third would fail that
 * test rather than quietly cost a request. The panel is its own procedure for
 * the same reason the Employee File is not memoised — it is a different
 * question with a different cadence.
 */
export async function readSuperCompliance(
  db: DbClient,
  scope: SuperComplianceScope,
): Promise<SuperComplianceReport> {
  const currency = scope.currencyCode
    ? sql`AND p.currency_code = ${scope.currencyCode}`
    : sql``;

  const checkRows = await db.execute(sql`
    SELECT
      c.payroll_period_id          AS "payrollPeriodId",
      p.period_start::text         AS "periodStart",
      p.period_end::text           AS "periodEnd",
      p.pay_date::text             AS "payDate",
      c.status                     AS "status",
      c.basis                      AS "basis",
      c.financial_year             AS "financialYear",
      c.charge_percentage::text    AS "chargePercentage",
      c.message                    AS "message",
      c.total_qualifying_earnings::text AS "totalQualifyingEarnings",
      c.total_expected::text       AS "totalExpected",
      c.total_actual::text         AS "totalActual",
      c.total_shortfall::text      AS "totalShortfall",
      c.total_uncertain_shortfall::text AS "totalUncertainShortfall",
      c.below_count::int           AS "belowCount",
      c.uncertain_count::int       AS "uncertainCount",
      c.at_or_above_count::int     AS "atOrAboveCount",
      c.not_checkable_count::int   AS "notCheckableCount"
    FROM payday_super_checks c
    JOIN payroll_periods p ON p.id = c.payroll_period_id
    WHERE c.company_id = ${scope.companyId}
      AND p.status = 'ready'
      AND p.period_end >= ${scope.from}::date
      AND p.period_end <= ${scope.to}::date
      ${currency}
    ORDER BY p.period_end ASC
  `);

  const checks = parseRows(
    CheckRowSchema,
    // `db.execute` hands back a result object on neon-http and the test shim
    // alike; `.rows` is the array every other reader in this app parses.
    checkRows.rows,
    "payday super check",
  );

  const periods: SuperCompliancePeriod[] = checks.map((row) => ({
    payrollPeriodId: row.payrollPeriodId,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    payDate: row.payDate,
    due: superDueDate(row.payDate),
    status: row.status,
    basis: row.basis,
    financialYear: row.financialYear,
    chargePercentage: row.chargePercentage === null ? null : Number(row.chargePercentage),
    message: row.message,
    qualifyingEarnings: row.totalQualifyingEarnings,
    expected: row.totalExpected,
    actual: row.totalActual,
    shortfall: row.totalShortfall,
    uncertainShortfall: row.totalUncertainShortfall,
    below: row.belowCount,
    uncertain: row.uncertainCount,
    atOrAbove: row.atOrAboveCount,
    notCheckable: row.notCheckableCount,
  }));

  // `IN ()` is a Postgres syntax error, so an empty range never reaches the
  // second statement at all.
  const ids = periods.map((p) => p.payrollPeriodId);
  const findingRows =
    ids.length === 0
      ? []
      : await db
          .select({
            payrollPeriodId: paydaySuperResults.payrollPeriodId,
            employeeExternalId: paydaySuperResults.employeeExternalId,
            outcome: paydaySuperResults.outcome,
            severity: paydaySuperResults.severity,
            expected: paydaySuperResults.expected,
            actual: paydaySuperResults.actual,
            shortfall: paydaySuperResults.shortfall,
            uncertainKeys: paydaySuperResults.uncertainKeys,
            message: paydaySuperResults.message,
          })
          .from(paydaySuperResults)
          .where(
            and(
              eq(paydaySuperResults.companyId, scope.companyId),
              inArray(paydaySuperResults.payrollPeriodId, ids),
            ),
          );

  const findings: SuperComplianceFinding[] = findingRows.map((row) => ({
    payrollPeriodId: row.payrollPeriodId,
    employeeExternalId: row.employeeExternalId,
    outcome: row.outcome,
    severity: row.severity,
    expected: Number(row.expected),
    actual: Number(row.actual),
    shortfall: Number(row.shortfall),
    // jsonb, so it arrives as whatever was written. Narrowed rather than cast:
    // a row written by hand could hold anything.
    uncertainKeys: Array.isArray(row.uncertainKeys)
      ? row.uncertainKeys.filter((k): k is string => typeof k === "string")
      : [],
    message: row.message,
  }));

  const sum = (pick: (p: SuperCompliancePeriod) => number) =>
    Math.round(periods.reduce((total, p) => total + pick(p), 0) * 100) / 100;

  const shortfall = sum((p) => p.shortfall);
  const uncertainShortfall = sum((p) => p.uncertainShortfall);

  return {
    periods,
    findings,
    totals: {
      shortfall,
      uncertainShortfall,
      exposure: Math.round((shortfall + uncertainShortfall) * 100) / 100,
      below: periods.reduce((t, p) => t + p.below, 0),
      uncertain: periods.reduce((t, p) => t + p.uncertain, 0),
      notCheckable: periods.reduce((t, p) => t + p.notCheckable, 0),
      ran: periods.filter((p) => p.status === "ran").length,
      periods: periods.length,
    },
    periodsWithoutPayDate: periods.filter((p) => p.payDate === null).length,
  };
}

/**
 * The periods in a range that have **no** stored check, which is every period
 * uploaded before this migration.
 *
 * Reported rather than inferred: a panel that showed a zero shortfall for a
 * year whose periods were never checked would be stating a clean bill of health
 * it has not earned. Re-uploading the period is what fills it in.
 */
export async function countPeriodsWithoutCheck(
  db: DbClient,
  scope: SuperComplianceScope,
): Promise<number> {
  const rows = await db
    .select({ id: payrollPeriods.id })
    .from(payrollPeriods)
    .where(
      and(
        eq(payrollPeriods.companyId, scope.companyId),
        eq(payrollPeriods.status, "ready"),
        sql`${payrollPeriods.periodEnd} >= ${scope.from}::date`,
        sql`${payrollPeriods.periodEnd} <= ${scope.to}::date`,
        sql`NOT EXISTS (SELECT 1 FROM payday_super_checks c WHERE c.payroll_period_id = ${payrollPeriods.id})`,
      ),
    );
  return rows.length;
}
