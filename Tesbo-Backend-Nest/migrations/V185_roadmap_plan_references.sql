-- One current milestone per plan. Retargeting never moves evidence to a different snapshot.
CREATE TABLE IF NOT EXISTS roadmap_milestones (
  document_id uuid PRIMARY KEY,
  version_id uuid NOT NULL,
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 160),
  pinned_by uuid NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (version_id, document_id) REFERENCES knowledge_document_versions(id, document_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS roadmap_criterion_evidence (
  version_id uuid NOT NULL REFERENCES knowledge_document_versions(id) ON DELETE CASCADE,
  block_index integer NOT NULL CHECK (block_index >= 0),
  execution_id uuid NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  linked_by uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version_id, block_index, execution_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS roadmap_links_execution ON roadmap_criterion_evidence(execution_id);
CREATE INDEX IF NOT EXISTS roadmap_links_attachment ON roadmap_criterion_evidence(attachment_id);
