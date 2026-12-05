-- Review PR 5.8: keep the Payday Super results, and record the pay date.
--
-- Only the wizard's `checkData` ran the check. `ingest` did not, and nothing
-- stored the result, so the moment the upload finished the year's AUD
-- 11,312.46 of super findings existed nowhere: no panel could read them, and
-- re-opening the page showed nothing. And with no pay date there was no due
-- date either — `docs/AU_PAYROLL_SPEC.md` section 4.2 starts the clock on the
-- day the employee is **paid**, which is neither the period end nor the run's
-- processing date.
--
-- Four changes, all additive:
--
--   1. payroll_periods.pay_date         the QE day, nullable
--   2. company_column_mappings.period_field   so a pay-date column can be mapped
--   3. payday_super_checks              one row per period: did it run, and what
--   4. payday_super_results             one row per period and employee
--
-- Idempotent on purpose (see README.md): drizzle keys __drizzle_migrations on a
-- hash of this file's contents, so an edit to it makes it run again on
-- production. Every statement here is IF NOT EXISTS or wrapped with BOTH the
-- duplicate_object and duplicate_table handlers, because a UNIQUE whose
-- backing index already exists raises 42P07 duplicate_table.

-- 1. The pay date.
--
-- Nullable with no default, and deliberately not backfilled to the period end:
-- the whole point of the column is that those two dates are different, and a
-- default would put a confident wrong QE day on every period ever uploaded.
-- NULL reads as "not known", which is what every period before this migration
-- genuinely is, and `superDueDate` returns null for it rather than a date.
ALTER TABLE "payroll_periods"
  ADD COLUMN IF NOT EXISTS "pay_date" date;
--> statement-breakpoint

-- 2. A third column role, beside 0010's snapshot_field and dimension_name.
--
-- Not a member of snapshot_field: that set is the column names on
-- employee_snapshots, enforced by 0010's CHECK, and a pay date is a fact about
-- the **period**, not about a person. Most Australian exports carry it on every
-- row, which is why it arrives as a column at all.
--
-- A closed set of one. A set of one is still a set: the alternative is a
-- boolean, and the five booleans beside it are exactly the grid 0010 declined
-- to keep growing.
ALTER TABLE "company_column_mappings"
  ADD COLUMN IF NOT EXISTS "period_field" varchar(40);
--> statement-breakpoint

DO $$ BEGIN
  ALTER TABLE "company_column_mappings" ADD CONSTRAINT "company_column_mappings_period_field"
    CHECK ("period_field" IS NULL OR "period_field" IN ('pay_date'));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
--> statement-breakpoint

