ALTER TABLE users ADD COLUMN preferred_llm_provider TEXT;

-- Completed reviews predating this migration have no known provider or model.
ALTER TABLE review_jobs
  ADD COLUMN llm_provider TEXT,
  ADD COLUMN llm_model TEXT,
  ADD CONSTRAINT review_llm_pair CHECK ((llm_provider IS NULL) = (llm_model IS NULL));
