import { sql } from "drizzle-orm";
import { z } from "zod";
import { hasUsStatutoryColumns, type UsStatutoryKeys, type UsYearToDate } from "@saas/payroll-core";
import { IntLike, Numeric, parseRows } from "./parse-rows";
import type { ProtectedContext } from "./trpc";
import {
  DEFAULT_STATUTORY_YEAR_BASIS,
  statutoryYearDateOf,
  statutoryYearDateSql,
  type StatutoryYearBasis,
} from "./statutory-year";

/**
 * Year-to-date figures for the US statutory checks (review PR 5.3 item 2).
 *
 * **A single upload has no year-to-date figures**, and every US statutory limit
 * is annual: the Social Security wage base, the $200,000 Additional Medicare
 * threshold and the 402(g) deferral limit. So the one thing the pure check
 * cannot supply itself is what the periods already uploaded add up to, and this
 * is the one query that reads it — "in one query, aliased and parsed per
 * `CLAUDE.md`", which is the review's own instruction.
 *
 * Four decisions are load-bearing:
 *
 *   - **Sum the tax withheld, not the wages.** The check tests the amount in
 *     the Social Security column against the year's published maximum, which
 *     needs no knowledge of which deductions are Section 125 and which are
 *     not. So this sums component columns, by key, and never derives a base.
 *   - **The keys come from the classifier's rule names**, resolved once by
 *     `usStatutoryKeysOf` and passed in. Two implementations of "which column
 *     is the OASDI one" — one in TypeScript and one as a word list in SQL —
 *     would be two things able to disagree about the same register.
 *   - **De-duplicate the period, never the employee row.** A re-upload of the
 *     same dates counted twice would manufacture a critical finding out of
 *     nothing, so the periods CTE is `DISTINCT ON (period_type, period_start,
 *     period_end)` exactly as the annual engine's `valid_periods` is. Inside a
 *     period every row is summed, because `payroll_periods.total_gross` sums
 *     every row too and a duplicate employee row is money that was paid.
 *   - **The year is the calendar year the period *ends* in.** The limits apply
 *     to wages *paid* in the year and Clarivo stores no pay date until review
 *     PR 5.8; the report's `yearNote` says so rather than leaving a reader to
 *     assume the product knows when the money moved.
 *
 * It also returns the **coverage** — which of the year's days the uploaded
 * periods account for — because that is what turns every total into an "at
 * least". The US fixture has 9–22 Aug 2026 missing on purpose, and it is the
 * fortnight PO-0101 actually crosses the wage base in.
 */

export interface UsYearToDateRead {
  /** Per employee id, for `UsStatutoryInput.priorYearToDate`. */
  priorYearToDate: Record<string, UsYearToDate>;
  /** The year's periods already uploaded, for `UsStatutoryInput.uploadedPeriods`. */
  uploadedPeriods: { start: string; end: string }[];
}

/**
 * One row per employee and one per period, from one statement.
 *
 * The union is what keeps it to a single query: the per-employee sums and the
 * company-level period coverage are different shapes, and two statements would
 * cost a second round trip on the wizard's slowest step. Every column is
 * aliased and every numeric arrives as text, because Postgres returns the name
 * as written and the driver returns `numeric` as a string — `row.camelCase` off
 * a snake_case column is `undefined` with nothing to catch it (finding C1).
 */
const UsYearToDateRowSchema = z.object({
  kind: z.enum(["employee", "period"]),
  employeeId: z.string().nullable(),
  periods: IntLike,
  socialSecurityEmployee: Numeric,
  socialSecurityEmployer: Numeric,
  medicareEmployee: Numeric,
  medicareEmployer: Numeric,
  electiveDeferral: Numeric,
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
});

/**
 * `SUM` over the columns on one statutory line, or a literal zero.
 *
 * The empty case has to be a literal rather than `IN ()`, which is a Postgres
 * syntax error — the same trap the Employee File's scope batch has an early
 * return for. The key filter sits inside the `CASE`, so a value is only cast
 * when its key is one of these: a `::numeric` evaluated over every component of
 * every row would fail the whole query on the first text column.
 */
function sumOf(keys: readonly string[]) {
  if (keys.length === 0) return sql`0`;
  return sql`SUM(CASE WHEN c.key IN (${sql.join(
    keys.map((key) => sql`${key}`),
    sql`, `,
  )}) THEN ABS((c.value #>> '{}')::numeric) ELSE 0 END)`;
}

