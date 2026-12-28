-- The request ID belongs to one user's launch. Existing and API-only jobs may omit it.
ALTER TABLE review_jobs
  ADD COLUMN request_id UUID,
  ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN lease_until TIMESTAMPTZ,
  ADD CONSTRAINT review_jobs_user_request_unique UNIQUE (user_id, request_id);

-- A worker from before the upgrade could die between saving a result and
-- setting the final status. Preserve that result instead of running OCR twice.
UPDATE review_jobs j
   SET status = CASE WHEN r.exit_code = 0 THEN 'completed' ELSE 'failed' END,
       finished_at = r.created_at,
       duration_seconds = round(extract(epoch FROM r.created_at - j.started_at))
  FROM (SELECT DISTINCT ON (review_job_id) review_job_id, exit_code, created_at
          FROM review_results ORDER BY review_job_id, id DESC) r
 WHERE j.id = r.review_job_id AND j.status = 'running';
