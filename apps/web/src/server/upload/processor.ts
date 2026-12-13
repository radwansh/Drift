import { requireDb, type DbClient } from "@saas/db";
import { eq } from "drizzle-orm";
import {
  payrollPeriods,
  employeeSnapshots,
  uploadSessions,
  rebuildPeriodComponentTotals,
} from "@saas/db";
import {
  readDateColumn,
  readFteColumn,
  readDimensionValue,
  isSnapshotField,
  isPeriodField,
  type PeriodField,
  type SnapshotField,
  type ColumnProblem,
  type PaydaySuperReport,
} from "@saas/payroll-core";
import { writePaydaySuperResults } from "../payday-super";

interface Mapping {
  sourceColumn: string;
  mappedComponent: string;
  isEmployeeId: boolean;
  isEmployeeName: boolean;
  isDepartment: boolean;
  isGrossSalary: boolean;
  isNetSalary: boolean;
  /**
   * Step 9. Optional on purpose: a mapping saved before migration 0010 has
   * neither, and must keep processing exactly as it did.
   */
  snapshotField?: string | null;
  dimensionName?: string | null;
  /**
   * Review PR 5.8: the column holds the **period's** pay date rather than
   * anything about the person on the row. Optional for the same reason as the
   * two above.
   */
  periodField?: string | null;
}

/** What a column's values could not be read as. Surfaced, never swallowed. */
export interface ColumnIssue {
  sourceColumn: string;
  /** The snapshot field or dimension the column was mapped to. */
  target: string;
  problem: ColumnProblem;
}

interface ProcessInput {
  rows: Record<string, unknown>[];
  mappings: Mapping[];
  companyId: string;
  periodType: string;
  periodStart: string;
  periodEnd: string;
  currencyCode: string;
  /** Review PR 12.7. Absent is stored as NULL and keeps the pre-0017 rule. */
  runKind?: "regular" | "supplementary" | "replacement";
  filename: string;
  uploadSessionId?: string;
  /**
   * Step 4: what the admin says the register's own export totalled. Stored as
   * given, so the period keeps the figure it was ticked against — Clarivo's own
   * `totalGross` and `totalNet` can only ever agree with themselves.
   */
  controlTotalGross?: number | null;
  controlTotalNet?: number | null;
  /**
   * **Review PR 5.8: the pay date the admin typed**, or null.
   *
   * A mapped pay-date column on the register wins over it. Mapping that
   * column is itself a deliberate answer given in step 3, and the register is
   * the evidence; the typed date is partly a proposal the wizard filled in
   * from the company's usual lag, which nobody may have looked at.
   */
  payDate?: string | null;
  /**
   * **Review PR 5.8: the Payday Super check's result**, from the same
   * `validateRows` call that gated this import.
   *
   * Stored here rather than by the router, so the write lands inside the
   * guarded block below — before the period is marked `ready`, the way the
   * per-period aggregates do. A period is never visible without its super
   * rows, and a failure rolls the whole import back.
   *
   * Null when the caller ran no check, which is not the same as a check that
   * ran and found nothing: the former stores no row at all, and the panel
   * reports the period as unchecked rather than clean.
   */
  paydaySuper?: PaydaySuperReport | null;
  /**
   * The client to write through. Defaults to the module client via
   * `requireDb()`; a caller inside tRPC passes `ctx.db` so the write is
   * testable against the PGlite harness without `DATABASE_URL` being set.
   */
  db?: DbClient;
}

interface ProcessResult {
  periodId: string;
  employeeCount: number;
  totalGross: number;
  totalNet: number;
  /**
   * Step 9: columns that were mapped but could not be read — an ambiguous date
   * order, an FTE column that is really a percentage. The import went ahead
   * without those values; this is what the caller shows so the admin knows a
   * column they mapped is not in the data.
   */
  columnIssues: ColumnIssue[];
  /**
   * Review PR 5.8: the pay date that was stored, or null for "not known".
   */
  payDate: string | null;
  /** Where it came from: a mapped column, the wizard's field, or nowhere. */
  payDateSource: "column" | "entered" | null;
  /**
   * How many different dates the mapped column held. More than one is a
   * split pay run, where the earliest was stored — said out loud rather than
   * resolved silently.
   */
  payDateDistinct: number;
}

