-- Separate the hours a register counts (review PR 11.2).
--
-- `component_categories.category` held one quantity bucket for everything that
-- was counted rather than paid, `other_quantity`. So `Regular Hours` and
-- `Overtime Hours` went to the same place and were added together: the US year
-- reported a single quantity of 76,846.9, which is 72,632 regular hours plus
-- 4,214.9 overtime hours. That figure states nothing on its own, and no
-- overtime share can be taken from it — 4,214.9 over 76,846.9 is 5.5%, and
-- there was no way to compute it because the numerator and the denominator
-- were already summed.
--
-- Two categories:
--
--   hours_worked     regular/ordinary hours, the hours a salary is stated over
--   overtime_hours   overtime hours, separate from the hours underneath them
--
-- `other_quantity` stays, and keeps the FTE column and anything else counted;
-- `absence_days` is untouched. Nothing is rewritten — existing rows keep the
-- category they have, and a company that answered `other_quantity` for its
-- hours column answered honestly for the vocabulary it was offered. The
-- classifier places new uploads into the split categories from this release on,
-- and the annual engine reads an unsplit `other_quantity` as "not known",
-- never as zero.
--
-- Idempotent, per migrations/README.md: drizzle keys __drizzle_migrations on a
-- hash of this file, so editing it later makes it run again on production.
-- DROP IF EXISTS then ADD inside the usual block, catching duplicate_table as
-- well as duplicate_object — adding a constraint whose backing index exists
-- raises 42P07, not 42P06.

ALTER TABLE component_categories
  DROP CONSTRAINT IF EXISTS component_categories_category_valid;
--> statement-breakpoint

DO $$ BEGIN
  ALTER TABLE component_categories ADD CONSTRAINT component_categories_category_valid CHECK (category IN (
    'base_salary','allowance','bonus_commission','overtime','other_earning',
    'income_tax','social_security_employee','retirement_employee','benefits_employee',
    'other_deduction','absence_deduction',
    'social_security_employer','payroll_tax_employer','retirement_employer',
    'benefits_employer','other_employer_cost',
    'absence_days','hours_worked','overtime_hours','other_quantity',
    'ignore','uncategorised'));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
