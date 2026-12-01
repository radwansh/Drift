import { pgTable, uuid, varchar, jsonb, text, timestamp } from "drizzle-orm/pg-core";
import { companies } from "./companies";
import { payrollPeriods } from "./payrollPeriods";
import { users } from "./users";

export const comparisonRuns = pgTable("comparison_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  currentPeriodId: uuid("current_period_id").notNull().references(() => payrollPeriods.id),
  previousPeriodId: uuid("previous_period_id").notNull().references(() => payrollPeriods.id),
  status: varchar("status", { length: 20 }).notNull().default("running"),
  resultSummary: jsonb("result_summary"),
  aiNarrative: text("ai_narrative"),
  /**
   * How the stored narrative was produced: `ai` or `rules`, and NULL for a row
   * written before migration 0012.
   *
   * `@saas/ai` falls back to deterministic prose whenever Claude is
   * unavailable, so the text alone does not say what wrote it — and the UI must
   * never label rule-based output with a model name. `annual_insight_caches`
   * carries the same pair for the same reason.
   *
   * NULL is "unattributed" rather than "ai": a legacy row has text and no
   * record of where it came from, and guessing would be the mislabelling this
   * column exists to prevent.
   */
  aiNarrativeSource: varchar("ai_narrative_source", { length: 10 }),
  /** Which model answered. NULL whenever the source is not `ai`. */
  aiNarrativeModel: varchar("ai_narrative_model", { length: 100 }),
  createdById: uuid("created_by_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
