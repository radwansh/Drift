-- Split employer costs into what they actually are.
--
-- `component_categories.category` held one bucket for every employer cost,
-- `other_employer_cost`, and one for every employee deduction that was not tax
-- or social security, `other_deduction`. So a 401(k) match, employer-paid
-- health insurance, FUTA and SUTA were indistinguishable from each other, and
-- the annual view had no way to tell a tax from a benefit.
--
-- What that cost: the "Taxes and social security" KPI added **every** employer
-- cost, so the US year counted 334,480.00 of health insurance and 79,010.17 of
-- 401(k) match as tax — 413,490.17 of benefits — and read 1,327,381.42 beside
-- a Statutory panel on the same page reading 893,580.69. Two figures on one
-- screen, off the same summary, disagreeing by the whole of the benefits bill.
--
-- Five categories, in two groups:
--
--   retirement_employee   401(k)/403(b)/Roth deferrals; AU salary-sacrifice super
--   benefits_employee     medical, dental, vision, HSA, FSA
--   retirement_employer   the 401(k) match; AU super **above** the guarantee
--   benefits_employer     employer-paid health insurance
--   payroll_tax_employer  FUTA, SUTA, AU state payroll tax, workers' comp
--
-- **The compulsory Australian Super Guarantee stays in
-- `social_security_employer`.** Moving it would change what the Payday Super
-- check measures and what every row of existing Australian data means. Only
-- super *above* the guarantee is `retirement_employer`.
--
-- Nothing is rewritten. Existing rows keep the category they have, and both
-- `other_deduction` and `other_employer_cost` remain valid — they are the
-- catch-alls, and a company that answered one of them answered honestly for
-- the vocabulary it was offered.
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
    'absence_days','other_quantity',
    'ignore','uncategorised'));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
