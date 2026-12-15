import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  unique,
  index,
} from "drizzle-orm/pg-core";
import { companies } from "./companies";
import { payrollPeriods } from "./payrollPeriods";
import { users } from "./users";

/**
 * **A payroll manager's own note on an anomaly** (review PR 12.3).
 *
 * The anomaly panel listed what the detector found and offered no way to say
 * "checked — this is the commission cycle", so the same 345 warnings faced
 * whoever opened the US year every time, and there was no way to tell a flag
 * nobody had looked at from one somebody had settled.
 *
 * **The key is not the run id, and that is the whole design.**
 * `comparisons.run` recomputes a pair whenever a period is re-ingested (review
 * PR 12.1), so keying on the run would lose every note at exactly the moment
 * they matter most — the second look at a corrected register. The key is what
 * the flag is *about*: this company, this pair of periods, this employee, this
 * kind of flag.
 */
export const anomalyReviews = pgTable(
  "anomaly_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** The pair, by period rather than by run: periods are the durable thing. */
    currentPeriodId: uuid("current_period_id")
      .notNull()
      .references(() => payrollPeriods.id, { onDelete: "cascade" }),
    previousPeriodId: uuid("previous_period_id")
      .notNull()
      .references(() => payrollPeriods.id, { onDelete: "cascade" }),
    /**
     * `employee_snapshots.employee_external_id` — the key the product uses for
     * a person. Not a `users` row: these are payroll records, not accounts.
     */
    employeeExternalId: varchar("employee_external_id", { length: 100 }).notNull(),
    /**
     * The anomaly's `type`, e.g. `net_change_beyond_tolerance`. Deliberately
     * unconstrained: the detector's vocabulary grows, and a CHECK here would
     * make adding a rule a migration.
     */
    flagType: varchar("flag_type", { length: 100 }).notNull(),
    /**
     * `open` | `reviewed` | `accepted`, held at the column by a CHECK.
     *
     * `reviewed` is "I have looked at this and it is fine"; `accepted` is "this
     * is real and we are doing something about it". Both are closed for the
     * exposure tile, which counts what nobody has dealt with — a real problem
     * somebody is already handling is not open exposure.
     */
    status: varchar("status", { length: 20 }).notNull().default("open"),
    /** What the person concluded. The reason this is a table and not a flag. */
    note: text("note"),
    reviewedById: uuid("reviewed_by_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    /** One review per flag — what makes setting a status an upsert. */
    flagUnique: unique("anomaly_reviews_flag_unique").on(
      table.companyId,
      table.currentPeriodId,
      table.previousPeriodId,
      table.employeeExternalId,
      table.flagType,
    ),
    pairIdx: index("anomaly_reviews_pair_idx").on(
      table.companyId,
      table.currentPeriodId,
      table.previousPeriodId,
    ),
  }),
);