export async function processUpload(input: ProcessInput): Promise<ProcessResult> {
  const db = input.db ?? requireDb();
  const empIdMapping = input.mappings.find((m) => m.isEmployeeId);
  const empNameMapping = input.mappings.find((m) => m.isEmployeeName);
  const deptMapping = input.mappings.find((m) => m.isDepartment);
  const grossMapping = input.mappings.find((m) => m.isGrossSalary);
  const netMapping = input.mappings.find((m) => m.isNetSalary);

  // Step 9: a column feeding a snapshot field or a dimension is not a pay
  // component. Without this it would land in `components` and be classified,
  // which for a hire date means a date string summed as money.
  const fieldMappings = new Map<SnapshotField, Mapping>();
  const dimensionMappings: { name: string; mapping: Mapping }[] = [];
  const periodFieldMappings = new Map<PeriodField, Mapping>();
  for (const m of input.mappings) {
    if (isSnapshotField(m.snapshotField)) {
      // First mapping wins, so two columns claiming one field cannot make the
      // result depend on row order.
      if (!fieldMappings.has(m.snapshotField)) fieldMappings.set(m.snapshotField, m);
    } else if (isPeriodField(m.periodField)) {
      // Review PR 5.8. First mapping wins, as above.
      if (!periodFieldMappings.has(m.periodField)) periodFieldMappings.set(m.periodField, m);
    } else if (m.dimensionName && m.dimensionName.trim().length > 0) {
      dimensionMappings.push({ name: m.dimensionName.trim(), mapping: m });
    }
  }

  const componentMappings = input.mappings.filter(
    (m) =>
      !m.isEmployeeId &&
      !m.isEmployeeName &&
      !m.isDepartment &&
      !m.isGrossSalary &&
      !m.isNetSalary &&
      !isSnapshotField(m.snapshotField) &&
      !isPeriodField(m.periodField) &&
      !(m.dimensionName && m.dimensionName.trim().length > 0),
  );

  const columnIssues: ColumnIssue[] = [];

  /**
   * Read column-at-a-time, not row-at-a-time. The date order is a property of
   * the column — one `25/12/2025` settles every other value in it — so a
   * per-row reader could not infer it at all.
   */
  function column(mapping: Mapping): unknown[] {
    return input.rows.map((row) => row[mapping.sourceColumn]);
  }

  function collect(mapping: Mapping, target: string, problems: readonly ColumnProblem[]): void {
    for (const problem of problems) {
      columnIssues.push({ sourceColumn: mapping.sourceColumn, target, problem });
    }
  }

  function datesFor(field: Extract<SnapshotField, "hire_date" | "termination_date">) {
    const mapping = fieldMappings.get(field);
    if (!mapping) return null;
    const reading = readDateColumn(column(mapping));
    collect(mapping, field, reading.problems);
    return reading.values;
  }

  const hireDates = datesFor("hire_date");
  const terminationDates = datesFor("termination_date");

  /**
   * **Review PR 5.8: the period's pay date, from the register.**
   *
   * Read with the same column reader the hire and termination dates use, so
   * an ambiguous column is reported rather than guessed at — a pay date read
   * month-first instead of day-first is a due date a fortnight out.
   *
   * One date for the period, from a column that holds one per row. Where the
   * rows disagree — a split pay run — the **earliest** is stored and the count
   * is returned, so the wizard can say so. Earliest because it is the
   * earliest the window can close: an employer who meets that date meets
   * every later one, which is the conservative direction for a figure about
   * an obligation. `payroll_periods` holds one date, so there is no shape
   * here for per-employee pay dates, and inventing one is not a change this
   * review asks for.
   */
  const payDateFromColumn = (() => {
    const mapping = periodFieldMappings.get("pay_date");
    if (!mapping) return { date: null as string | null, distinct: 0 };
    const reading = readDateColumn(column(mapping));
    collect(mapping, "pay_date", reading.problems);
    const dates = [...new Set(reading.values.filter((v): v is string => v !== null))].sort();
    return { date: dates[0] ?? null, distinct: dates.length };
  })();

  const payDate = payDateFromColumn.date ?? input.payDate ?? null;
  const payDateSource: "column" | "entered" | null =
    payDateFromColumn.date !== null ? "column" : input.payDate ? "entered" : null;

  /**
   * `employee_snapshots_dates_ordered` rejects a termination before a hire, and
   * the insert is one statement — so one corrupt row would roll back the whole
   * import. Drop the termination date on those rows and report them instead: a
   * register with two bad dates in three hundred should still import, and the
   * admin should still hear about them.
   */
  if (hireDates && terminationDates) {
    const reversed: string[] = [];
    for (const [index, hire] of hireDates.entries()) {
      const termination = terminationDates[index];
      if (hire && termination && termination < hire) {
        reversed.push(`${hire} → ${termination}`);
        terminationDates[index] = null;
      }
    }
    const terminationMapping = fieldMappings.get("termination_date");
    if (reversed.length > 0 && terminationMapping) {
      collect(terminationMapping, "termination_date", [
        { code: "unreadable_values", samples: reversed.slice(0, 3) },
      ]);
    }
  }

  const fteMapping = fieldMappings.get("fte");
  let fteValues: (number | null)[] | null = null;
  if (fteMapping) {
    const reading = readFteColumn(column(fteMapping));
    collect(fteMapping, "fte", reading.problems);
    fteValues = reading.values;
  }

  let totalGross = 0;
  let totalNet = 0;

  const snapshots = input.rows.map((row, index) => {
    const components: Record<string, number | null> = {};
    for (const m of componentMappings) {
      const val = row[m.sourceColumn];
      components[m.mappedComponent] = val !== null && val !== undefined ? Number(val) || 0 : null;
    }

    const dimensions: Record<string, string> = {};
    for (const { name, mapping } of dimensionMappings) {
      const value = readDimensionValue(row[mapping.sourceColumn]);
      // A blank cell leaves the key out rather than storing "", so a query for
      // "rows with a cost centre" means what it says.
      if (value !== null) dimensions[name] = value;
    }

    const gross = grossMapping ? Number(row[grossMapping.sourceColumn]) || 0 : 0;
    const net = netMapping ? Number(row[netMapping.sourceColumn]) || 0 : 0;
    totalGross += gross;
    totalNet += net;

    const fte = fteValues?.[index] ?? null;

    return {
      employeeExternalId: empIdMapping ? String(row[empIdMapping.sourceColumn] ?? "") : "",
      employeeName: empNameMapping ? String(row[empNameMapping.sourceColumn] ?? "") : "",
      department: deptMapping ? String(row[deptMapping.sourceColumn] ?? "") : null,
      components,
      grossSalary: String(gross),
      netSalary: String(net),
      currencyCode: input.currencyCode,
      hireDate: hireDates?.[index] ?? null,
      terminationDate: terminationDates?.[index] ?? null,
      // numeric, so drizzle wants a string; null stays null.
      fte: fte === null ? null : String(fte),
      dimensions,
    };
  });

  const [period] = await db.insert(payrollPeriods).values({
    companyId: input.companyId,
    periodType: input.periodType,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    // Review PR 5.8. Null stays null: no pay date means no due date, which
    // is what the panel says rather than counting from the wrong day.
    payDate,
    sourceFilename: input.filename,
    currencyCode: input.currencyCode,
    // Review PR 12.7. Undefined stays undefined -> NULL: a caller that does
    // not state a kind gets the pre-0017 behaviour rather than a guessed
    // "regular", which is the distinction both de-duplication paths rest on.
    runKind: input.runKind ?? null,
    status: "processing",
    totalEmployees: snapshots.length,
    totalGross: String(totalGross),
    totalNet: String(totalNet),
    controlTotalGross:
      input.controlTotalGross === null || input.controlTotalGross === undefined
        ? null
        : String(input.controlTotalGross),
    controlTotalNet:
      input.controlTotalNet === null || input.controlTotalNet === undefined
        ? null
        : String(input.controlTotalNet),
    source: "upload",
  }).returning();

  // Everything after the period row is wrapped, because neon-http has no
  // interactive transaction to roll back for us. Without this, a failure in any
  // later step left the period behind as `processing` with a full set of
  // snapshots attached — invisible to the annual queries, permanently
  // "Processing" on the periods page, and one more orphan for every retry.
  // Observed for real when a deploy ran ahead of its migrations and
  // `period_component_totals` did not exist yet.
  try {
    await db.insert(employeeSnapshots).values(
      snapshots.map((s) => ({
        ...s,
        payrollPeriodId: period.id,
        grossSalary: String(s.grossSalary),
        netSalary: String(s.netSalary),
      })),
    );

    // Step 31: build the per-period aggregates now, while the data is hot, so
    // the annual dashboard never has to unnest the components JSON at read
    // time. Deliberately before the period is marked ready: the annual queries
    // only consider ready periods, so this ordering means a period is never
    // visible without its aggregates.
    await rebuildPeriodComponentTotals(db, period.id);

    /**
     * Review PR 5.8: the Payday Super result, in the same place and for the
     * same reason as the aggregates above — before `ready`, so a period is
     * never visible without it, and inside the guard, so a failure here
     * rolls the period back rather than leaving it half written.
     */
    if (input.paydaySuper) {
      await writePaydaySuperResults(db, {
        companyId: input.companyId,
        payrollPeriodId: period.id,
        report: input.paydaySuper,
      });
    }

    await db.update(payrollPeriods)
      .set({ status: "ready" })
      .where(eq(payrollPeriods.id, period.id));
  } catch (cause) {
    // `employee_snapshots` and `period_component_totals` both cascade from the
    // period, so one delete undoes the whole partial import.
    try {
      await db.delete(payrollPeriods).where(eq(payrollPeriods.id, period.id));
    } catch (cleanupFailure) {
      console.error(
        `processUpload: could not roll back period ${period.id} after a failed import:`,
        cleanupFailure,
      );
    }
    throw cause;
  }

  if (input.uploadSessionId) {
    await db.update(uploadSessions)
      .set({ status: "ready" })
      .where(eq(uploadSessions.id, input.uploadSessionId));
  }

  return {
    periodId: period.id,
    employeeCount: snapshots.length,
    totalGross,
    totalNet,
    columnIssues,
    // Review PR 5.8: what was stored, where it came from, and how many
    // different dates the column held.
    payDate,
    payDateSource,
    payDateDistinct: payDateFromColumn.distinct,
  };
}
