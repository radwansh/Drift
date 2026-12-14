import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { FORECAST_METHOD_LABELS } from "@/lib/constants";
import { sql, eq, and, desc } from "drizzle-orm";
import { createHash } from "node:crypto";
import {
  componentCategories,
  companies,
  annualBudgets,
  annualBudgetPhasing,
  annualInsightCaches,
  annualAuditLog,
  type DbClient,
} from "@saas/db";
import {
  computeSummary,
  classifyComponentWithReason,
  MONEY_CATEGORIES,
  type AnnualPeriodInput,
  type AnnualSummary,
  type Category,
  type ForecastMethod,
  type PeriodType,
  type ComponentAggregate,
  type DepartmentTotalsInput,
  type EmploymentRowInput,
  fiscalYearInterval,
  fiscalYearOf,
  resolveFiscalStartMonth,
  // Review PR 13: the decision, the merge, and the bound on a stored value.
  DEFAULT_MIN_GROUP_SIZE,
  normaliseMinGroupSize,
  mergeDepartmentViews,
} from "@saas/payroll-core";
import {
  generateAnnualInsights,
  ruleBasedInsights,
  DEFAULT_MODEL,
  isAiAvailable,
  type AnnualInsightPayload,
} from "@saas/ai";
import { formatMoney } from "@/components/annual/annual-utils";
import {
  memberProcedure,
  editorProcedure,
  payDetailProcedure,
  router,
  type MemberContext,
} from "../trpc";
import { mergeCompanySettings } from "../company-settings";
import { canReadPayDetail } from "@/lib/roles";
import {
  parseRows,
  Numeric,
  NumericOrNull,
  IntLike,
  toIsoDate,
  toIsoDateOrNull,
  toIsoTimestamp,
} from "../parse-rows";
import { CategoryEnum } from "../categories";
import { buildAnnualWorkbook, annualWorkbookSheets } from "../export/annual-workbook";
import { limitInsightGeneration } from "../rate-limit";
// Review PR 5.8: the stored Payday Super check, read back for the panel.
import { readSuperCompliance, countPeriodsWithoutCheck } from "../payday-super";
import { readAnnualExceptions } from "../annual-exceptions";
import { resolveEmployeeFileScope } from "../employee-file/scope";
import { countryOfSettings } from "../company-jurisdiction";
import { statutoryYearBasisOfSettings } from "../statutory-year";

const PeriodTypeSchema = z.enum(["monthly", "weekly", "bi_monthly", "bi_weekly"]);
const ForecastMethodSchema = z.enum(["run_rate", "average", "prior_year"]);
const BudgetBasisSchema = z.enum(["gross", "employer_cost", "net"]);
/**
 * How the annual figure is spread across the year (review PR 8.3). The first
 * two are derived on read; `custom` is the only one that stores figures.
 */
const BudgetPhasingModeSchema = z.enum(["pay_periods", "prior_year", "custom"]);
// `CategoryEnum` moved to `server/categories.ts`, where it is built from
// `ALL_CATEGORIES`: step 11b needs the same enum in the periods router, and a
// second hand-written copy is a second thing to keep in step with the union.

/**
 * ISO 4217 is three upper-case letters. The budget endpoint accepted "lbp" and
 * stored it as a distinct currency from "LBP" (finding C15/R7).
 */
const CurrencyCodeSchema = z
  .string()
  .length(3)
  .transform((s) => s.toUpperCase())
  .refine((s) => /^[A-Z]{3}$/.test(s), { message: "Currency must be a 3-letter ISO code" });

// Raw rows come back from db.execute untyped. Postgres returns the column name as
// written, so every query below aliases snake_case to camelCase and parses the
// result with one of these schemas. Never cast a raw row with `as unknown as`: the
// keys and the declared type drift apart silently, which is finding C1.
//
// `Numeric`, `IntLike`, `toIsoDate` and `toIsoTimestamp` moved to
// `server/parse-rows.ts`: the Employee File's queries need all four, and a
// second copy is a second thing to keep in step with the alias-and-parse rule.
// Re-exported here so nothing that reached for them through this module breaks.
export { Numeric, IntLike, toIsoDate, toIsoDateOrNull, toIsoTimestamp };

const PeriodRowSchema = z.object({
  id: z.string(),
  periodType: z.string(),
  periodStart: z.union([z.string(), z.date()]).transform(toIsoDate),
  periodEnd: z.union([z.string(), z.date()]).transform(toIsoDate),
  /**
   * `payroll_periods.pay_date`, nullable and null unless a pay-date column was
   * mapped (review PR 10). The monthly view's cash basis reads it; without it
   * that basis falls back to the period end and says so.
   */
  payDate: z
    .union([z.string(), z.date(), z.null()])
    .optional()
    .transform((value) => (value === null || value === undefined ? null : toIsoDate(value))),
  currencyCode: z.string(),
  createdAt: z.union([z.string(), z.date()]).transform(toIsoTimestamp),
  /** Review PR 12.7. NULL for every period uploaded before migration 0017. */
  runKind: z.string().nullable(),
});

const HeadcountRowSchema = z.object({
  id: z.string(),
  headcount: IntLike,
  gross: Numeric,
  net: Numeric,
  /** Review PR 11.2. Null when no FTE column is mapped — never 0. */
  fteTotal: NumericOrNull,
});

const ComponentRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  total: Numeric,
  negRows: IntLike,
  posRows: IntLike,
});

/**
 * One employee in one period, with the two dates the employment definitions
 * need (PR 6.1).
 *
 * `hireDate` and `terminationDate` ride on the query that already selected the
 * roster, so `getSummary` still costs **two** batched round trips —
 * `test/annual-router.test.ts` asserts that exactly, not `<=`.
 */
const EmployeeRowSchema = z.object({
  id: z.string(),
  employeeExternalId: z.string(),
  employeeName: z.string().nullable(),
  hireDate: z.union([z.string(), z.date()]).nullable().transform(toIsoDateOrNull),
  terminationDate: z.union([z.string(), z.date()]).nullable().transform(toIsoDateOrNull),
  gross: Numeric,
  /** Review PR 11.3: the department on this row, and the leaver's final pay. */
  department: z.string(),
  finalPayKeys: z.array(z.string()).nullable(),
});

/**
 * The prior year's closing roster: ids only.
 *
 * Kept separate from `EmployeeRowSchema` because that query selects one period's
 * worth of ids and nothing else — adding the dates and the gross to it would
 * widen a query whose only consumer is the no-hire-date joiner fallback.
 */
/**
 * The budget row from the summary batch (review PR 8.3).
 *
 * `phasing` arrives as a json array from the aggregate in the query, so it is
 * parsed as a shape rather than cast: a `numeric` inside json comes back as a
 * string, like every other numeric on this driver.
 */
const BudgetRowSchema = z.object({
  amount: Numeric,
  basis: BudgetBasisSchema,
  mode: BudgetPhasingModeSchema,
  phasing: z
    .array(z.object({ month: IntLike, amount: Numeric }))
    .nullish()
    .transform((v) => v ?? []),
});

/**
 * `null` when the company has set no budget, which is the usual case: the
 * engine then computes no budget view and the card says so, rather than
 * comparing against zero.
 */
function budgetFor(rows: unknown[]): {
  amount: number;
  basis: z.infer<typeof BudgetBasisSchema>;
  mode: z.infer<typeof BudgetPhasingModeSchema>;
  phasing: { month: number; amount: number }[];
} | null {
  const parsed = parseRows(BudgetRowSchema, rows, "budget");
  const row = parsed[0];
  if (!row) return null;
  return { amount: row.amount, basis: row.basis, mode: row.mode, phasing: row.phasing };
}

const RosterRowSchema = z.object({
  id: z.string(),
  employeeExternalId: z.string(),
});

const DepartmentTotalsRowSchema = z.object({
  department: z.string(),
  key: z.string(),
  total: Numeric,
});

const DepartmentHeadcountRowSchema = z.object({
  department: z.string(),
  periodEnd: z.union([z.string(), z.date()]).transform(toIsoDate),
  headcount: IntLike,
  /** Review PR 11.2, on the same rule as the company figure. */
  fteTotal: NumericOrNull,
  // Department gross/net straight from SQL (step 15): the engine needs real gross
  // to cost a department, rather than reconstructing it from components.
  gross: Numeric,
  net: Numeric,
});

const SetupRowSchema = z.object({
  periodType: z.string(),
  currencyCode: z.string(),
  periodEnd: z.union([z.string(), z.date()]).transform(toIsoDate),
});

// `parseRows` moved to `server/parse-rows.ts`: step 4's check badge on the
// periods list needs the same guarantee, and a second copy would be a second
// thing to keep in step with the alias-and-parse rule.

const numericComponentFilter = sql`(x.value #>> '{}') ~ '^-?[0-9]+(\\.[0-9]+)?$'`;

/**
 * The valid-periods CTE, selecting only the columns the annual queries use.
 *
 * `SELECT *` previously carried the whole components JSON through both CTEs on
 * every query that did not need it (finding B6).
 */