-- A column is one thing, as 0010's company_column_mappings_one_role says of
-- its two. Stated as its own constraint rather than by dropping and rewriting
-- that one: a DROP ... ADD is not idempotent in the direction that matters,
-- because a re-run between the two statements leaves the table with neither.
DO $$ BEGIN
  ALTER TABLE "company_column_mappings" ADD CONSTRAINT "company_column_mappings_period_field_alone"
    CHECK ("period_field" IS NULL OR ("snapshot_field" IS NULL AND "dimension_name" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;
--> statement-breakpoint

-- 3. One row per period: whether the check ran, and on what basis.
--
-- A separate table from the per-employee rows below, because "no rows" is
-- otherwise ambiguous between four different things — the company is not
-- Australian, the register carries no super column, the period predates 1 July
-- 2026, and the check ran and every employee was at or above 12%. Those read
-- very differently on a compliance panel, and three of them are not findings at
-- all. The status column says which.
--
-- The rates used are stored, not looked up at read time: a rate table that
-- gains a year must not retroactively change what a period was measured
-- against. `docs/AU_PAYROLL_SPEC.md` section 0 — nothing is hard-coded without
-- a recheck, and a stored measurement is the recheck's record.
--
-- The period is the primary key, so a re-ingest of the same period replaces its
-- check rather than accumulating one per attempt. A period is deleted by
-- cascade with everything else it owns.
CREATE TABLE IF NOT EXISTS payday_super_checks (
  payroll_period_id uuid PRIMARY KEY REFERENCES payroll_periods(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- "ran" | "not_australian" | "no_super_column" | "before_commencement"
  -- | "no_rate_table"
  status varchar(30) NOT NULL,
  -- Why the company was, or was not, read as Australian, in words.
  basis text NOT NULL,
  -- The ATO's label, e.g. "2026-27". NULL when no rate table covered the year.
  financial_year varchar(10),
  charge_percentage numeric(6, 3),
  -- The headline, in the words section 8.3 prescribes. Stored rather than
  -- rebuilt, so the panel shows what the check actually said at the time.
  message text NOT NULL,
  total_qualifying_earnings numeric(20, 2) NOT NULL DEFAULT 0,
  total_expected numeric(20, 2) NOT NULL DEFAULT 0,
  total_actual numeric(20, 2) NOT NULL DEFAULT 0,
  -- The two figures the panel reads as "certain X, plus up to Y". Apart,
  -- because they are different claims: the first is measured, the second rests
  -- on whether leave loading counts towards qualifying earnings, which the
  -- ATO's draft guidance has not finalised.
  total_shortfall numeric(20, 2) NOT NULL DEFAULT 0,
  total_uncertain_shortfall numeric(20, 2) NOT NULL DEFAULT 0,
  below_count integer NOT NULL DEFAULT 0,
  uncertain_count integer NOT NULL DEFAULT 0,
  at_or_above_count integer NOT NULL DEFAULT 0,
  not_checkable_count integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint

-- "This company's super position across the year", which is the panel's query.
CREATE INDEX IF NOT EXISTS payday_super_checks_company_idx
  ON payday_super_checks (company_id);
--> statement-breakpoint

-- 4. One row per period and employee.
--
-- Only the employees worth storing: `below`, `uncertain` and `not_checkable`.
-- An `at_or_above` row is the absence of a finding, it is counted on the check
-- row above, and storing 49 of them a fortnight for every company would be a
-- row per employee per period forever to record that nothing happened. The
-- figures that produced the finding are kept; the full `QeBreakdown` audit
-- trail is not, because it is per component and the register it came from is
-- still there to recompute from.
--
-- No employee_snapshots foreign key: the key there is (period, external id)
-- and a period can hold two rows for one id. This stores the external id, the
-- same way every other per-employee read in the product keys on it.
CREATE TABLE IF NOT EXISTS payday_super_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  payroll_period_id uuid NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
  employee_external_id varchar(100) NOT NULL,
  -- "below" | "uncertain" | "not_checkable"
  outcome varchar(20) NOT NULL,
  -- "info" | "warning". Never "critical": a figure from a file is not a breach.
  severity varchar(10) NOT NULL,
  qualifying_earnings numeric(20, 2) NOT NULL DEFAULT 0,
  qualifying_earnings_low numeric(20, 2) NOT NULL DEFAULT 0,
  expected numeric(20, 2) NOT NULL DEFAULT 0,
  expected_low numeric(20, 2) NOT NULL DEFAULT 0,
  actual numeric(20, 2) NOT NULL DEFAULT 0,
  shortfall numeric(20, 2) NOT NULL DEFAULT 0,
  -- The columns whose qualifying-earnings status the register cannot settle.
  -- Stored, because "uncertain" without them is a figure nobody can act on.
  uncertain_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  message text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint

-- "What did this period find", which is how the panel expands a row.
CREATE INDEX IF NOT EXISTS payday_super_results_period_idx
  ON payday_super_results (payroll_period_id, outcome);
--> statement-breakpoint

-- "What has this employee been short", across the year.
CREATE INDEX IF NOT EXISTS payday_super_results_employee_idx
  ON payday_super_results (company_id, employee_external_id);
