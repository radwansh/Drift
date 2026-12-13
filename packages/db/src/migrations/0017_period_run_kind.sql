-- Review PR 12.7: a supplementary run with the same dates must not replace the
-- regular one.
--
-- `dedupePeriods` and the annual router's `valid_periods` CTE both keep only
-- the newest upload per (period_type, period_start, period_end). That is right
-- for a corrected re-upload and silently wrong for a supplementary run: the US
-- March 2026 bonus was paid as a separate run carrying the regular period's own
-- dates, 22 Feb–7 Mar 2026, so the annual view and the Employee File kept the
-- 80,090.00 bonus run and dropped 129,502.95 of regular gross. The only trace
-- was an info line reading "1 superseded upload ignored".
--
-- NULL is meaningful and is the default: a period uploaded before this column
-- existed has no stored kind, and reporting it as "regular" would be a guess.
-- Both de-duplication paths keep today's rule for a NULL.
ALTER TABLE payroll_periods ADD COLUMN IF NOT EXISTS run_kind varchar(20);

DO $$
BEGIN
  ALTER TABLE payroll_periods
    ADD CONSTRAINT payroll_periods_run_kind_valid
    CHECK (run_kind IS NULL OR run_kind IN ('regular', 'supplementary', 'replacement'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN duplicate_table THEN NULL;
END $$;
