-- Review PR 12.3: a payroll manager's own note on an anomaly, which has to
-- outlive the comparison run that raised it.
--
-- The natural key is deliberately NOT the run id. `comparisons.run` recomputes
-- a pair whenever a period is re-ingested (review PR 12.1), and a re-run that
-- lost every "checked, this is the commission cycle" would make the review
-- feature useless exactly when it matters — the second look at a corrected
-- register. The key is the thing the flag is *about*: this company, this pair
-- of periods, this employee, this kind of flag.
--
-- Idempotent by rule: every file here has to survive a re-run, because drizzle
-- keys `__drizzle_migrations` on a hash of the file contents.

CREATE TABLE IF NOT EXISTS anomaly_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- The pair, by period id rather than by run. Periods are the durable thing;
  -- a run is a computation over them.
  current_period_id uuid NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
  previous_period_id uuid NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
  -- `employee_snapshots.employee_external_id`, the key the whole product uses
  -- for a person. Not a users row: these are payroll records, not accounts.
  employee_external_id varchar(100) NOT NULL,
  -- The anomaly's `type`, e.g. `net_change_beyond_tolerance`. Not constrained
  -- to a list: the detector's vocabulary grows, and a CHECK here would make
  -- adding a rule a migration.
  flag_type varchar(100) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'open',
  -- What the person concluded. Free text, and the reason this table exists at
  -- all rather than a boolean column somewhere.
  note text,
  reviewed_by_id uuid REFERENCES users(id),
  reviewed_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

DO $$
BEGIN
  ALTER TABLE anomaly_reviews
    ADD CONSTRAINT anomaly_reviews_status_check
    CHECK (status IN ('open', 'reviewed', 'accepted'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN duplicate_table THEN NULL;
END $$;

-- One review per flag. `ON CONFLICT` on this is how setting a status is an
-- upsert rather than a read-then-write.
DO $$
BEGIN
  ALTER TABLE anomaly_reviews
    ADD CONSTRAINT anomaly_reviews_flag_unique
    UNIQUE (company_id, current_period_id, previous_period_id, employee_external_id, flag_type);
EXCEPTION
  WHEN duplicate_object THEN NULL;
  -- 42P07: adding a UNIQUE whose backing index already exists raises this, not
  -- duplicate_object.
  WHEN duplicate_table THEN NULL;
END $$;

-- The read is always "every review for this pair", which is what the panel and
-- the exposure tile both ask for.
CREATE INDEX IF NOT EXISTS anomaly_reviews_pair_idx
  ON anomaly_reviews (company_id, current_period_id, previous_period_id);
