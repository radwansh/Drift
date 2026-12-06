import { z } from "zod";
import type { EmployeeSnapshotRow } from "@saas/payroll-core";
import { Numeric, toIsoDate } from "../parse-rows";

/**
 * **One reader of `employee_snapshots`, shared** (review PR 9.3).
 *
 * The schema and the two jsonb coercions were private to
 * `routers/employee-file.ts`, and the annual exceptions table reads the same
 * rows for the same engine. A second copy is a second place for "a blank cell
 * is absent, never 0" to be got wrong, and that rule is the difference between
 * "this employee received no overtime" and "this employee received overtime of
 * zero" — the second makes "received overtime" true for everyone.
 */
export const SnapshotRowSchema = z.object({
  id: z.string(),
  payrollPeriodId: z.string(),
  employeeExternalId: z.string(),
  employeeName: z.string(),
  department: z.string().nullable(),
  grossSalary: Numeric,
  netSalary: Numeric,
  currencyCode: z.string(),
  components: z.unknown(),
  hireDate: z.union([z.string(), z.date()]).transform(toIsoDate).nullable(),
  terminationDate: z.union([z.string(), z.date()]).transform(toIsoDate).nullable(),
  fte: Numeric.nullable(),
  dimensions: z.unknown(),
});

export type ParsedSnapshotRow = z.infer<typeof SnapshotRowSchema>;

/**
 * `components` and `dimensions` are jsonb, so what comes back is already parsed
 * but untyped. Values may be numbers, numeric strings, or `null` for a blank
 * cell — and a blank cell is **absent, never 0**: coalescing it would read as a
 * removed component and make "received overtime" true for everyone.
 */
export function toComponentMap(raw: unknown): Record<string, number | null> {
  if (raw === null || typeof raw !== "object") return {};
  const out: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined || value === "") {
      out[key] = null;
      continue;
    }
    const n = Number(value);
    // A non-numeric cell (a cost-centre code mapped as a component) is absent
    // rather than 0, for the same reason: a real figure in the bridge for every
    // employee is worse than a declared gap.
    out[key] = Number.isFinite(n) ? n : null;
  }
  return out;
}

export function toDimensionMap(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

/**
 * `Number(string)` happens here, once per value, on the way in. The engine
 * works in `number` throughout; nothing goes back out, because both features
 * that read these rows are read-only.
 */
export function toSnapshotRows(parsed: readonly ParsedSnapshotRow[]): EmployeeSnapshotRow[] {
  return parsed.map((row) => ({
    id: row.id,
    payrollPeriodId: row.payrollPeriodId,
    employeeExternalId: row.employeeExternalId,
    employeeName: row.employeeName,
    department: row.department,
    gross: row.grossSalary,
    net: row.netSalary,
    currency: row.currencyCode,
    components: toComponentMap(row.components),
    hireDate: row.hireDate,
    terminationDate: row.terminationDate,
    fte: row.fte,
    dimensions: toDimensionMap(row.dimensions),
  }));
}
