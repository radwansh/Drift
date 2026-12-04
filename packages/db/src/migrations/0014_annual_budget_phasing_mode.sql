-- Remember how a budget was phased, not just the figures it came out as.
--
-- `annual_budget_phasing` has stored twelve monthly rows since step 25, and
-- nothing has ever written one: the dialog never sent any and the card never
-- read any. So the only comparison on screen was a whole-year budget against a
-- whole-year forecast, which answers nothing in March — and there was no
-- budget-to-date position at all, which is the question a payroll owner
-- actually asks nine months in.
--
-- Phasing needs a *shape*, and three shapes are worth offering:
--
--   pay_periods  the default. A month with three pay dates costs more than a
--                month with two, which is arithmetic rather than a judgement.
--   prior_year   last year's own cost by slot. A construction payroll is not
--                flat across a year, and last year's seasonality is a figure
--                the company can recognise.
--   custom       whatever they typed.
--
-- The first two are **derived**, so storing only the resolved monthly amounts
-- would lose the distinction: a budget phased on last year would be
-- indistinguishable from one typed by hand, and would silently stop tracking
-- last year the moment last year's data changed. The column records the
-- choice; `annual_budget_phasing` rows carry the figures for `custom` alone.
--
-- Defaulting to 'pay_periods' is what every existing row already behaves as —
-- no row has phasing, so every budget is currently flat across its slots.
--
-- Idempotent, per migrations/README.md: drizzle keys __drizzle_migrations on a
-- hash of this file, so editing it later makes it run again on production.
-- `ADD COLUMN IF NOT EXISTS`, and the constraint inside the usual block
-- catching duplicate_table as well as duplicate_object — adding a constraint
-- whose backing index exists raises 42P07, not 42P06.

ALTER TABLE annual_budgets
  ADD COLUMN IF NOT EXISTS phasing_mode text DEFAULT 'pay_periods' NOT NULL;
--> statement-breakpoint

DO $$ BEGIN
  ALTER TABLE annual_budgets ADD CONSTRAINT annual_budgets_phasing_mode_valid CHECK (
    phasing_mode IN ('pay_periods', 'prior_year', 'custom'));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
