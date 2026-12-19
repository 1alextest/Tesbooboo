-- Extend the existing V150 native embedding admission timestamp to KB source owners.
-- Nullable operational state: no authored revisions, approval receipts, indexes or
-- historic queue generations are invented. Existing editRevision already excludes
-- embedding_queued_at. The normal boot sweep re-admits pending/queued/processing KB
-- sources; no new corpus-wide reindex is triggered by this migration.
ALTER TABLE knowledge_documents ADD COLUMN embedding_queued_at TIMESTAMPTZ;
ALTER TABLE knowledge_files ADD COLUMN embedding_queued_at TIMESTAMPTZ;
COMMENT ON COLUMN knowledge_documents.embedding_queued_at IS 'Last native embedding admission; operational generation, not an authored revision.';
COMMENT ON COLUMN knowledge_files.embedding_queued_at IS 'Last native embedding admission; operational generation, not an authored revision.';
