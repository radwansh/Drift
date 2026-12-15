import { pgTable, uuid, varchar, date, integer, numeric, jsonb, timestamp } from "drizzle-orm/pg-core";
import { companies } from "./companies";

export const payrollPeriods = pgTable("payroll_periods", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  periodType: varchar("period_type", { length: 20 }).notNull(),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  /**
   * Review PR 5.8, migration 0015: the **QE day** — the day the employees
   * were paid. `docs/AU_PAYROLL_SPEC.md` section 4.2 starts the Payday Super
   * clock on it, and it is neither `periodEnd` nor the run's processing date.
   *
   * Nullable and deliberately never defaulted to the period end: the whole
   * point of the column is that the two differ, and a default would put a
   * confident wrong date on every period. Null reads as "not known", which
   * is what every period uploaded before 0015 genuinely is.
   *
   * Also what the US year boundary and the cash view read.
   */
  payDate: date("pay_date"),
  source: varchar("source", { length: 20 }).notNull().default("upload"),
  sourceFilename: varchar("source_filename", { length: 500 }),
  currencyCode: varchar("currency_code", { length: 3 }).notNull().default("USD"),
  status: varchar("status", { length: 20 }).notNull().default("processing"),
  /**
   * **What kind of pay run this period is** (review PR 12.7):
   * `regular`, `supplementary` or `replacement`.
   *
   * NULL is meaningful and is what every period uploaded before migration 0017
   * holds: no kind was ever recorded, and calling it `regular` would be a
   * guess. Both de-duplication paths keep the pre-0017 rule for a NULL.
   */
  runKind: varchar("run_kind", { length: 20 }),
  totalEmployees: integer("total_employees").notNull().default(0),
  /** scale 3, not 2 — see the note on `employee_snapshots.gross_salary`. */
  totalGross: numeric("total_gross", { precision: 20, scale: 3 }).notNull().default("0"),
  totalNet: numeric("total_net", { precision: 20, scale: 3 }).notNull().default("0"),
  /**
   * Step 9, for step 4's reconciliation gate: the totals printed on the export
   * the admin uploaded, to tick the computed figures against.
   *
   * Nullable, because an upload that supplies none is still valid — step 4
   * reports "not supplied" rather than treating absence as agreement. These
   * are what the admin asserts; `totalGross` and `totalNet` above are what
   * Clarivo computed from the rows, so they can only ever agree with
   * themselves.
   */
  controlTotalGross: numeric("control_total_gross", { precision: 20, scale: 3 }),
  controlTotalNet: numeric("control_total_net", { precision: 20, scale: 3 }),
  rawFileKey: varchar("raw_file_key", { length: 500 }),
  errorMessage: varchar("error_message", { length: 1000 }),
  syncMetadata: jsonb("sync_metadata"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