function validPeriodsCte(
  companyId: string,
  periodType: string,
  currency: string,
  year: number,
  fiscalStartMonth = 1,
) {
  // The year boundary comes from fiscal.ts rather than being written inline, so
  // SQL and the engine cannot disagree about where a year starts (step 45).
  //
  // **It is the period end, and the company's statutory-year setting does not
  // move it** (review PR 10 item 4). That setting decides which *tax* year a
  // register's wages count in, which is a question about limits; this decides
  // which periods the dashboard covers, which is a question about the slot
  // calendar — and `assignSlot` places a period on the slot its own end date
  // falls in. Selecting by pay date here without a shifted calendar loses the
  // boundary register outright: a December 2026 payroll paid on 8 January 2027
  // leaves 2026 and cannot enter 2027, because 2027's monthly slots are Jan to
  // Dec 2027 and the register's dates are in December. Probed, not reasoned
  // about: it read 0 uploaded for 2027 and 1 for 2026 where 2 was right.
  const interval = fiscalYearInterval(year, fiscalStartMonth);
  return sql`
    valid_periods AS (
      -- Review PR 12.7. The de-duplication is per date range, which is right
      -- for a corrected re-upload and silently wrong for a supplementary run
      -- carrying the regular period's dates -- the US March 2026 bonus, which
      -- took 129,502.95 of regular gross off the slot. A supplementary run is
      -- grouped by its own id, so it shares a bucket with nothing: it neither
      -- supersedes nor is superseded, and groupBySlot sums both into the slot.
      -- A NULL run_kind keeps the pre-0017 rule.
      SELECT DISTINCT ON (period_type, period_start, period_end, supersede_group)
             id, period_type, period_start, period_end, pay_date, currency_code, created_at,
             run_kind AS "runKind"
      FROM (
        SELECT *,
               CASE WHEN run_kind = 'supplementary' THEN id::text ELSE '' END AS supersede_group
        FROM payroll_periods
        WHERE company_id = ${companyId} AND status = 'ready'
          AND period_type = ${periodType} AND currency_code = ${currency}
          AND period_end >= ${interval.start}::date AND period_end < ${interval.endExclusive}::date
      ) candidates
      ORDER BY period_type, period_start, period_end, supersede_group, created_at DESC
    ),
    snaps AS (
      SELECT DISTINCT ON (payroll_period_id, employee_external_id)
             id, payroll_period_id, employee_external_id, employee_name, department,
             gross_salary, net_salary, components, created_at,
             -- Two date columns, for the one definition of employed and paid
             -- (PR 6.1). Named explicitly rather than reinstating SELECT *,
             -- which dragged the whole components JSON through both CTEs on
             -- every query that did not need it (finding B6).
             hire_date, termination_date,
             -- Review PR 11.2: the FTE the register stated for this row, for
             -- average FTE and cost per FTE. Named here for the same reason as
             -- the dates above — this CTE lists its columns rather than
             -- dragging the components JSON through on every query.
             fte
      FROM employee_snapshots
      WHERE payroll_period_id IN (SELECT id FROM valid_periods)
      ORDER BY payroll_period_id, employee_external_id, created_at DESC
    )`;
}

// ---------------------------------------------------------------------------
// Loaders (step 26, finding A5)
//
// A page view ran about 13 sequential SQL round trips. These two functions make
// it two: one to resolve which cadence/currency/company we are looking at, and
// one batched call for everything else. `db.batch` on neon-http sends the whole
// array in a single HTTP request.
// ---------------------------------------------------------------------------

function yearQueries(
  ctx: MemberContext,
  opts: {
    companyId: string;
    periodType: string;
    currency: string;
    year: number;
    fiscalStartMonth: number;
  },
) {
  const { companyId, periodType, currency, year, fiscalStartMonth } = opts;
  const cte = validPeriodsCte(companyId, periodType, currency, year, fiscalStartMonth);

  return {
    periods: ctx.db.execute(sql`
      WITH ${cte}
      SELECT id,
             period_type   AS "periodType",
             period_start  AS "periodStart",
             period_end    AS "periodEnd",
             pay_date      AS "payDate",
             currency_code AS "currencyCode",
             created_at    AS "createdAt",
             -- Review PR 12.7. Selected on both period queries, because
             -- PeriodRowSchema is shared and a field present on one and absent
             -- on the other is the drift this repo keeps finding.
             "runKind"
      FROM valid_periods
      ORDER BY period_end
    `),
    headcount: ctx.db.execute(sql`
      WITH ${cte}
      SELECT p.id,
             COUNT(r.id)::int AS headcount,
             COALESCE(SUM(r.gross_salary), 0)::numeric AS gross,
             COALESCE(SUM(r.net_salary), 0)::numeric AS net,
             -- Review PR 11.2: deliberately not COALESCEd. FTE is a snapshot
             -- field, not a component, so SUM is NULL exactly when no FTE
             -- column was mapped, and 0 would claim every head is 0.0 FTE.
             SUM(r.fte)::numeric AS "fteTotal"
      FROM valid_periods p
      LEFT JOIN snaps r ON r.payroll_period_id = p.id
      GROUP BY p.id
    `),
    /**
     * Step 31 (finding B7): read the pre-computed aggregates, and fall back to
     * the live unnest only for periods that have none yet.
     *
     * The fallback is what makes this safe to deploy before the backfill has
     * run — and keeps a period uploaded by an older build correct. Both halves
     * aggregate identically, so which one answers is invisible to the caller.
     */
    components: ctx.db.execute(sql`
      WITH ${cte},
      aggregated AS (
        SELECT t.payroll_period_id AS id,
               t.component_key     AS key,
               SUM(t.total)        AS total,
               SUM(t.neg_rows)::int AS neg_rows,
               SUM(t.pos_rows)::int AS pos_rows
        FROM period_component_totals t
        WHERE t.payroll_period_id IN (SELECT id FROM valid_periods)
        GROUP BY t.payroll_period_id, t.component_key
      ),
      live AS (
        SELECT p.id, x.key,
               COALESCE(SUM((x.value #>> '{}')::numeric), 0) AS total,
               COUNT(*) FILTER (WHERE (x.value #>> '{}')::numeric < 0)::int AS neg_rows,
               COUNT(*) FILTER (WHERE (x.value #>> '{}')::numeric > 0)::int AS pos_rows
        FROM valid_periods p
        JOIN snaps r ON r.payroll_period_id = p.id
        CROSS JOIN LATERAL jsonb_each(r.components) x
        WHERE ${numericComponentFilter}
          AND p.id NOT IN (SELECT DISTINCT payroll_period_id FROM period_component_totals)
        GROUP BY p.id, x.key
      )
      SELECT id, key, total, neg_rows AS "negRows", pos_rows AS "posRows" FROM aggregated
      UNION ALL
      SELECT id, key, total, neg_rows AS "negRows", pos_rows AS "posRows" FROM live
    `),
    /**
     * The roster, with the two employment dates and the row's own gross.
     *
     * The dates ride on the query that already read the roster rather than
     * arriving in one of their own, so the page still costs **two** batched
     * round trips. Every column is aliased and the result is parsed with
     * `EmployeeRowSchema`; nothing here is cast.
     */
    employees: ctx.db.execute(sql`
      WITH ${cte}
      SELECT p.id,
             r.employee_external_id AS "employeeExternalId",
             r.employee_name        AS "employeeName",
             r.hire_date            AS "hireDate",
             r.termination_date     AS "terminationDate",
             COALESCE(r.gross_salary, 0)::numeric AS gross,
             -- Review PR 11.3. A leaver belongs to the department on their
             -- last row, so the department rides on the roster rather than
             -- being looked up again.
             COALESCE(r.department, 'Unassigned') AS department,
             -- For a row carrying a termination date only: the components the
             -- final pay actually held, which is what tells an involuntary
             -- exit from a voluntary one. Every row's keys would be the whole
             -- components JSON through a query that does not need it.
             --
             -- **Non-zero values only**, which is the whole of it: an upload
             -- writes every mapped column, zeros included, so a bare key list
             -- said every leaver had been paid in lieu of notice and made all
             -- five Australian exits read as involuntary. The regex guard
             -- before the cast is the one periodComponentTotals uses, because
             -- a components map may legitimately hold a non-numeric value.
             CASE
               WHEN r.termination_date IS NOT NULL
               THEN ARRAY(
                 SELECT e.key
                 FROM jsonb_each(r.components) AS e
                 WHERE (e.value #>> '{}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                   AND (e.value #>> '{}')::numeric <> 0
               )
             END AS "finalPayKeys"
      FROM valid_periods p
      LEFT JOIN snaps r ON r.payroll_period_id = p.id
      WHERE r.id IS NOT NULL
    `),
  };
}

function departmentQueries(
  ctx: MemberContext,
  opts: {
    companyId: string;
    periodType: string;
    currency: string;
    year: number;
    fiscalStartMonth: number;
  },
) {
  const { companyId, periodType, currency, year, fiscalStartMonth } = opts;
  const cte = validPeriodsCte(companyId, periodType, currency, year, fiscalStartMonth);

  return {
    /** Same aggregate-first-with-fallback shape as the period components (step 31). */
    totals: ctx.db.execute(sql`
      WITH ${cte},
      aggregated AS (
        SELECT t.department, t.component_key AS key, SUM(t.total) AS total
        FROM period_component_totals t
        WHERE t.payroll_period_id IN (SELECT id FROM valid_periods)
        GROUP BY t.department, t.component_key
      ),
      live AS (
        SELECT COALESCE(r.department, 'Unassigned') AS department, x.key,
               COALESCE(SUM((x.value #>> '{}')::numeric), 0) AS total
        FROM valid_periods p
        JOIN snaps r ON r.payroll_period_id = p.id
        CROSS JOIN LATERAL jsonb_each(r.components) x
        WHERE ${numericComponentFilter}
          AND p.id NOT IN (SELECT DISTINCT payroll_period_id FROM period_component_totals)
        GROUP BY 1, 2
      )
      SELECT department, key, SUM(total) AS total
      FROM (SELECT * FROM aggregated UNION ALL SELECT * FROM live) u
      GROUP BY department, key
    `),
    headcounts: ctx.db.execute(sql`
      WITH ${cte}
      SELECT COALESCE(r.department, 'Unassigned') AS department,
             p.period_end AS "periodEnd",
             COUNT(DISTINCT r.employee_external_id)::int AS headcount,
             COALESCE(SUM(r.gross_salary), 0)::numeric AS gross,
             COALESCE(SUM(r.net_salary), 0)::numeric   AS net,
             SUM(r.fte)::numeric                       AS "fteTotal"
      FROM valid_periods p
      JOIN snaps r ON r.payroll_period_id = p.id
      GROUP BY 1, 2
    `),
  };
}

