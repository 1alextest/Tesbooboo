-- DISC-04/05: private evidence subordinate to the existing native proposal.
-- No new task kind, rule authority, approval, provider, endpoint or consumer grant.
CREATE TABLE native_semantic_proposal_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  project_id UUID NOT NULL,
  actor_id UUID NOT NULL,
  request_key TEXT NOT NULL CHECK (length(request_key) BETWEEN 1 AND 160 AND request_key=btrim(request_key)),
  task_revision BIGINT NOT NULL CHECK (task_revision>=0),
  proposal_revision CHAR(64) NOT NULL CHECK (proposal_revision ~ '^[a-f0-9]{64}$'),
  receipt_digest CHAR(64) NOT NULL CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  plan_digest CHAR(64) NOT NULL CHECK (plan_digest ~ '^[a-f0-9]{64}$'),
  receipt_body JSONB NOT NULL CHECK (
    jsonb_typeof(receipt_body)='object' AND octet_length(receipt_body::text)<=2097152
    AND receipt_body->>'schema' IS NOT DISTINCT FROM 'tesbo-semantic-proposal-receipt/1'
    AND receipt_body->>'projectId' IS NOT DISTINCT FROM project_id::text
    AND receipt_body->>'taskId' IS NOT DISTINCT FROM task_id::text
    AND receipt_body->>'actorId' IS NOT DISTINCT FROM actor_id::text
    AND receipt_body->>'requestKey' IS NOT DISTINCT FROM request_key
    AND receipt_body->>'taskRevision' IS NOT DISTINCT FROM task_revision::text
    AND receipt_body->>'proposalRevision' IS NOT DISTINCT FROM proposal_revision::text
    AND receipt_body->>'planDigest' IS NOT DISTINCT FROM plan_digest::text
  ),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT native_semantic_proposal_receipt_task FOREIGN KEY (task_id,project_id)
    REFERENCES ai_generation_requests(id,project_id) ON DELETE CASCADE,
  CONSTRAINT native_semantic_proposal_receipt_request UNIQUE(task_id,actor_id,request_key)
);

-- Preserve existing parent-task deletion semantics; no individual receipt
-- can be rewritten or deleted while that native task remains present.
CREATE FUNCTION guard_native_semantic_proposal_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM ai_generation_requests r
      WHERE r.id=NEW.task_id AND r.project_id=NEW.project_id
        AND r.task_kind='governed_proposal' AND r.provider='external_proposal'
        AND r.task_status='in_review' AND r.proposal_revision=NEW.task_revision
      FOR SHARE) THEN
      RAISE EXCEPTION 'Semantic receipt requires the exact pending native proposal'
        USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' AND NOT EXISTS (SELECT 1 FROM ai_generation_requests r WHERE r.id=OLD.task_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Native semantic proposal receipts are immutable'
    USING ERRCODE='23514';
END;
$$;

CREATE TRIGGER native_semantic_proposal_receipt_guard
  BEFORE INSERT OR UPDATE OR DELETE ON native_semantic_proposal_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_native_semantic_proposal_receipt();

COMMENT ON TABLE native_semantic_proposal_receipts IS
  'Private server-authored candidate receipt attached to an exact native testcase proposal occurrence. No approval, current reliance, rule admission or ordinary task/AI disclosure.';
