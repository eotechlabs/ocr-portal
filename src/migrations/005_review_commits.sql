-- Historical jobs have no reliable snapshot. Keep their metadata nullable.
ALTER TABLE review_jobs
  ADD COLUMN IF NOT EXISTS base_sha TEXT,
  ADD COLUMN IF NOT EXISTS head_sha TEXT,
  ADD COLUMN IF NOT EXISTS source_repository TEXT;
