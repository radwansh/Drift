-- Say where a stored comparison narrative came from.
--
-- `comparison_runs.ai_narrative` held text and nothing else, and `@saas/ai`
-- returns deterministic rule-based prose whenever Claude is unavailable — so
-- the column could not answer the one question the UI has to ask before it
-- prints an attribution. CLAUDE.md's rule under "Optional services degrade" is
-- that rule-based text is never labelled with a model name, and
-- `annual_insight_caches` already stores `source` and `model` side by side for
-- exactly this.
--
-- Both nullable with no default. NULL means "unattributed", which is the honest
-- reading of every row written before this migration: there is text, and no
-- record of what produced it. Defaulting to 'rules' would be a guess, and
-- defaulting to 'ai' would be the mislabelling these columns exist to prevent.
--
-- Idempotent on purpose (see README.md): drizzle keys __drizzle_migrations on a
-- hash of this file's contents, so editing it later makes it run again — on
-- production.

ALTER TABLE "comparison_runs"
  ADD COLUMN IF NOT EXISTS "ai_narrative_source" varchar(10);
--> statement-breakpoint

ALTER TABLE "comparison_runs"
  ADD COLUMN IF NOT EXISTS "ai_narrative_model" varchar(100);
--> statement-breakpoint

-- A closed set, enforced here rather than only in the router: the UI switches
-- on this value, and a third spelling written by some future caller would read
-- as neither "ai" nor "rules" and silently lose its attribution. NULL passes,
-- which is every pre-0012 row.
DO $$ BEGIN
  ALTER TABLE "comparison_runs" ADD CONSTRAINT "comparison_runs_ai_narrative_source"
    CHECK ("ai_narrative_source" IS NULL OR "ai_narrative_source" IN ('ai', 'rules'));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
--> statement-breakpoint

-- Rule-based text may not carry a model name. This is the same invariant the
-- router applies when it writes, kept here as well because the column outlives
-- any one writer.
DO $$ BEGIN
  ALTER TABLE "comparison_runs" ADD CONSTRAINT "comparison_runs_ai_narrative_model"
    CHECK ("ai_narrative_model" IS NULL OR "ai_narrative_source" = 'ai');
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
