-- Review PR 7.5: what the comparison's two periods are to each other.
--
-- `comparisons.run` checked that both periods belonged to the company and
-- nothing else, so the US comparison from 26 Jul–8 Aug to 23 Aug–5 Sep 2026 —
-- which spans the one fortnight nobody uploaded — read like any other. The
-- variance covers four weeks and was presented as a fortnight's movement.
--
-- Stored on the run rather than recomputed on read, because the answer depends
-- on which periods existed when the comparison was made: a register uploaded
-- for the gap afterwards must not silently rewrite the history of a comparison
-- that was run across it. The Detailed View and the workbook read this column.
--
-- Idempotent by rule; see migrations/README.md.
ALTER TABLE comparison_runs
  ADD COLUMN IF NOT EXISTS pair_span jsonb;

COMMENT ON COLUMN comparison_runs.pair_span IS
  'Review PR 7.5: { sameCadence, skipped: [{start,end,label,code,periodType}] } as measured when the run was made. NULL for a row written before migration 0019 — not "adjacent", which would be a guess.';