function assemblePeriods(
  periodRows: z.infer<typeof PeriodRowSchema>[],
  headcountRows: z.infer<typeof HeadcountRowSchema>[],
  componentRows: z.infer<typeof ComponentRowSchema>[],
  employeeRows: z.infer<typeof EmployeeRowSchema>[],
): AnnualPeriodInput[] {
  const headcountMap = new Map(headcountRows.map((r) => [r.id, r]));

  const componentsByPeriod = new Map<string, ComponentAggregate[]>();
  for (const c of componentRows) {
    const list = componentsByPeriod.get(c.id) ?? [];
    list.push({ key: c.key, total: c.total, negRows: c.negRows, posRows: c.posRows });
    componentsByPeriod.set(c.id, list);
  }

  const employeeIdsByPeriod = new Map<string, string[]>();
  const employmentRowsByPeriod = new Map<string, EmploymentRowInput[]>();
  for (const r of employeeRows) {
    const list = employeeIdsByPeriod.get(r.id) ?? [];
    list.push(r.employeeExternalId);
    employeeIdsByPeriod.set(r.id, list);

    const rows = employmentRowsByPeriod.get(r.id) ?? [];
    rows.push({
      employeeExternalId: r.employeeExternalId,
      employeeName: r.employeeName,
      hireDate: r.hireDate,
      terminationDate: r.terminationDate,
      gross: r.gross,
      department: r.department,
      finalPayKeys: r.finalPayKeys,
    });
    employmentRowsByPeriod.set(r.id, rows);
  }

  return periodRows.map((p) => {
    const hc = headcountMap.get(p.id);
    return {
      id: p.id,
      periodType: p.periodType as PeriodType,
      currency: p.currencyCode,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      payDate: p.payDate,
      createdAt: p.createdAt,
      // Review PR 12.7: dedupePeriods reads it, and only 'supplementary' acts.
      runKind: p.runKind,
      headcount: hc ? hc.headcount : 0,
      gross: hc ? hc.gross : 0,
      net: hc ? hc.net : 0,
      // Review PR 11.2. `null` all the way through means "no FTE column was
      // mapped"; a period with no row at all is the same answer.
      fteTotal: hc ? hc.fteTotal : null,
      components: componentsByPeriod.get(p.id) ?? [],
      employeeIds: employeeIdsByPeriod.get(p.id) ?? [],
      employmentRows: employmentRowsByPeriod.get(p.id) ?? [],
    };
  });
}

function assembleDepartments(
  totals: z.infer<typeof DepartmentTotalsRowSchema>[],
  headcounts: z.infer<typeof DepartmentHeadcountRowSchema>[],
): DepartmentTotalsInput[] {
  const periodEnds = [...new Set(headcounts.map((h) => h.periodEnd))].sort();

  const headcountsByDepartment = new Map<string, Map<string, number>>();
  /** Only departments with a mapped FTE column appear, so absent stays absent. */
  const fteByDepartment = new Map<string, number>();
  const grossByDepartment = new Map<string, number>();
  const netByDepartment = new Map<string, number>();
  for (const h of headcounts) {
    const dept = headcountsByDepartment.get(h.department) ?? new Map<string, number>();
    dept.set(h.periodEnd, h.headcount);
    headcountsByDepartment.set(h.department, dept);
    if (h.fteTotal !== null) {
      fteByDepartment.set(h.department, (fteByDepartment.get(h.department) ?? 0) + h.fteTotal);
    }
    grossByDepartment.set(h.department, (grossByDepartment.get(h.department) ?? 0) + h.gross);
    netByDepartment.set(h.department, (netByDepartment.get(h.department) ?? 0) + h.net);
  }

  const componentsByDepartment = new Map<string, Map<string, number>>();
  for (const t of totals) {
    const map = componentsByDepartment.get(t.department) ?? new Map<string, number>();
    map.set(t.key, t.total);
    componentsByDepartment.set(t.department, map);
  }

  return [...new Set([...componentsByDepartment.keys(), ...headcountsByDepartment.keys()])].map(
    (department) => {
      const componentMap = componentsByDepartment.get(department) ?? new Map<string, number>();
      const deptHeadcounts = headcountsByDepartment.get(department) ?? new Map<string, number>();
      return {
        department,
        components: [...componentMap.entries()].map(([key, total]) => ({ key, total })),
        headcounts: periodEnds.map((end) => deptHeadcounts.get(end) ?? 0),
        gross: grossByDepartment.get(department) ?? 0,
        net: netByDepartment.get(department) ?? 0,
        fteTotal: fteByDepartment.get(department) ?? null,
      };
    },
  );
}

interface SummaryContext {
  summary: AnnualSummary;
  periodType: PeriodType;
  currency: string;
  allPeriodTypes: PeriodType[];
  allCurrencies: string[];
  companyName: string | undefined;
  /**
   * **The company's minimum group size** (review PR 13), carried on the context
   * because it comes off the `settings` column this already reads.
   *
   * It is on the **context** and not applied inside it, because the context is
   * memoised for 30 seconds per inputs and the suppression depends on the
   * caller's role. One computation serves an admin and a viewer, suppressed on
   * the way out — the same reason review PR 11.3's leaver redaction sits where
   * it does.
   */
  minGroupSize: number;
}

export interface SummaryInput {
  year: number;
  periodType?: PeriodType;
  currency?: string;
  forecastMethod?: ForecastMethod;
}

/**
 * Short-lived per-instance memo (step 26).
 *
 * `getSummary` and `generateInsights` resolve the same summary from the same
 * inputs; a refetch triggered by the client repeats it again. The key includes
 * companyId, so no tenant can read another's entry.
 */
const SUMMARY_TTL_MS = 30_000;
const summaryMemo = new Map<string, { at: number; value: SummaryContext }>();

/**
 * **Drop the memo when a setting it captured changes** (review PR 13).
 *
 * The memo keys on the procedure's *inputs* — year, cadence, currency, forecast
 * method — and the context it caches carries three things that come off
 * `companies.settings` instead: the fiscal start month, the statutory year basis
 * and the minimum group size. So a company that changes one of those would keep
 * seeing the old answer for up to thirty seconds, with nothing on screen to say
 * why the number did not move.
 *
 * `writeFiscalStartMonth` has called this since it existed; it is exported now
 * because `settings.updateCompany` writes `minGroupSize` and needs the same drop.
 * Exported as a function rather than the map, so a caller cannot read or edit
 * the cache — only discard it.
 */
export function clearSummaryMemo(): void {
  summaryMemo.clear();
}

function memoKey(companyId: string, input: SummaryInput): string {
  return [
    companyId,
    input.year,
    input.periodType ?? "",
    input.currency ?? "",
    input.forecastMethod ?? "",
  ].join("|");
}

/**
 * The bounds on a fiscal start month, as one schema.
 *
 * Exported because onboarding's step 4 collects the same value and must not
 * carry its own copy of `1..12`: `fiscal.ts` labels a fiscal year by the
 * calendar year it starts in, and a month outside the range makes every
 * boundary in the engine nonsense.
 */
export const FiscalStartMonthSchema = z.number().int().min(1).max(12);

/**
 * Writes the company's fiscal-year start month, and drops the summary memo.
 *
 * **The only path to that key.** `routers/settings.ts` refuses
 * `fiscalStartMonth` by name and points here, `annual.setFiscalStartMonth` is
 * this function with the editor gate in front of it, and onboarding's step 4
 * calls the same function — so the bound, the one-statement merge and the memo
 * clear cannot be had by one caller and missed by another. Extracted rather
 * than copied for exactly that reason: a second writer that forgot
 * `summaryMemo.clear()` would leave the annual dashboard drawing the old year
 * boundaries for up to thirty seconds after the month changed, which looks like
 * a forecasting bug rather than a stale cache.
 *
 * **One statement.** This read `companies.settings`, spread the month into the
 * object and wrote the whole thing back, which drops a concurrent write to any
 * *other* key of that column — `aiEnabled` below, the connectors, the billing
 * state — because the object it writes back is the one it read before the other
 * UPDATE ran. `mergeCompanySettings` does it as a `jsonb ||` under the row lock
 * instead, and the lookup goes with the read: two round trips rather than
 * three.
 */
export async function writeFiscalStartMonth(
  db: Pick<DbClient, "update">,
  companyId: string,
  month: number,
): Promise<{ month: number }> {
  await db
    .update(companies)
    .set({
      settings: mergeCompanySettings({ fiscalStartMonth: month }),
      updatedAt: new Date(),
    })
    .where(eq(companies.id, companyId));
  // The memo keys on inputs, not on settings, so it must be dropped when a
  // setting that changes every boundary is edited.
  summaryMemo.clear();
  return { month };
}

async function loadSummaryContext(
  ctx: MemberContext,
  input: SummaryInput,
): Promise<SummaryContext> {
  const key = memoKey(ctx.companyId, input);
  const hit = summaryMemo.get(key);
  if (hit && Date.now() - hit.at < SUMMARY_TTL_MS) return hit.value;

  const value = await buildSummaryContext(ctx, input);
  summaryMemo.set(key, { at: Date.now(), value });
  // Keep the map from growing without bound in a long-lived instance.
  if (summaryMemo.size > 64) {
    for (const [k, v] of summaryMemo) {
      if (Date.now() - v.at >= SUMMARY_TTL_MS) summaryMemo.delete(k);
    }
  }
  return value;
}

