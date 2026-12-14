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
  /**
   * **What the two periods are to each other** (review PR 7.5):
   * `{ sameCadence, skipped: [...] }`, as measured when the run was made.
   *
   * Stored rather than recomputed on read, because the answer depends on which
   * periods existed at the time: a register uploaded for the gap afterwards
   * must not silently rewrite the history of a comparison that was run across
   * it. NULL for a row written before migration 0019 — not "adjacent", which
   * would be a guess, for the same reason `ai_narrative_source` NULL is
   * "unattributed" rather than "rules".
   */
  pairSpan: jsonb("pair_span"),
  createdById: uuid("created_by_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
