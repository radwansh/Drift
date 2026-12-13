import type { EmploymentRowInput } from "./types";
import { isEmployedAtPeriodEnd } from "../employee/employment";

/**
 * **Attrition, beyond one company-wide number** (review PR 11.3).
 *
 * Turnover existed only for the whole company, while the data supported far
 * more: every row carries a hire date, three of the five Australian leavers
 * were paid "Payment in Lieu of Notice", and each row names its department.
 *
 * Nothing here re-derives who joined or left. The per-department figures come
 * from `computeEmploymentFlows` called once per department, so a department's
 * turnover is the company definition applied to a subset and cannot drift from
 * it — see "One definition of 'employed' and 'paid'" in CLAUDE.md.
 */

/**
 * Why an employment ended.
 *
 * `involuntary_inferred` is **inferred**, and says so in its name and on
 * screen: it is read from what the final pay contained, not from a reason
 * anybody recorded. A mapped termination-reason column, where one exists,
 * overrides it — a stated reason beats a guess from a component key.
 */
export type LeaverType = "involuntary_inferred" | "involuntary" | "voluntary" | "voluntary_or_unknown";

export const LEAVER_TYPE_LABELS: Record<LeaverType, string> = {
  involuntary_inferred: "Involuntary (inferred)",
  involuntary: "Involuntary",
  voluntary: "Voluntary",
  voluntary_or_unknown: "Voluntary or unknown",
};

/**
 * A final pay holding notice, redundancy or severance is an employer-ended
 * employment. "Payment in Lieu of Notice" is the Australian case and is three
 * of the five leavers on that year.
 *
 * `termination payment` is deliberately absent: a termination payment is paid
 * on every exit, voluntary ones included, so matching it would call every
 * leaver involuntary.
 */
const INVOLUNTARY_KEY = /notice|redundan|severance|retrench|garden\s*leave/i;

/** A recorded reason, when a company maps one. Read before anything is inferred. */
const REASON_INVOLUNTARY = /dismiss|redundan|terminat|retrench|severance|misconduct|end of contract/i;
const REASON_VOLUNTARY = /resign|voluntar|retire|quit|personal/i;

export function leaverTypeOf(row: {
  finalPayKeys?: readonly string[] | null;
  terminationReason?: string | null;
}): LeaverType {
  // A stated reason beats an inference, always.
  const reason = row.terminationReason?.trim();
  if (reason) {
    if (REASON_INVOLUNTARY.test(reason)) return "involuntary";
    if (REASON_VOLUNTARY.test(reason)) return "voluntary";
  }

  const keys = row.finalPayKeys ?? [];
  if (keys.some((k) => INVOLUNTARY_KEY.test(k))) return "involuntary_inferred";

  /**
   * Not "voluntary": nothing here says the employee chose to go. It says only
   * that the final pay held nothing that marks an employer-ended exit, which
   * on a register with no termination-reason column is as much as can honestly
   * be claimed.
   */
  return "voluntary_or_unknown";
}


/**
 * **Completed** months between two ISO dates, or null when either is absent.
 *
 * Tenure is stated in months finished, the way HR states it and the way anyone
 * reads "4 years 6 months": somebody eleven months and three weeks into a job
 * has not done a year. Carrying the fraction instead moved the Australian
 * average tenure at exit to 54.57 months against 54.2, and the current average
 * to 71.43 against 70.9 — each the part-month of five and of forty-nine people
 * added up and called service.
 */
export function tenureMonths(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (b < a) return null;

  // Exact calendar months, not days divided by an average month: somebody
  // hired on 31 January has completed a month on 28 February, and a divisor of
  // 30.44 says they have not.
  const [y1, m1, d1] = from.split("-").map(Number);
  const [y2, m2, d2] = to.split("-").map(Number);
  if (![y1, m1, d1, y2, m2, d2].every((n) => Number.isFinite(n))) return null;
  const months = (y2! - y1!) * 12 + (m2! - m1!);
  return d2! < d1! ? months - 1 : months;
}

export interface LeaverRecord {
  employeeExternalId: string;
  employeeName: string | null;
  department: string;
  terminationDate: string;
  /** Months from hire to termination. `null` with no hire date mapped. */
  tenureMonths: number | null;
  /** The gross on the final row — a final pay, which is often not a normal one. */
  finalPay: number;
  type: LeaverType;
}

export interface WorkforceTenure {
  /** Mean tenure of everybody employed at the last period end, in months. */
  currentAverageMonths: number | null;
  /** Mean tenure at exit, over the year's leavers. */
  exitAverageMonths: number | null;
  /** How many of the current staff have under 12 months' service, and of how many. */
  underTwelveMonths: number | null;
  currentHeadcount: number;
  /**
   * Of the people hired more than 12 months before the end of the range, the
   * share still on the register 12 months after their hire date.
   *
   * `null` when nobody was hired early enough for the question to have an
   * answer — which is not 0%, and is the common case on a one-year range.
   */
  newHireRetentionPct: number | null;
}