async function buildSummaryContext(
  ctx: MemberContext,
  input: SummaryInput,
): Promise<SummaryContext> {
  const { companyId } = ctx;

  // ---- round trip 1: what are we looking at? ----
  const [setupRes, companyRows, savedRows] = await ctx.db.batch([
    ctx.db.execute(sql`
      -- One row per ready period, carrying its end date. The fiscal-year filter
      -- and the frequency ordering are applied below, once the company's fiscal
      -- start month is known: it arrives in this same batch, so it cannot be
      -- used to build this query's SQL (step 45). The window spans two calendar
      -- years so any fiscal year starting in the requested one is fully covered.
      --
      -- Never interpolate a value into a comment in one of these templates:
      -- drizzle turns every substitution into a bind parameter, and because the
      -- parser strips comments the parameter is sent but never referenced, which
      -- Postgres rejects with "could not determine data type of parameter"
      -- (42P18). Keep interpolation in the WHERE clause only.
      SELECT period_type   AS "periodType",
             currency_code AS "currencyCode",
             period_end    AS "periodEnd"
      FROM payroll_periods
      WHERE company_id = ${companyId} AND status = 'ready'
        AND period_end >= ${`${input.year}-01-01`}::date
        AND period_end < ${`${input.year + 2}-01-01`}::date
    `),
    ctx.db
      .select({
        name: companies.name,
        currencyCode: companies.currencyCode,
        settings: companies.settings,
      })
      .from(companies)
      .where(eq(companies.id, companyId)),
    ctx.db
      .select({
        componentKey: componentCategories.componentKey,
        category: componentCategories.category,
      })
      .from(componentCategories)
      .where(eq(componentCategories.companyId, companyId)),
  ]);

  const companyRow = companyRows[0];
  const companyCurrency = companyRow?.currencyCode;
  const companySettings = (companyRow?.settings ?? {}) as {
    fiscalStartMonth?: number;
    minGroupSize?: number;
  };
  /**
   * **Which date decides the tax year** (review PR 10 item 4). Read here and
   * handed to the engine so the summary states the convention its statutory
   * figures were measured under. It does **not** select these periods: that is
   * still the period end, for the reason in `server/statutory-year.ts`.
   */
  const statutoryYearBasis = statutoryYearBasisOfSettings(companyRow?.settings);
  // July for an Australian company, January for everyone else — and whatever
  // the company has stored wins over both. `resolveFiscalStartMonth` is the
  // only change: every boundary still comes from `annual/fiscal.ts`, so there
  // is no second year model to keep in step.
  const fiscalStartMonth = resolveFiscalStartMonth(companySettings.fiscalStartMonth, companyRow);

  // Keep only the periods that fall in this fiscal year, then order cadences and
  // currencies by how often they appear, so index 0 is the most frequent.
  const allRows = parseRows(SetupRowSchema, setupRes.rows, "setup").filter(
    (r) => fiscalYearOf(r.periodEnd, fiscalStartMonth) === input.year,
  );
  const countBy = <T extends string>(values: T[]): T[] => {
    const counts = new Map<T, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([v]) => v);
  };
  const allPeriodTypes = countBy(allRows.map((r) => r.periodType)) as PeriodType[];
  const allCurrencies = countBy(allRows.map((r) => r.currencyCode));

  // Step 8 (A6): the organization's own currency wins when the year actually has
  // data in it; otherwise fall back to the most frequent, and only then to USD.
  const periodType = (input.periodType ?? allPeriodTypes[0] ?? "monthly") as PeriodType;
  const currency =
    input.currency ??
    (companyCurrency && allCurrencies.includes(companyCurrency)
      ? companyCurrency
      : (allCurrencies[0] ?? companyCurrency ?? "USD"));

  const savedCategories: Record<string, Category> = {};
  for (const s of savedRows) savedCategories[s.componentKey] = s.category as Category;

  // ---- round trip 2: everything else, in one batch ----
  const current = yearQueries(ctx, {
    companyId,
    periodType,
    currency,
    year: input.year,
    fiscalStartMonth,
  });
  const departments = departmentQueries(ctx, {
    companyId,
    periodType,
    currency,
    year: input.year,
    fiscalStartMonth,
  });
  const prevOpts = { companyId, periodType, currency, year: input.year - 1, fiscalStartMonth };
  const prevCte = validPeriodsCte(
    prevOpts.companyId,
    prevOpts.periodType,
    prevOpts.currency,
    prevOpts.year,
    fiscalStartMonth,
  );

  const [
    periodRes,
    headcountRes,
    componentRes,
    employeeRes,
    deptTotalRes,
    deptHeadcountRes,
    prevPeriodRes,
    prevHeadcountRes,
    prevComponentRes,
    prevLastEmployeeRes,
    budgetRes,
  ] = await ctx.db.batch([
    current.periods,
    current.headcount,
    current.components,
    current.employees,
    departments.totals,
    departments.headcounts,
    ctx.db.execute(sql`
      WITH ${prevCte}
      SELECT id,
             period_type   AS "periodType",
             period_start  AS "periodStart",
             period_end    AS "periodEnd",
             -- Selected here too, though the prior year has no monthly view
             -- today: PeriodRowSchema is shared, and a field populated on one
             -- query and silently absent on the other is the drift this repo
             -- keeps finding.
             pay_date      AS "payDate",
             currency_code AS "currencyCode",
             created_at    AS "createdAt",
             -- Review PR 12.7. Selected on both period queries, because
             -- PeriodRowSchema is shared and a field present on one and absent
             -- on the other is the drift this repo keeps finding.
             "runKind"
      FROM valid_periods
      ORDER BY period_end
    `),
    ctx.db.execute(sql`
      WITH ${prevCte}
      SELECT p.id,
             COUNT(r.id)::int AS headcount,
             COALESCE(SUM(r.gross_salary), 0)::numeric AS gross,
             COALESCE(SUM(r.net_salary), 0)::numeric AS net,
             SUM(r.fte)::numeric AS "fteTotal"
      FROM valid_periods p
      LEFT JOIN snaps r ON r.payroll_period_id = p.id
      GROUP BY p.id
    `),
    ctx.db.execute(sql`
      WITH ${prevCte}
      SELECT p.id, x.key,
             COALESCE(SUM((x.value #>> '{}')::numeric), 0) AS total,
             COUNT(*) FILTER (WHERE (x.value #>> '{}')::numeric < 0)::int AS "negRows",
             COUNT(*) FILTER (WHERE (x.value #>> '{}')::numeric > 0)::int AS "posRows"
      FROM valid_periods p
      JOIN snaps r ON r.payroll_period_id = p.id
      CROSS JOIN LATERAL jsonb_each(r.components) x
      WHERE ${numericComponentFilter}
      GROUP BY p.id, x.key
    `),
    // Only the LAST prior-year period's roster is needed, for joiners/leavers
    // across the year boundary — not every snapshot of last year.
    ctx.db.execute(sql`
      WITH ${prevCte},
      last_period AS (SELECT id FROM valid_periods ORDER BY period_end DESC LIMIT 1)
      SELECT lp.id, r.employee_external_id AS "employeeExternalId"
      FROM last_period lp
      JOIN snaps r ON r.payroll_period_id = lp.id
    `),
    /**
     * The budget and its phasing, in the batch that is already going
     * (review PR 8.3), so the to-date position costs no round trip. Two
     * tables in one statement rather than two queries: `annual.getSummary`
     * is asserted at exactly two batched requests and a new one would fail
     * that test rather than quietly cost a request.
     *
     * Aliased and parsed like every other raw query here — Postgres returns
     * the column name as written, so `row.camelCase` off a snake_case
     * column is `undefined` with nothing to catch it.
     */
    ctx.db.execute(sql`
      SELECT b.amount       AS "amount",
             b.basis        AS "basis",
             b.phasing_mode AS "mode",
             COALESCE(
               (SELECT json_agg(json_build_object('month', ph.month, 'amount', ph.amount)
                                ORDER BY ph.month)
                  FROM annual_budget_phasing ph
                 WHERE ph.budget_id = b.id),
               '[]'::json
             )             AS "phasing"
      FROM annual_budgets b
      WHERE b.company_id = ${companyId}
        AND b.year = ${input.year}
        AND b.currency = ${currency}
    `),
  ]);

  const periods = assemblePeriods(
    parseRows(PeriodRowSchema, periodRes.rows, "period"),
    parseRows(HeadcountRowSchema, headcountRes.rows, "headcount"),
    parseRows(ComponentRowSchema, componentRes.rows, "component"),
    parseRows(EmployeeRowSchema, employeeRes.rows, "employee"),
  );

  const departmentInputs = assembleDepartments(
    parseRows(DepartmentTotalsRowSchema, deptTotalRes.rows, "department total"),
    parseRows(DepartmentHeadcountRowSchema, deptHeadcountRes.rows, "department headcount"),
  );

  const prevPeriods = assemblePeriods(
    parseRows(PeriodRowSchema, prevPeriodRes.rows, "previous period"),
    parseRows(HeadcountRowSchema, prevHeadcountRes.rows, "previous headcount"),
    parseRows(ComponentRowSchema, prevComponentRes.rows, "previous component"),
    [],
  );

  const prevLastIds = parseRows(RosterRowSchema, prevLastEmployeeRes.rows, "previous roster").map(
    (r) => r.employeeExternalId,
  );

  const summary = computeSummary({
    year: input.year,
    periodType,
    currency,
    allPeriodTypes,
    allCurrencies,
    periods,
    forecastMethod: input.forecastMethod,
    previousYear: prevPeriods.length > 0 ? { periods: prevPeriods } : undefined,
    previousYearLastEmployeeIds: prevLastIds.length > 0 ? prevLastIds : undefined,
    savedCategories,
    departments: departmentInputs,
    fiscalStartMonth,
    statutoryYearBasis,
    budget: budgetFor(budgetRes.rows),
  });

  return {
    summary,
    periodType,
    currency,
    allPeriodTypes,
    allCurrencies,
    companyName: companyRow?.name,
    /**
     * Normalised here rather than at each reader: the write path validates, so
     * an out-of-range value can only come from a direct SQL edit, and the right
     * answer to one of those is the nearest sensible minimum — never a crash on
     * the dashboard, and never a silent fall back to no suppression at all.
     */
    minGroupSize: normaliseMinGroupSize(
      companySettings.minGroupSize ?? DEFAULT_MIN_GROUP_SIZE,
    ),
  };
}

/**
 * The words, from `lib/constants.ts` (review PR 14.5).
 *
 * They used to be defined here and nowhere else, unexported, which is why the
 * annual workbook wrote the raw `run_rate` into a cell a finance manager quotes
 * from. One definition, read by the commentary and the workbook both.
 */
const METHOD_LABELS: Record<ForecastMethod, string> = FORECAST_METHOD_LABELS as Record<
  ForecastMethod,
  string
>;

/**
 * Build the model payload from an already-computed summary (step 23).
 *
 * Two fixes over v1 (finding C11): absence *day counts* were being sent in the
 * money categories list, so the model described days as currency; and the top 10
 * was an unsorted slice of an object's keys, so which categories reached the
 * model depended on insertion order.
 */
/** One component's share of gross, as a percentage. Null on a zero gross. */
function shareOfGross(amount: number, gross: number): number | null {
  if (gross <= 0) return null;
  return Math.round((amount / gross) * 10_000) / 100;
}