export async function readUsYearToDate(
  db: ProtectedContext["db"],
  opts: {
    companyId: string;
    /** The period's own currency: a maximum in USD is not a maximum in AUD. */
    currencyCode: string;
    /**
     * The period being checked. `payDate` is read only on the `pay_date`
     * basis, and `null` there falls back to `end` (review PR 10 item 4).
     */
    period: { start: string; end: string; payDate?: string | null };
    keys: UsStatutoryKeys;
    /**
     * **Which date decides the tax year** (review PR 10 item 4). The period end
     * by default, which is every company's behaviour today.
     *
     * US wage bases and W-2s go by the **pay date**: the 2026 Social Security
     * maximum applies to wages *paid* in 2026. So a December period paid in
     * January belongs to the next tax year, and reading the period end both
     * overstates the earlier year — somebody looks to have crossed a maximum
     * they had not — and understates the later one, where somebody who did
     * cross it is not flagged.
     *
     * It moves two things together, and it has to: the tax year this period is
     * *in*, and which earlier periods count towards that year's running total.
     * Moving one without the other would sum a pay-date year's wages against a
     * period-end year's limit.
     */
    statutoryYearBasis?: StatutoryYearBasis;
  },
): Promise<UsYearToDateRead> {
  const empty: UsYearToDateRead = { priorYearToDate: {}, uploadedPeriods: [] };
  // Nothing to sum means nothing to read: the check will stop at gate 2 anyway,
  // so the query is not spent.
  if (!hasUsStatutoryColumns(opts.keys)) return empty;

  const basis = opts.statutoryYearBasis ?? DEFAULT_STATUTORY_YEAR_BASIS;
  const yearDate = statutoryYearDateSql(basis);
  // This period's own tax year, off the same decision the filter below uses.
  const year = statutoryYearDateOf(basis, opts.period).slice(0, 4);
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // "Earlier in the tax year" is earlier on the **basis** date too. By period
  // end, a December register paid in January would otherwise be "earlier than"
  // itself in its own tax year.
  const before = statutoryYearDateOf(basis, { end: opts.period.start, payDate: opts.period.payDate });
  const { keys } = opts;

  const res = await db.execute(sql`
    WITH periods AS (
      SELECT DISTINCT ON (period_type, period_start, period_end)
             id, period_type, period_start, period_end, created_at
      FROM payroll_periods
      WHERE company_id = ${opts.companyId}
        AND status = 'ready'
        AND currency_code = ${opts.currencyCode}
        AND ${yearDate} >= ${yearStart}::date
        AND ${yearDate} <= ${yearEnd}::date
        AND ${yearDate} < ${before}::date
      ORDER BY period_type, period_start, period_end, created_at DESC
    ),
    totals AS (
      SELECT s.employee_external_id                   AS id,
             COUNT(DISTINCT s.payroll_period_id)::int AS periods,
             ${sumOf(keys.socialSecurityEmployee)}    AS ss_employee,
             ${sumOf(keys.socialSecurityEmployer)}    AS ss_employer,
             ${sumOf(keys.medicareEmployee)}          AS mc_employee,
             ${sumOf(keys.medicareEmployer)}          AS mc_employer,
             ${sumOf(keys.electiveDeferral)}          AS deferral
      FROM employee_snapshots s
      JOIN periods p ON p.id = s.payroll_period_id
      LEFT JOIN LATERAL jsonb_each(s.components) c
             ON (c.value #>> '{}') ~ '^-?[0-9]+(\\.[0-9]+)?$'
      GROUP BY s.employee_external_id
    )
    SELECT 'employee'::text        AS "kind",
           t.id                    AS "employeeId",
           t.periods               AS "periods",
           t.ss_employee::text     AS "socialSecurityEmployee",
           t.ss_employer::text     AS "socialSecurityEmployer",
           t.mc_employee::text     AS "medicareEmployee",
           t.mc_employer::text     AS "medicareEmployer",
           t.deferral::text        AS "electiveDeferral",
           NULL::text              AS "periodStart",
           NULL::text              AS "periodEnd"
    FROM totals t
    UNION ALL
    SELECT 'period'::text, NULL::text, 0, '0', '0', '0', '0', '0',
           p.period_start::text, p.period_end::text
    FROM periods p
  `);

  const rows = parseRows(UsYearToDateRowSchema, res.rows, "US year-to-date");
  const read: UsYearToDateRead = { priorYearToDate: {}, uploadedPeriods: [] };

  for (const row of rows) {
    if (row.kind === "period") {
      if (row.periodStart === null || row.periodEnd === null) continue;
      read.uploadedPeriods.push({ start: row.periodStart, end: row.periodEnd });
      continue;
    }
    if (row.employeeId === null) continue;
    read.priorYearToDate[row.employeeId] = {
      socialSecurityEmployee: row.socialSecurityEmployee,
      socialSecurityEmployer: row.socialSecurityEmployer,
      medicareEmployee: row.medicareEmployee,
      medicareEmployer: row.medicareEmployer,
      electiveDeferral: row.electiveDeferral,
      periods: row.periods,
    };
  }

  return read;
}
