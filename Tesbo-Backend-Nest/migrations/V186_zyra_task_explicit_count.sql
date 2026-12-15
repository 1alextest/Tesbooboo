-- Preserve the existing requested_count as the authoritative numeric task volume.
-- Old tasks and omitted-count requests continue to inherit project range; explicit intent
-- must survive pickup, project-setting changes and feedback even when equal to the default.
ALTER TABLE ai_generation_requests ADD COLUMN explicit_count BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ai_generation_requests ADD CONSTRAINT ai_generation_requests_explicit_count_range
  CHECK (NOT explicit_count OR requested_count BETWEEN 1 AND 50);