export function buildInsightPayload(
  summary: AnnualSummary,
  companyName?: string,
): AnnualInsightPayload {
  const round = (v: number) => Math.round(v * 100) / 100;
  const byCategory = summary.categories.byCategory;

  const moneyCategories = MONEY_CATEGORIES.map((category) => ({
    category,
    total: round(byCategory[category] ?? 0),
  }))
    .filter((c) => c.total !== 0)
    .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
    .slice(0, 10);

  return {
    year: summary.year,
    periodType: summary.periodType,
    currency: summary.currency,
    companyName,
    coverage: {
      uploaded: summary.coverage.uploaded,
      expected: summary.coverage.expected,
      missingLabels: summary.missingLabels,
    },
    // The periods the engine filled in for itself, named so the text can say
    // they are inside every total rather than denying that they exist.
    estimatedPeriods: summary.periods
      .filter((row) => row.kind === "estimated")
      .map((row) => ({
        label: row.label,
        end: row.end,
        gross: round(row.gross),
        employerCost: round(row.employerCosts),
      })),
    totals: {
      grossToDate: round(summary.bridge.actual.gross),
      netToDate: round(summary.bridge.actual.net),
      employerCostToDate: round(summary.bridge.actual.totalEmploymentCost),
      headcountLatest:
        summary.periods.length > 0
          ? round(summary.periods[summary.periods.length - 1]!.headcount ?? 0)
          : 0,
      headcountAvgYtd: round(summary.avgHeadcountYtd),
    },
    forecast: {
      // A human-readable method name, not the raw `run_rate` enum, which the
      // model echoed verbatim into user-facing text.
      method: METHOD_LABELS[summary.forecastMethod],
      fullYearNet: round(summary.bridge.fullYear.net),
      fullYearGross: round(summary.bridge.fullYear.gross),
      fullYearEmployerCost: round(summary.bridge.fullYear.totalEmploymentCost),
    },
    // Review PR 8.6: the four figures PR 8.2 defined, so the written read
    // cannot call a health premium a tax the way the old bullet did.
    statutory: {
      incomeTax: round(byCategory.income_tax ?? 0),
      socialSecurityEmployee: round(byCategory.social_security_employee ?? 0),
      employerOnCost: round(summary.statutory.employerOnCostTotal),
      statutoryEmployer: round(summary.statutory.statutoryEmployerTotal),
      taxesAndSocialSecurity: round(summary.statutory.taxesAndSocialSecurity),
      benefitsAndRetirementEmployer: round(summary.statutory.benefitsAndRetirementEmployer),
    },
    categories: moneyCategories,
    departments: summary.departments
      .slice(0, 8)
      .map((d) => ({ department: d.department, total: round(d.actual) })),
    mix: {
      fixed: round(summary.mix.fixed),
      variable: round(summary.mix.variable),
      overtime: round(byCategory.overtime ?? 0),
      // Divided here, where the gross is, so no sentence has to.
      variableSharePct: shareOfGross(summary.mix.variable, summary.bridge.actual.gross),
      fixedSharePct: shareOfGross(summary.mix.fixed, summary.bridge.actual.gross),
    },
    yoy: {
      changePctGross: summary.yoy.changePct.gross,
      changePctNet: summary.yoy.changePct.net,
      likeForLikePeriods: summary.yoy.available ? summary.yoy.comparablePeriods : null,
    },
    budget: summary.budget
      ? {
          amount: round(summary.budget.amount),
          basis: summary.budget.basis,
          toDate: round(summary.budget.toDate),
          elapsedActual: round(summary.budget.elapsedActual),
          varianceToDate: round(summary.budget.varianceToDate),
          varianceToDatePct: summary.budget.varianceToDatePct,
          varianceFullYear: round(summary.budget.varianceFullYear),
          varianceFullYearPct: summary.budget.varianceFullYearPct,
        }
      : null,
    assumptions: summary.assumptions,
    oneOffsExcluded: {
      total: round(summary.oneOffsExcluded.total),
      byKey: summary.oneOffsExcluded.byKey.map((o) => ({ key: o.key, amount: round(o.amount) })),
    },
  };
}

/**
 * The money style for the written read (review PR 8.6).
 *
 * `@saas/ai` is pure and has no house style of its own, so the app passes
 * `formatMoney` in — the same function the cards beside the bullets use, so
 * the text cannot drift to "$2,368,178" while the panel says "USD 2,428,496.00".
 */
const INSIGHT_TEXT_OPTIONS = { formatMoney } as const;

