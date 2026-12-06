import { pgTable, uuid, varchar, numeric, integer, jsonb, text, timestamp } from "drizzle-orm/pg-core";
import { companies } from "./companies";
import { payrollPeriods } from "./payrollPeriods";

/**
 * **The stored Payday Super check** (review PR 5.8, migration `0015`).
 *
 * One row per period: whether the check ran, on what basis, against which
 * rates, and the totals. Separate from `paydaySuperResults` below because "no
 * rows there" is otherwise ambiguous between four things that read very
 * differently on a compliance panel — the company is not Australian, the
 * register carries no super column, the period predates 1 July 2026, and the
 * check ran and found nothing. Three of those are not findings at all.
 *
 * The rates are stored rather than looked up at read time: a rate table that
 * later gains a year must not retroactively change what a period was measured
 * against.
 */
export const paydaySuperChecks = pgTable("payday_super_checks", {
  /**
   * The primary key, so a re-ingest of the same period replaces its check
   * instead of accumulating one row per attempt.
   */
  payrollPeriodId: uuid("payroll_period_id")
    .primaryKey()
    .references(() => payrollPeriods.id, { onDelete: "cascade" }),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id, { onDelete: "cascade" }),
  /**
   * `"ran" | "not_australian" | "no_super_column" | "before_commencement" |
   * "no_rate_table"` — `PaydaySuperStatus` in `@saas/payroll-core`.
   */
  status: varchar("status", { length: 30 }).notNull(),
  /** Why the company was, or was not, read as Australian, in words. */
  basis: text("basis").notNull(),
  /** The ATO's label, e.g. `"2026-27"`. Null when no rate table covered it. */
  financialYear: varchar("financial_year", { length: 10 }),
  chargePercentage: numeric("charge_percentage", { precision: 6, scale: 3 }),
  /** The headline, in the words `AU_PAYROLL_SPEC.md` section 8.3 prescribes. */
  message: text("message").notNull(),
  totalQualifyingEarnings: numeric("total_qualifying_earnings", { precision: 20, scale: 2 })
    .notNull()
    .default("0"),
  totalExpected: numeric("total_expected", { precision: 20, scale: 2 }).notNull().default("0"),
  totalActual: numeric("total_actual", { precision: 20, scale: 2 }).notNull().default("0"),
  /**
   * The sum of the shortfalls the check **calls**, on `below` employees.
   */
  totalShortfall: numeric("total_shortfall", { precision: 20, scale: 2 }).notNull().default("0"),
  /**
   * The same sum over the `uncertain` ones. Apart from the figure above because
   * it is a different claim: it rests on whether leave loading counts towards
   * qualifying earnings, which the ATO's draft guidance has not finalised. The
   * panel reads the pair as "certain X, plus up to Y".
   */
  totalUncertainShortfall: numeric("total_uncertain_shortfall", { precision: 20, scale: 2 })
    .notNull()
    .default("0"),
  belowCount: integer("below_count").notNull().default(0),
  uncertainCount: integer("uncertain_count").notNull().default(0),
  atOrAboveCount: integer("at_or_above_count").notNull().default(0),
  notCheckableCount: integer("not_checkable_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One row per period and employee, for the employees worth storing: `below`,
 * `uncertain` and `not_checkable`.
 *
 * An `at_or_above` row is the absence of a finding — it is counted on the check
 * row above, and storing one a fortnight per employee to record that nothing
 * happened would be the largest table in the product. The figures behind the
 * finding are kept; the full `QeBreakdown` is not, because it is per component
 * and the register it came from is still there to recompute from.
 */
export const paydaySuperResults = pgTable("payday_super_results", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id, { onDelete: "cascade" }),
  payrollPeriodId: uuid("payroll_period_id")
    .notNull()
    .references(() => payrollPeriods.id, { onDelete: "cascade" }),
  /**
   * No `employee_snapshots` foreign key: the key there is (period, external id)
   * and a period can hold two rows for one id. This keys on the external id,
   * the way every other per-employee read in the product does.
   */
  employeeExternalId: varchar("employee_external_id", { length: 100 }).notNull(),
  /** `"below" | "uncertain" | "not_checkable"`. */
  outcome: varchar("outcome", { length: 20 }).notNull(),
  /** `"info" | "warning"`. Never critical: a figure from a file is not a breach. */
  severity: varchar("severity", { length: 10 }).notNull(),
  qualifyingEarnings: numeric("qualifying_earnings", { precision: 20, scale: 2 })
    .notNull()
    .default("0"),
  qualifyingEarningsLow: numeric("qualifying_earnings_low", { precision: 20, scale: 2 })
    .notNull()
    .default("0"),
  expected: numeric("expected", { precision: 20, scale: 2 }).notNull().default("0"),
  expectedLow: numeric("expected_low", { precision: 20, scale: 2 }).notNull().default("0"),
  actual: numeric("actual", { precision: 20, scale: 2 }).notNull().default("0"),
  shortfall: numeric("shortfall", { precision: 20, scale: 2 }).notNull().default("0"),
  /**
   * The columns whose qualifying-earnings status the register cannot settle.
   * Stored, because "uncertain" without them is a figure nobody can act on.
   */
  uncertainKeys: jsonb("uncertain_keys").notNull().default([]),
  message: text("message").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