/**
 * The leavers of the range, each with its inferred type.
 *
 * One record per id per termination date, taken from the **row carrying the
 * date** — which is the employee's last row, and therefore the department they
 * belonged to when they left rather than the one they joined.
 */
export function collectLeavers(
  periods: readonly { rows: readonly EmploymentRowInput[] }[],
): LeaverRecord[] {
  const byKey = new Map<string, LeaverRecord>();

  for (const period of periods) {
    for (const row of period.rows) {
      if (!row.terminationDate) continue;
      const key = `${row.employeeExternalId}|${row.terminationDate}`;
      // A later period restates the same final row; keep the first, which is
      // the period the termination actually fell in.
      if (byKey.has(key)) continue;
      byKey.set(key, {
        employeeExternalId: row.employeeExternalId,
        employeeName: row.employeeName ?? null,
        department: row.department ?? "Unassigned",
        terminationDate: row.terminationDate,
        tenureMonths: tenureMonths(row.hireDate, row.terminationDate),
        finalPay: row.gross,
        type: leaverTypeOf(row),
      });
    }
  }

  return [...byKey.values()].sort((a, b) =>
    a.terminationDate === b.terminationDate
      ? a.employeeExternalId.localeCompare(b.employeeExternalId)
      : a.terminationDate.localeCompare(b.terminationDate),
  );
}

/**
 * Tenure of the people still there, and of those who left.
 *
 * `currentRows` is the **last uploaded period's** roster, and the reference
 * date is that period's end: tenure measured to today would keep moving for a
 * year that closed months ago.
 */
export function computeWorkforceTenure(opts: {
  currentRows: readonly EmploymentRowInput[];
  periodEnd: string | null;
  leavers: readonly LeaverRecord[];
  /** Every row in range, for the new-hire retention question. */
  allRows: readonly EmploymentRowInput[];
}): WorkforceTenure {
  const { currentRows, periodEnd, leavers, allRows } = opts;

  /**
   * **`isEmployedAtPeriodEnd` owns this**, and is called rather than restated.
   * It also tests the hire date, which a filter written here had left out — on
   * this year the answer happened to be the same 49 people, and "happened to
   * be" is the whole reason CLAUDE.md keeps the definition in one place.
   */
  const employed =
    periodEnd === null ? [] : currentRows.filter((r) => isEmployedAtPeriodEnd(r, periodEnd));
  const tenures = employed
    .map((r) => tenureMonths(r.hireDate, periodEnd))
    .filter((v): v is number => v !== null);

  const exitTenures = leavers
    .map((l) => l.tenureMonths)
    .filter((v): v is number => v !== null);

  const mean = (xs: readonly number[]) =>
    xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

  /**
   * 12-month retention, answered only for people whose first year has actually
   * finished inside the range. On a single uploaded year that is usually
   * nobody, and the honest answer is "not yet known".
   */
  let retention: number | null = null;
  if (periodEnd !== null) {
    const cohort = new Map<string, { hireDate: string; left: string | null }>();
    for (const row of allRows) {
      if (!row.hireDate) continue;
      const anniversary = addYear(row.hireDate);
      if (anniversary === null || anniversary > periodEnd) continue;
      const existing = cohort.get(row.employeeExternalId);
      const left = row.terminationDate ?? existing?.left ?? null;
      cohort.set(row.employeeExternalId, { hireDate: row.hireDate, left });
    }
    if (cohort.size > 0) {
      const stayed = [...cohort.values()].filter((c) => {
        const anniversary = addYear(c.hireDate);
        return c.left === null || anniversary === null || c.left >= anniversary;
      }).length;
      retention = (stayed / cohort.size) * 100;
    }
  }

  return {
    currentAverageMonths: mean(tenures),
    exitAverageMonths: mean(exitTenures),
    underTwelveMonths: tenures.length === 0 ? null : tenures.filter((t) => t < 12).length,
    currentHeadcount: employed.length,
    newHireRetentionPct: retention,
  };
}

function addYear(iso: string): string | null {
  const parts = iso.split("-");
  const y = Number(parts[0]);
  if (!Number.isFinite(y)) return null;
  return `${y + 1}-${parts[1] ?? "01"}-${parts[2] ?? "01"}`;
}

/**
 * Below this average headcount, a turnover rate is arithmetically correct and
 * says almost nothing: Safety & Quality is 1 leaver over an average of 1.92
 * people, which is 52%.
 *
 * It is **not** the small-group suppression of review PR 13 — that one hides
 * figures from roles without pay-detail access, and this one only attaches a
 * note to a rate everybody may see.
 */
export const SMALL_GROUP_HEADCOUNT = 5;