function insightCacheKey(payload: AnnualInsightPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// v2 since review PR 8.6 reworked the system prompt: the house money style,
// the split employer costs, the estimated periods and the budget. The cache is
// keyed on the data hash, so a v1 row is still served — the column is what
// records which prompt wrote each one.
const PROMPT_VERSION = "v2";

/** How many cache rows to keep per company and year (step 29, finding B5). */
const INSIGHT_CACHE_KEEP = 20;

/**
 * Trim the insight cache to the newest rows for one company and year.
 *
 * The cache is keyed on a hash of the payload, so every data change and every
 * forecast method creates a new row and nothing ever removed the old ones — the
 * table grew without bound for the life of the company. Only the newest few are
 * ever read (a stale hash can never be requested again once the figures move),
 * so keeping 20 leaves ample room to switch methods back and forth while
 * bounding the table.
 */
async function pruneInsightCache(ctx: MemberContext, year: number): Promise<void> {
  await ctx.db.execute(sql`
    DELETE FROM annual_insight_caches
    WHERE company_id = ${ctx.companyId}
      AND year = ${year}
      AND id NOT IN (
        SELECT id FROM annual_insight_caches
        WHERE company_id = ${ctx.companyId} AND year = ${year}
        ORDER BY generated_at DESC, id DESC
        LIMIT ${INSIGHT_CACHE_KEEP}
      )
  `);
}

/** Company-level AI switch (step 41). Defaults to on when never set. */
async function isAiEnabledForCompany(ctx: MemberContext): Promise<boolean> {
  const company = await ctx.db.query.companies.findFirst({
    where: eq(companies.id, ctx.companyId),
    columns: { settings: true },
  });
  const settings = (company?.settings ?? {}) as { aiEnabled?: boolean };
  return settings.aiEnabled !== false;
}

async function writeAudit(
  ctx: MemberContext,
  entry: { entity: string; entityKey: string; oldValue: unknown; newValue: unknown },
) {
  await ctx.db.insert(annualAuditLog).values({
    companyId: ctx.companyId,
    userId: ctx.currentUser.id,
    entity: entry.entity,
    entityKey: entry.entityKey,
    oldValue: entry.oldValue ?? null,
    newValue: entry.newValue ?? null,
  });
}

export const annualRouter = router({
  // `getYears` was removed in step 21 (finding C17): it was never called, because
  // the annual page is a server component that queries the years itself.

  getSummary: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema.optional(),
        currency: z.string().length(3).optional(),
        forecastMethod: ForecastMethodSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { summary, minGroupSize } = await loadSummaryContext(ctx, input);
      /**
       * **The leavers table names individuals, so a viewer gets the counts.**
       *
       * Review PR 11.3 asks for the table for admins and managers, and counts
       * for everyone else. The redaction is here rather than inside
       * `buildSummaryContext` on purpose: that is memoised for 30 seconds per
       * inputs, so redacting inside it would serve whichever shape the first
       * caller in the window happened to need — an admin's names to a viewer,
       * or a viewer's blanks to an admin.
       *
       * `byType` and `tenure` are aggregates and stay: how many people left
       * and how long they had been there names nobody. A department with one
       * leaver does identify that person to a reader who knows the team — which
       * is what the small-group suppression below is for.
       */
      /**
       * `smallGroupNote` is on **both** branches, null here. A procedure whose
       * two returns differ in shape gives the client a union, and every reader
       * of the department table would have to narrow it before touching any
       * field — so one shape, with the note empty where nothing was merged.
       */
      if (canReadPayDetail(ctx.currentUser.role)) return { ...summary, smallGroupNote: null };

      /**
       * **Small-group suppression** (review PR 13).
       *
       * AU Management is an average headcount of 1 and AUD 254,576.04, which is
       * the General Manager's pay; US Executive is 1 and USD 303,185.84, the
       * CEO's. A department table says "this department costs X", and for a
       * department of one that sentence is a salary stated as a company fact.
       *
       * **The joiners, leavers and turnover ride inside the merged row** —
       * `DepartmentView` carries them, and `mergeDepartmentViews` sums the
       * counts and recomputes the rate over the group. There is no separate
       * per-department flow series on `AnnualSummary` to suppress alongside it.
       */
      const { rows: departments, merged } = mergeDepartmentViews(
        summary.departments,
        minGroupSize,
      );
      return {
        ...summary,
        departments,
        smallGroupNote: merged
          ? {
              label: merged.label,
              departments: merged.departments.length,
              headcount: merged.headcount,
              belowMinimum: merged.belowMinimum,
              minGroupSize,
            }
          : null,
        attrition: {
          ...summary.attrition,
          leavers: summary.attrition.leavers.map((l) => ({
            ...l,
            employeeExternalId: "",
            employeeName: null,
            finalPay: 0,
            tenureMonths: null,
          })),
        },
      };
    }),

  /**
   * Step 24 (finding C13): amounts now come from the same valid-periods CTE as
   * the dashboard, scoped to the selected year and currency. v1 summed every
   * ready upload of the latest year in every currency, so a company with two
   * currencies saw inflated totals (38,000 where 28,000 was correct).
   */
  listComponentCategories: memberProcedure
    .input(
      z
        .object({
          year: z.number().int().min(2000).max(2100).optional(),
          currency: z.string().length(3).optional(),
          periodType: PeriodTypeSchema.optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const { companyId } = ctx;

      const yearRes = await ctx.db.execute(sql`
        SELECT MAX(EXTRACT(YEAR FROM period_end)::int) AS year
        FROM payroll_periods
        WHERE company_id = ${companyId} AND status = 'ready'
      `);
      const latestYear =
        parseRows(z.object({ year: IntLike.nullable() }), yearRes.rows, "latest year")[0]?.year ??
        null;

      const year = input?.year ?? latestYear;
      if (year === null) {
        return { latestYear: null, year: null, currency: null, categories: [] };
      }

      const [setupRes, savedRows, companyRows] = await ctx.db.batch([
        ctx.db.execute(sql`
          SELECT period_type   AS "periodType",
                 currency_code AS "currencyCode",
                 period_end    AS "periodEnd"
          FROM payroll_periods
          WHERE company_id = ${companyId} AND status = 'ready'
            AND period_end >= ${`${year}-01-01`}::date
            AND period_end < ${`${year + 2}-01-01`}::date
        `),
        ctx.db
          .select()
          .from(componentCategories)
          .where(eq(componentCategories.companyId, companyId)),
        // `currencyCode` rides along in the same batch, for the fiscal default
        // below: it costs no round trip and the alternative is a second query.
        ctx.db
          .select({ settings: companies.settings, currencyCode: companies.currencyCode })
          .from(companies)
          .where(eq(companies.id, companyId)),
      ]);

      const settings = (companyRows[0]?.settings ?? {}) as { fiscalStartMonth?: number };
      const fiscalStartMonth = resolveFiscalStartMonth(settings.fiscalStartMonth, companyRows[0]);
      const setups = parseRows(SetupRowSchema, setupRes.rows, "setup").filter(
        (r) => fiscalYearOf(r.periodEnd, fiscalStartMonth) === year,
      );
      const periodType =
        input?.periodType ?? (setups[0]?.periodType as PeriodType | undefined) ?? "monthly";
      const currency = input?.currency?.toUpperCase() ?? setups[0]?.currencyCode ?? "USD";

      const cte = validPeriodsCte(companyId, periodType, currency, year, fiscalStartMonth);
      const [keysRes, amountRes] = await ctx.db.batch([
        ctx.db.execute(sql`
          WITH ${cte}
          SELECT DISTINCT x.key
          FROM snaps r
          CROSS JOIN LATERAL jsonb_each(r.components) x
        `),
        ctx.db.execute(sql`
          WITH ${cte}
          SELECT x.key, SUM((x.value #>> '{}')::numeric) AS total
          FROM snaps r
          CROSS JOIN LATERAL jsonb_each(r.components) x
          WHERE ${numericComponentFilter}
          GROUP BY x.key
        `),
      ]);

      const saved = new Map(savedRows.map((s) => [s.componentKey, s]));
      const keys = parseRows(z.object({ key: z.string() }), keysRes.rows, "component key").map(
        (r) => r.key,
      );
      const amounts = new Map(
        parseRows(
          z.object({ key: z.string(), total: Numeric }),
          amountRes.rows,
          "component amount",
        ).map((r) => [r.key, r.total] as const),
      );

      return {
        latestYear,
        year,
        currency,
        categories: keys.map((key) => {
          const savedRow = saved.get(key);
          const auto = classifyComponentWithReason(key);
          return {
            componentKey: key,
            category: (savedRow?.category as Category | undefined) ?? auto.category,
            source: savedRow ? ("saved" as const) : ("auto" as const),
            // The rule that fired, so the category manager can explain itself
            // instead of leaving the user to guess (step 40).
            autoRule: auto.rule,
            autoCategory: auto.category,
            amountToDate: amounts.get(key) ?? 0,
          };
        }),
      };
    }),

  /**
   * Step 24 (finding C14): one bulk upsert.
   *
   * v1 exposed a single-key `setComponentCategory` that read-then-inserted (a
   * race, despite the unique constraint being available for an upsert) and never
   * moved `updated_at`. The dialog called it once per key, so categorising 20
   * components sent 20 sequential requests.
   */
  setComponentCategories: editorProcedure
    .input(
      z.object({
        entries: z
          .array(
            z.object({
              componentKey: z.string().min(1).max(200),
              category: CategoryEnum,
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { companyId } = ctx;

      const existing = await ctx.db
        .select()
        .from(componentCategories)
        .where(eq(componentCategories.companyId, companyId));
      const before = new Map(existing.map((e) => [e.componentKey, e.category]));

      const now = new Date();
      await ctx.db
        .insert(componentCategories)
        .values(
          input.entries.map((e) => ({
            companyId,
            componentKey: e.componentKey,
            category: e.category,
            updatedBy: ctx.currentUser.id,
            updatedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [componentCategories.companyId, componentCategories.componentKey],
          set: {
            category: sql`excluded.category`,
            updatedBy: sql`excluded.updated_by`,
            updatedAt: now,
          },
        });

      const changed = input.entries.filter((e) => before.get(e.componentKey) !== e.category);
      if (changed.length > 0) {
        await ctx.db.insert(annualAuditLog).values(
          changed.map((e) => ({
            companyId,
            userId: ctx.currentUser.id,
            entity: "component_category",
            entityKey: e.componentKey,
            oldValue: { category: before.get(e.componentKey) ?? null },
            newValue: { category: e.category },
          })),
        );
      }

      return { updated: input.entries.length, changed: changed.length };
    }),

  /** Drop a saved override so the component falls back to the classifier. */
  resetComponentCategory: editorProcedure
    .input(z.object({ componentKey: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const [removed] = await ctx.db
        .delete(componentCategories)
        .where(
          and(
            eq(componentCategories.companyId, ctx.companyId),
            eq(componentCategories.componentKey, input.componentKey),
          ),
        )
        .returning();

      if (removed) {
        await writeAudit(ctx, {
          entity: "component_category",
          entityKey: input.componentKey,
          oldValue: { category: removed.category },
          newValue: null,
        });
      }

      return {
        componentKey: input.componentKey,
        category: classifyComponentWithReason(input.componentKey).category,
      };
    }),

  /**
   * **The superannuation compliance panel** (review PR 5.8).
   *
   * Reads the checks `ingest` stored, for one fiscal year. Its own procedure
   * rather than part of `getSummary`, because that one is asserted at exactly
   * two batched round trips and a third would fail the test rather than
   * quietly cost a request — and because this is a different question with a
   * different cadence: it changes when a period lands, not when somebody
   * changes the year selector.
   *
   * A `memberProcedure`. It names employees, which is the same exposure
   * `comparisons.getById` already has for every signed-in member — the
   * decision of 5 December 2026, which `CLAUDE.md` records. A viewer who can
   * see the annual dashboard can see which employees the register shows short
   * of 12%, which is the whole point of a compliance panel.
   *
   * **Three facts, kept apart.** The certain shortfall; what rests on whether
   * leave loading counts towards qualifying earnings, which the ATO's draft
   * guidance has not finalised; and the periods that have no stored check at
   * all, which is every period uploaded before migration 0015. Reporting a
   * clean position for an unchecked year would be a clean bill of health
   * nobody earned.
   */
  getSuperCompliance: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        currency: CurrencyCodeSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const [companyRow] = await ctx.db
        .select({ settings: companies.settings, currencyCode: companies.currencyCode })
        .from(companies)
        .where(eq(companies.id, ctx.companyId));

      const settings = (companyRow?.settings ?? {}) as { fiscalStartMonth?: number };
      // The country lives in `settings`, and `countryOfSettings` is the one
      // reader of it — so an Australian company whose year starts in July gets
      // a July year here without a second rule for it (review PR 5.1).
      const fiscalStartMonth = resolveFiscalStartMonth(settings.fiscalStartMonth, {
        country: countryOfSettings(companyRow?.settings),
        currencyCode: companyRow?.currencyCode ?? null,
      });
      // The year boundary comes from `fiscal.ts`, like every other year rule.
      const interval = fiscalYearInterval(input.year, fiscalStartMonth);
      const scope = {
        companyId: ctx.companyId,
        from: interval.start,
        to: interval.end,
        currencyCode: input.currency?.toUpperCase(),
      };

      const [report, unchecked] = await Promise.all([
        readSuperCompliance(ctx.db, scope),
        countPeriodsWithoutCheck(ctx.db, scope),
      ]);

      return {
        ...report,
        year: input.year,
        fiscalStartMonth,
        from: interval.start,
        to: interval.end,
        currency: input.currency?.toUpperCase() ?? companyRow?.currencyCode ?? "USD",
        /**
         * Periods in range with no stored check. Not zero-shortfall: a period
         * uploaded before 0015 was never checked, and saying nothing about it
         * is the only honest answer. Re-uploading it fills it in.
         */
        uncheckedPeriods: unchecked,
      };
    }),

  /**
   * **"Exceptions this year"** (review PR 9.3 item 4).
   *
   * A `payDetailProcedure`, and the one place in this router where that is the
   * stricter choice rather than the matching one: the table names individuals
   * and puts a figure on each, which is reading an individual's pay detail. The
   * super panel beside it is a `memberProcedure` because a compliance position
   * is the company's; a list of who was overpaid and by how much is not.
   *
   * It costs its own round trips — the scope batch, one snapshot read, the
   * super pair, and at most one `readUsYearToDate` per tax year in range — and
   * is deliberately outside `getSummary`, which `annual-router.test.ts` pins at
   * exactly two. Folding it in would fail that assertion rather than quietly
   * cost four requests on every dashboard view.
   *
   * The scope comes from the **Employee File's** resolver, not the annual
   * engine's, because the figures come from the Employee File's engine: one
   * answer about which periods, which cadence and which currency, so the year
   * table and a person's own file cannot disagree about a finding.
   */
  getExceptions: payDetailProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        currency: CurrencyCodeSchema.optional(),
        periodType: PeriodTypeSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const scope = await resolveEmployeeFileScope(ctx, {
        year: input.year,
        range: "full_year",
        currency: input.currency,
        periodType: input.periodType,
      });
      const exceptions = await readAnnualExceptions(ctx, scope);
      return {
        ...exceptions,
        year: scope.fiscalYear,
        label: scope.label,
        currency: scope.currency,
        periodType: scope.periodType,
        /** Slots of the year with no upload. Every total is a floor without them. */
        slotsWithoutUpload: scope.expected.length - scope.coveredSlotIndexes.length,
      };
    }),

  getBudget: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        currency: CurrencyCodeSchema,
      }),
    )
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.query.annualBudgets.findFirst({
        where: and(
          eq(annualBudgets.companyId, ctx.companyId),
          eq(annualBudgets.year, input.year),
          eq(annualBudgets.currency, input.currency),
        ),
      });
      if (!row)
        return {
          amount: null,
          basis: "gross" as const,
          mode: "pay_periods" as const,
          phasing: [],
        };

      const phasing = await ctx.db
        .select()
        .from(annualBudgetPhasing)
        .where(eq(annualBudgetPhasing.budgetId, row.id));

      return {
        amount: Number(row.amount),
        basis: row.basis as z.infer<typeof BudgetBasisSchema>,
        mode: row.phasingMode as z.infer<typeof BudgetPhasingModeSchema>,
        phasing: phasing
          .map((p) => ({ month: p.month, amount: Number(p.amount) }))
          .sort((a, b) => a.month - b.month),
      };
    }),

  /**
   * Step 25 (findings C15, B4): the currency is upper-cased and ISO-checked, the
   * amount column is wide enough for an LBP-scale budget, and the budget carries
   * a basis plus optional monthly phasing.
   */
  setBudget: editorProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        currency: CurrencyCodeSchema,
        // 1e18 stays inside numeric(20,2); an LBP annual payroll is ~1.2e12.
        amount: z.number().finite().min(0).max(1e18).nullable(),
        basis: BudgetBasisSchema.default("gross"),
        mode: BudgetPhasingModeSchema.default("pay_periods"),
        phasing: z
          .array(
            z.object({
              month: z.number().int().min(1).max(12),
              amount: z.number().finite().min(0).max(1e18),
            }),
          )
          .max(12)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { companyId } = ctx;
      const where = and(
        eq(annualBudgets.companyId, companyId),
        eq(annualBudgets.year, input.year),
        eq(annualBudgets.currency, input.currency),
      );

      const previous = await ctx.db.query.annualBudgets.findFirst({ where });

      if (input.amount === null) {
        await ctx.db.delete(annualBudgets).where(where);
        if (previous) {
          await writeAudit(ctx, {
            entity: "annual_budget",
            entityKey: `${input.year}:${input.currency}`,
            oldValue: { amount: Number(previous.amount), basis: previous.basis },
            newValue: null,
          });
        }
        /**
         * The memo keys on the procedure's inputs, not on the budget, so a
         * budget change is invisible to `getSummary` for up to thirty
         * seconds unless it is dropped — the same reason
         * `writeFiscalStartMonth` clears it. Since review PR 8.3 the summary
         * carries the budget's own to-date position, so a stale entry now
         * shows a figure the company has just changed.
         */
        summaryMemo.clear();
        return { amount: null, basis: input.basis, mode: input.mode, phasing: [] };
      }

      const amount = input.amount.toFixed(2);
      const [saved] = await ctx.db
        .insert(annualBudgets)
        .values({
          companyId,
          year: input.year,
          currency: input.currency,
          amount,
          basis: input.basis,
          phasingMode: input.mode,
        })
        .onConflictDoUpdate({
          target: [annualBudgets.companyId, annualBudgets.year, annualBudgets.currency],
          set: {
            amount,
            basis: input.basis,
            phasingMode: input.mode,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (!saved) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

      if (input.phasing) {
        await ctx.db.delete(annualBudgetPhasing).where(eq(annualBudgetPhasing.budgetId, saved.id));
        if (input.phasing.length > 0) {
          await ctx.db.insert(annualBudgetPhasing).values(
            input.phasing.map((p) => ({
              budgetId: saved.id,
              month: p.month,
              amount: p.amount.toFixed(2),
            })),
          );
        }
      }

      await writeAudit(ctx, {
        entity: "annual_budget",
        entityKey: `${input.year}:${input.currency}`,
        oldValue: previous ? { amount: Number(previous.amount), basis: previous.basis } : null,
        newValue: { amount: input.amount, basis: input.basis },
      });

      // As above: the summary now carries the budget, so the memo must go.
      summaryMemo.clear();

      return {
        amount: input.amount,
        basis: input.basis,
        mode: input.mode,
        phasing: input.phasing ?? [],
      };
    }),

  /**
   * Step 23 (finding A3): a cache READ only.
   *
   * This was a query that called the model and wrote the cache. React Query
   * refetches queries on mount and on window focus, so simply alt-tabbing back to
   * the dashboard spent tokens. It is now side-effect free; generation is the
   * mutation below.
   */
  /** Step 42: the workbook, built from the same summary the page renders. */
  exportWorkbook: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema.optional(),
        currency: z.string().length(3).optional(),
        forecastMethod: ForecastMethodSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { summary, companyName, minGroupSize } = await loadSummaryContext(ctx, input);
      /**
       * **Small-group suppression reaches the export too** (review PR 13), and
       * this is the strongest case for it: the workbook leaves the product. A
       * spreadsheet row reading "Executive · 1 · USD 303,185.84" is the CEO's
       * salary in a file that can be mailed on, and this procedure is a
       * `memberProcedure`, so a viewer may produce it.
       *
       * Suppressed **here rather than inside `buildAnnualWorkbook`** so there is
       * one rule and one place it is decided — a workbook that applied its own
       * would be a second answer to "is this group too small", which is exactly
       * how five places came to match periods to slots by hand.
       */
      const exported = canReadPayDetail(ctx.currentUser.role)
        ? summary
        : { ...summary, departments: mergeDepartmentViews(summary.departments, minGroupSize).rows };
      const base64 = buildAnnualWorkbook(exported, {
        companyName: companyName ?? "Company",
        generatedAt: new Date(),
        /**
         * Review PR 14.5: the person, not their UUID. `users.name` can be a
         * placeholder on an invited account that has not signed in, so the
         * email is the fallback and "Unknown" the last resort — an honest
         * blank beats an identifier that means nothing to the reader.
         */
        generatedBy: ctx.currentUser.name?.trim() || ctx.currentUser.email || "Unknown",
      });
      const safeName = (companyName ?? "company").replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
      return {
        filename: `${safeName}-annual-${summary.year}-${summary.currency}.xlsx`,
        base64,
        sheets: annualWorkbookSheets(exported),
      };
    }),

  /**
   * Step 44: the periods behind one bar or department.
   *
   * Available to any member — these are the same aggregates already on the page,
   * just filtered. Employee-level rows are a separate, admin-only procedure.
   */
  drillDown: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema.optional(),
        currency: z.string().length(3).optional(),
        forecastMethod: ForecastMethodSchema.optional(),
        department: z.string().max(200).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { summary, minGroupSize } = await loadSummaryContext(ctx, input);

      if (!input.department) {
        return {
          scope: "year" as const,
          department: null,
          periods: summary.periods,
          total: summary.bridge.fullYear.totalEmploymentCost,
        };
      }

      /**
       * **Review PR 13: the drill-down is the back door, and it takes a name.**
       *
       * This procedure finds a department by the name in the input, so
       * suppressing the table on `getSummary` while leaving this open would be
       * theatre — a viewer who knows a department is called "Management" asks
       * for it here and reads AUD 254,576.04 anyway. The lookup therefore runs
       * against **the same suppressed list** the caller's own table was built
       * from, which has two consequences, both wanted:
       *
       * - Asking for a merged member returns `NOT_FOUND`, the refusal this
       *   procedure already has for an unknown department. It does not say "you
       *   may not", because that would confirm the department exists and how
       *   many people are in it, which is the fact being withheld.
       * - Asking for "Other (small teams)" returns the merged row, so the
       *   group a viewer *can* see is still drillable to its periods.
       */
      const visible = canReadPayDetail(ctx.currentUser.role)
        ? summary.departments
        : mergeDepartmentViews(summary.departments, minGroupSize).rows;

      const dept = visible.find((d) => d.department === input.department);
      if (!dept) throw new TRPCError({ code: "NOT_FOUND", message: "Department not found" });

      return {
        scope: "department" as const,
        department: dept,
        periods: summary.periods,
        total: dept.fullYear,
      };
    }),

  /**
   * Step 44: employee rows, admins only.
   *
   * This is the only place the annual feature exposes individual pay, so it is
   * gated on the admin role rather than the editor roles — a manager can change
   * company settings without being able to read every salary.
   */
  /**
   * Admin and manager (step A2 of docs/EMPLOYEE_FILE_PLAN.md).
   *
   * Was `adminProcedure`. Leaving it there would reproduce the Employee File's
   * seam one screen over, for the same data: a manager who may read a full year
   * of one person's gross, net and every component cannot sensibly be refused a
   * drill-down showing a subset of it.
   */
  drillDownEmployees: payDetailProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema,
        currency: CurrencyCodeSchema,
        department: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
    )
    .query(async ({ ctx, input }) => {
      /**
       * **The fiscal start month, which this query used to omit** (PR 6.5).
       *
       * `validPeriodsCte` defaults it to January, so an Australian company on a
       * July year had its drill-down read the *calendar* year while the dialog
       * header above it showed the fiscal-year figure. On
       * `samples/au-construction-fy2027` that listed 49 employees with at most
       * six periods each and AUD 2,554,293.38 against a year of AUD
       * 5,279,764.71 — every 2027 joiner missing, under a heading stating the
       * full-year total.
       *
       * It comes off `ctx.companySettings`, which the member middleware already
       * resolved in the same join that found the user, so reading it here costs
       * no query.
       *
       * Resolved from the **currency** proxy alone, which is exactly what
       * `buildSummaryContext` above does — so the drill-down and the summary
       * cannot land on different years. That the jurisdiction should be read
       * from `settings.country` instead is a separate finding (PR 5.1) and
       * fixing it here only would reintroduce the disagreement this removes.
       */
      const fiscalStartMonth = resolveFiscalStartMonth(
        (ctx.companySettings as { fiscalStartMonth?: number }).fiscalStartMonth,
        { currencyCode: input.currency },
      );

      const cte = validPeriodsCte(
        ctx.companyId,
        input.periodType,
        input.currency,
        input.year,
        fiscalStartMonth,
      );
      const res = await ctx.db.execute(sql`
        WITH ${cte}
        SELECT r.employee_external_id AS "employeeExternalId",
               -- The **latest** name and department, not MAX(), which is the
               -- alphabetical maximum: "Zoe Adams" beat "Zoe Zhang" whichever
               -- came last, and CLAUDE.md warns against copying annual.ts's own
               -- MAX(employee_name) for exactly this reason.
               (array_agg(r.employee_name ORDER BY p.period_end DESC, r.created_at DESC))[1]
                 AS "employeeName",
               (array_agg(COALESCE(r.department, 'Unassigned')
                          ORDER BY p.period_end DESC, r.created_at DESC))[1]
                 AS department,
               COUNT(*)::int          AS "periodCount",
               COALESCE(SUM(r.gross_salary), 0)::numeric AS gross,
               COALESCE(SUM(r.net_salary), 0)::numeric   AS net
        FROM valid_periods p
        JOIN snaps r ON r.payroll_period_id = p.id
        ${
          input.department
            ? sql`WHERE EXISTS (
                    SELECT 1 FROM snaps d
                    JOIN valid_periods dp ON dp.id = d.payroll_period_id
                    WHERE d.employee_external_id = r.employee_external_id
                      AND COALESCE(d.department, 'Unassigned') = ${input.department}
                  )`
            : sql``
        }
        -- **Grouped by employee only.** Grouping by department as well split a
        -- transferred employee into two rows, so one person appeared twice and
        -- the rows no longer summed to the year.
        GROUP BY r.employee_external_id
        ORDER BY 5 DESC
        LIMIT ${input.limit}
      `);

      return {
        employees: parseRows(
          z.object({
            employeeExternalId: z.string(),
            employeeName: z.string().nullable(),
            department: z.string(),
            periodCount: IntLike,
            gross: Numeric,
            net: Numeric,
          }),
          res.rows,
          "employee drill-down",
        ),
      };
    }),

  /**
   * Step 46: who changed which category or budget, and when.
   *
   * Company-wide settings are editable by any admin or manager, so a change that
   * moves money between buckets has to be attributable after the fact.
   */
  auditTrail: memberProcedure
    .input(
      z.object({
        limit: z.number().int().min(1).max(200).default(50),
        entity: z.enum(["component_category", "annual_budget"]).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const res = await ctx.db.execute(sql`
        SELECT a.id,
               a.entity,
               a.entity_key  AS "entityKey",
               a.old_value   AS "oldValue",
               a.new_value   AS "newValue",
               a.created_at  AS "createdAt",
               u.name        AS "userName",
               u.email       AS "userEmail"
        FROM annual_audit_log a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE a.company_id = ${ctx.companyId}
          ${input.entity ? sql`AND a.entity = ${input.entity}` : sql``}
        ORDER BY a.created_at DESC
        LIMIT ${input.limit}
      `);

      return {
        entries: parseRows(
          z.object({
            id: z.string(),
            entity: z.string(),
            entityKey: z.string(),
            oldValue: z.unknown().nullable(),
            newValue: z.unknown().nullable(),
            createdAt: z.union([z.string(), z.date()]).transform(toIsoTimestamp),
            userName: z.string().nullable(),
            userEmail: z.string().nullable(),
          }),
          res.rows,
          "audit entry",
        ),
      };
    }),

  /**
   * Step 45: the company's fiscal-year start month.
   *
   * **One statement.** This read `companies.settings`, spread the month into
   * the object and wrote the whole thing back, which drops a concurrent write
   * to any *other* key of that column — `aiEnabled` below, the connectors, the
   * Stripe state — because the object it writes back is the one it read before
   * the other UPDATE ran. `mergeCompanySettings` does it as a `jsonb ||` under
   * the row lock instead, and the lookup goes with the read: two round trips
   * rather than three.
   */
  setFiscalStartMonth: editorProcedure
    .input(z.object({ month: FiscalStartMonthSchema }))
    .mutation(({ ctx, input }) => writeFiscalStartMonth(ctx.db, ctx.companyId, input.month)),

  /**
   * **Which date decides the tax year for statutory limits** (review PR 10
   * item 4).
   *
   * `period_end` is the default and every company's behaviour today;
   * `pay_date` is `COALESCE(pay_date, period_end)`, which US wage bases and
   * W-2s go by — the 2026 Social Security maximum applies to wages *paid* in
   * 2026, so a December register paid in January belongs to the next tax year.
   *
   * An `editorProcedure`, like the fiscal start month: it moves which year a
   * register's wages are measured against a maximum in, which is a
   * company-wide setting and not a per-reader preference. And like that one it
   * goes through `mergeCompanySettings` — a `jsonb ||` inside the UPDATE — so
   * it cannot drop a concurrent write to another key of
   * `companies.settings`, billing state included, and it clears the summary
   * memo, which carries the stated basis.
   *
   * **Two things it does not move, both deliberate.** The annual dashboard's
   * own year stays on the period end — `server/statutory-year.ts` has the
   * probe showing that selecting by pay date loses the boundary register rather
   * than moving it, because the slot calendar places a period by its own dates.
   * And the Payday Super check keeps its own period-end window
   * (`server/payday-super.ts`): it is Australian-only and Australian reporting
   * goes by the period end.
   */
  setStatutoryYearBasis: editorProcedure
    .input(z.object({ basis: z.enum(["period_end", "pay_date"]) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(companies)
        .set({
          settings: mergeCompanySettings({ statutoryYearBasis: input.basis }),
          updatedAt: new Date(),
        })
        .where(eq(companies.id, ctx.companyId));
      summaryMemo.clear();
      return { basis: input.basis };
    }),

  /**
   * Step 41: a company-level switch that turns AI off entirely.
   *
   * Stored on `companies.settings`, so an organization that does not want its
   * payroll aggregates sent to a model can say so once rather than relying on
   * nobody pressing Generate.
   *
   * Merged in the UPDATE for the reason above it: a read-modify-write of a
   * shared column loses whatever was written to another of its keys in the
   * meantime, and switching AI off is the one write here that an organization
   * would most want to be sure of.
   */
  setAiEnabled: editorProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(companies)
        .set({
          settings: mergeCompanySettings({ aiEnabled: input.enabled }),
          updatedAt: new Date(),
        })
        .where(eq(companies.id, ctx.companyId));
      return { enabled: input.enabled };
    }),

  getInsights: memberProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema.optional(),
        currency: z.string().length(3).optional(),
        forecastMethod: ForecastMethodSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { summary, companyName } = await loadSummaryContext(ctx, input);
      const aiEnabled = await isAiEnabledForCompany(ctx);
      const payload = buildInsightPayload(summary, companyName);
      const dataHash = insightCacheKey(payload);
      const method = input.forecastMethod ?? summary.forecastMethod;

      const cached = await ctx.db.query.annualInsightCaches.findFirst({
        where: and(
          eq(annualInsightCaches.companyId, ctx.companyId),
          eq(annualInsightCaches.forecastMethod, method),
          eq(annualInsightCaches.dataHash, dataHash),
        ),
        orderBy: [desc(annualInsightCaches.generatedAt)],
      });

      /**
       * **No model text, so write it from the figures** (review PR 8.6).
       *
       * This returned an empty list, and the only thing that could fill the
       * cache was `generateInsights` — an editor-gated mutation behind a
       * button disabled whenever `isAiAvailable` is false. So every company
       * without an Anthropic key saw "Insights need an Anthropic API key"
       * and never a sentence, while `ruleBasedInsights` sat in `@saas/ai`
       * needing nothing but this payload.
       *
       * Computed, not cached: it is deterministic in the payload and the
       * payload is already in hand, so a cache row would only be another
       * thing to invalidate. A query must not write in any case.
       */
      if (!cached) {
        return {
          bullets: ruleBasedInsights(payload, INSIGHT_TEXT_OPTIONS),
          generatedAt: null,
          model: null as string | null,
          source: "rules" as "ai" | "rules",
          promptVersion: null,
          stale: true,
          canGenerate: isAiAvailable && aiEnabled,
          aiEnabled,
        };
      }

      return {
        bullets: Array.isArray(cached.bullets) ? (cached.bullets as string[]) : [],
        generatedAt: cached.generatedAt,
        model: cached.model || null,
        // The UI must not label rule-based text with a model name (finding U7).
        source: cached.source as "ai" | "rules",
        promptVersion: cached.promptVersion,
        stale: false,
        canGenerate: isAiAvailable && aiEnabled,
        aiEnabled,
      };
    }),

  /**
   * Step 23: generation is an editor-only, rate-limited mutation.
   *
   * A failure is never cached, so a transient model error cannot be served for an
   * hour as though it were an answer (finding A2).
   */
  generateInsights: editorProcedure
    .input(
      z.object({
        year: z.number().int().min(2000).max(2100),
        periodType: PeriodTypeSchema.optional(),
        currency: z.string().length(3).optional(),
        forecastMethod: ForecastMethodSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // The company-level switch is checked server-side, not only hidden in the
      // UI (step 41).
      const aiEnabled = await isAiEnabledForCompany(ctx);
      if (!aiEnabled) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "AI is switched off for this company.",
        });
      }

      const limit = await limitInsightGeneration(ctx.companyId);
      if (!limit.success) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: limit.reset
            ? `Insight generation is limited to 5 per hour. Try again after ${new Date(limit.reset).toISOString()}.`
            : "Insight generation is limited to 5 per hour.",
        });
      }

      const { summary, companyName } = await loadSummaryContext(ctx, input);
      const payload = buildInsightPayload(summary, companyName);
      const dataHash = insightCacheKey(payload);
      const method = input.forecastMethod ?? summary.forecastMethod;

      const result = await generateAnnualInsights(payload, INSIGHT_TEXT_OPTIONS);
      const source = result.source;
      const bullets = result.bullets;

      // Only a real model answer is cached under a model name. A rule-based
      // fallback is cached as such, so the UI can label it honestly.
      await ctx.db
        .insert(annualInsightCaches)
        .values({
          companyId: ctx.companyId,
          year: input.year,
          forecastMethod: method,
          dataHash,
          bullets,
          model: source === "ai" ? DEFAULT_MODEL : "",
          source,
          promptVersion: PROMPT_VERSION,
        })
        .onConflictDoUpdate({
          target: [
            annualInsightCaches.companyId,
            annualInsightCaches.forecastMethod,
            annualInsightCaches.dataHash,
          ],
          set: {
            bullets,
            model: source === "ai" ? DEFAULT_MODEL : "",
            source,
            promptVersion: PROMPT_VERSION,
            generatedAt: new Date(),
          },
        });

      await pruneInsightCache(ctx, input.year);

      return {
        bullets,
        generatedAt: new Date(),
        model: source === "ai" ? DEFAULT_MODEL : null,
        source,
        promptVersion: PROMPT_VERSION,
        stale: false,
        canGenerate: isAiAvailable && aiEnabled,
        aiEnabled,
        remaining: limit.remaining,
      };
    }),
});
