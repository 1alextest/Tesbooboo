import { createHash } from "node:crypto";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { requireHumanReviewPrincipal, type ReviewPrincipal } from "../common/human-review-principal";
import type { DatabaseService } from "../database/database.service";
import type { PoolClient } from "pg";
import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import { normalizeGovernedMetadata } from "../legacy/governed-document-metadata";
import { TESTCASE_APPROVAL_CURRENT_SQL, TESTCASE_APPROVAL_REVISION_SQL } from "../legacy/testcase-edit-revision";
import { reviewSemanticClaims, type SemanticBasis, type SemanticBatchReview, type SemanticClaim, type SemanticSource, type SemanticSourceView } from "./qa-semantic-candidate";
import { assessSemanticRelianceFromCandidates, type CandidateRelianceReceipt, type CandidateRelianceResult, type ReliancePlan } from "./qa-semantic-reliance";

type SelectedKind = "policy" | "user_manual" | "requirement" | "test_case" | "architecture";
export type NativeSemanticSelection = { kind: SelectedKind; id: string };
/** Exact native source locators read alongside the authorized selection.
 * These identify recorded source witnesses, not the truth of a nomination,
 * an authenticated semantic receipt or a grant for a later read. */
export type NativeSemanticSourceWitness = { sourceId: string; sourceRevision: string } & (
  { kind: "knowledge_document"; documentId: string; approvedVersionId: string;
    submittedVersionId: string; contentDigest: string } |
  { kind: "test_case"; testcaseId: string; semanticRevision: string;
    approvalReceiptId: string; approvalReceiptCount: string; statusEpoch: string }
);
export type NativeSemanticRead = { status: "unavailable"; reason: "selection_unavailable" | "source_budget_exceeded" }
  | { status: "available"; purpose: "local_human_review_only"; asOfDate: string; view: SemanticSourceView;
      sourceWitnesses: NativeSemanticSourceWitness[] };

export type NativeSemanticRelianceRead = Extract<NativeSemanticRead,{status:"unavailable"}> |
  { status:"available"; purpose:"local_human_review_only"; asOfDate:string; assessment:CandidateRelianceResult };

export type NativeSemanticNominationRead = Extract<NativeSemanticRead,{status:"unavailable"}> |
  { status:"available"; purpose:"local_human_review_only"; asOfDate:string; nomination:SemanticBatchReview;
    /** Present only after a successful evaluation of the exact selected capture. */
    sourceWitnesses?: NativeSemanticSourceWitness[] };

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const kinds: readonly SelectedKind[] = ["policy", "user_manual", "requirement", "test_case", "architecture"];
const MAX_SOURCES = 50, MAX_TEXT = 100_000, MAX_VIEW = 500_000;
const nonblank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v), "utf16le").digest("hex");
const validDate = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const key = (kind: SelectedKind, id: string) => JSON.stringify([kind, id]);

// These scalar capture fields are written by writeKnowledgeGovernedVersion.
// Require the retained metadata, not only its claimed digest. The optional
// governedMetadata object is compared separately by exact JSONB equality.
const NATIVE_DOCUMENT_CAPTURE_METADATA_SQL = `jsonb_build_object(
  'schemaVersion',1,'projectId',d.project_id,'documentType',d.document_type,
  'folderId',d.folder_id,'sourceProvider',d.source_provider,
  'sourceExternalId',d.source_external_id,'sourceUrl',d.source_url,
  'sourceRole',d.source_role,'isReadOnly',d.is_read_only)`;

/** Only selected, current approved native records. This is NOT the RAG/AI
 * context query; policy/manual exposure to AI remains closed. The existing
 * human project authority lock and a single authorized source statement
 * bind the result to the same membership generations and source snapshot. */
export const NATIVE_SEMANTIC_READ_SQL = `
WITH allowed AS MATERIALIZED (
  SELECT p.id, p.organization_id, pm.id AS project_membership_id, om.id AS organization_membership_id
  FROM projects p
  JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2
  JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2
  JOIN users u ON u.id=$2 AND u.active_organization_id=p.organization_id
  WHERE p.id=$1 AND p.archived_at IS NULL
    AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
    AND (to_jsonb(p)->>'deleted_at') IS NULL
    AND (to_jsonb(pm)->>'deleted_at') IS NULL AND (to_jsonb(om)->>'deleted_at') IS NULL
), document_candidates AS NOT MATERIALIZED (
  SELECT d.id::text AS id, d.project_id::text AS project_id, d.folder_id, d.title,
    d.content_json, d.content_html, d.content_text, d.document_type, d.source_provider,
    d.source_external_id,d.source_url,d.source_role,d.is_read_only,d.governed_metadata,
    d.reviewed_by::text AS reviewed_by, v.id::text AS version_id,
    jsonb_build_object('contentDigest',v.snapshot_metadata->>'contentDigest',
      'actorKind',v.snapshot_metadata->>'actorKind','actorId',v.snapshot_metadata->>'actorId',
      'projectId',v.snapshot_metadata->>'projectId','documentType',v.snapshot_metadata->>'documentType',
      'authority',v.snapshot_metadata->>'authority',
      'sourceVersionId',v.snapshot_metadata->>'sourceVersionId') AS snapshot_metadata,
    CASE WHEN d.document_type='requirement_note'
         THEN d.content_json::text ELSE d.content_text END AS representation,
    (octet_length(COALESCE(d.content_text,''))+octet_length(COALESCE(d.content_html,''))+
      octet_length(COALESCE(d.content_json::text,''))+octet_length(d.governed_metadata::text)>400000) AS payload_exceeded
  FROM knowledge_documents d JOIN allowed a ON a.id=d.project_id AND a.organization_id=d.organization_id
  JOIN knowledge_document_versions v ON v.id=d.reviewed_version_id AND v.document_id=d.id
  WHERE d.id=ANY($3::uuid[]) AND d.document_type IN ('requirement_note','policy','user_manual','architecture')
    AND d.is_deleted=false AND d.source_provider IS NULL AND d.status='approved'
    AND d.reviewed_by IS NOT NULL AND d.reviewed_at IS NOT NULL
    AND v.snapshot_kind='approved' AND v.created_by=d.reviewed_by
    AND v.title IS NOT DISTINCT FROM d.title AND v.content_json IS NOT DISTINCT FROM d.content_json
    AND v.content_html IS NOT DISTINCT FROM d.content_html AND v.content_text IS NOT DISTINCT FROM d.content_text
    AND v.snapshot_metadata @> jsonb_build_object('actorKind','human_session','actorId',d.reviewed_by)
    AND v.snapshot_metadata @> ${NATIVE_DOCUMENT_CAPTURE_METADATA_SQL}
    AND COALESCE(v.snapshot_metadata->'governedMetadata','{}'::jsonb)=d.governed_metadata
    AND v.snapshot_metadata->>'authority'=CASE WHEN d.document_type='requirement_note' THEN 'requirement_review' ELSE 'governed_document_review' END
    -- Both approval writers require the latest submission at decision time.
    -- Verify the exact captured context and preceding submission, not merely
    -- a same-document ID or a copied digest. Later history does not rewrite
    -- which submission was latest when this decision was recorded.
    AND EXISTS (SELECT 1 FROM knowledge_document_versions submitted WHERE submitted.document_id=d.id
      AND submitted.snapshot_kind='submitted' AND submitted.id::text=v.snapshot_metadata->>'sourceVersionId'
      AND submitted.version_number < v.version_number
      AND submitted.title IS NOT DISTINCT FROM v.title
      AND submitted.content_json IS NOT DISTINCT FROM v.content_json
      AND submitted.content_html IS NOT DISTINCT FROM v.content_html
      AND submitted.content_text IS NOT DISTINCT FROM v.content_text
      AND submitted.snapshot_metadata->>'contentDigest'=v.snapshot_metadata->>'contentDigest'
      AND submitted.snapshot_metadata @> ${NATIVE_DOCUMENT_CAPTURE_METADATA_SQL}
      AND COALESCE(submitted.snapshot_metadata->'governedMetadata','{}'::jsonb)=d.governed_metadata
      AND (submitted.snapshot_metadata->>'authority'='candidate' OR
        (d.document_type='requirement_note' AND submitted.snapshot_metadata->>'authority'='requirement_candidate'))
      -- The native writer records the same actor in both fields. Do not
      -- certify a conflicting attribution; a nullable historical creator
      -- remains a limited predecessor, not an authenticated actor witness.
      AND (submitted.created_by IS NULL OR
        submitted.snapshot_metadata->>'actorId'=submitted.created_by::text)
      -- Match the actual producer contracts. Generic policy/manual submission
      -- historically permits an unspecified principal ('unknown'); that
      -- is not a human authentication witness. Preserve generic requirement
      -- candidate compatibility without inventing an authority assertion.
      AND CASE WHEN d.document_type='architecture' OR
          submitted.snapshot_metadata->>'authority'='requirement_candidate'
        THEN submitted.snapshot_metadata->>'actorKind'='human_session'
        WHEN d.document_type IN ('policy','user_manual')
        THEN submitted.snapshot_metadata->>'actorKind' IN ('human_session','unknown')
        ELSE TRUE END
      AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions newer
        WHERE newer.document_id=d.id AND newer.snapshot_kind='submitted'
          AND newer.version_number>submitted.version_number AND newer.version_number<v.version_number))
    AND d.governed_metadata IS NOT NULL
), documents AS MATERIALIZED (
  -- Preserve the exact selected identity after the native authorization and
  -- approval predicates, but never transfer an oversized document's content.
  -- A marker describes a resource refusal, not a verified source witness.
  SELECT d.id, CASE WHEN d.payload_exceeded THEN
    jsonb_build_object('id',d.id,'project_id',d.project_id,'document_type',d.document_type,
      'payload_exceeded',true,'governed_metadata',CASE
        WHEN octet_length(d.governed_metadata::text)<=400000 THEN d.governed_metadata ELSE NULL END)
    ELSE to_jsonb(d)-'payload_exceeded' END AS payload
  FROM document_candidates d
), case_candidates AS MATERIALIZED (
  SELECT testcases.id::text AS id, testcases.project_id::text AS project_id,
    ${TESTCASE_APPROVAL_REVISION_SQL} AS version_id,
    jsonb_build_object('title',testcases.title,'description',testcases.description,
      'preconditions',testcases.preconditions,'postconditions',testcases.postconditions,
      'steps',testcases.steps,'testData',testcases.test_data)::text AS representation
  FROM testcases JOIN allowed a ON a.id=testcases.project_id
  WHERE testcases.id=ANY($4::uuid[]) AND testcases.deleted_at IS NULL AND ${TESTCASE_APPROVAL_CURRENT_SQL}
), qualified_cases AS NOT MATERIALIZED (
  -- The native approval predicate above determines current case eligibility.
  -- The receipt population and the latest pre-approval status history witness
  -- are separate readback basis: content equality is not occurrence equality.
  -- Do not infer a new decision or uninterrupted authority from these witnesses.
  SELECT c.*, receipt.approval_receipt_id, receipt.approval_receipt_count,
    history.status_epoch
  FROM case_candidates c
  JOIN LATERAL (
    SELECT r.id::text AS approval_receipt_id, (count(*) OVER ())::text AS approval_receipt_count
    FROM testcase_approval_receipts r
    WHERE r.testcase_id=c.id::uuid AND r.project_id=c.project_id::uuid
      AND r.principal_kind='human_session' AND r.reviewed_snapshot IS NOT NULL
      AND r.semantic_revision=c.version_id
    ORDER BY r.created_at DESC, r.id DESC LIMIT 1
  ) receipt ON TRUE
  JOIN LATERAL (
    SELECT v.version::text AS status_epoch FROM testcase_versions v
    WHERE v.testcase_id=c.id::uuid AND v.snapshot->>'id'=c.id
      AND v.snapshot->>'project_id'=c.project_id
      AND v.snapshot->>'status' IS NOT NULL AND v.snapshot->>'status'<>'Approved'
    ORDER BY v.version DESC LIMIT 1
  ) history ON TRUE
), cases AS MATERIALIZED (
  SELECT c.id, CASE WHEN octet_length(c.representation)>400000 THEN
    jsonb_build_object('id',c.id,'project_id',c.project_id,'version_id',c.version_id,
      'approval_receipt_id',c.approval_receipt_id,'approval_receipt_count',c.approval_receipt_count,
      'status_epoch',c.status_epoch,'payload_exceeded',true)
    ELSE to_jsonb(c) END AS payload
  FROM qualified_cases c
), budget AS MATERIALIZED (
  SELECT COALESCE((SELECT sum(octet_length(d.payload::text)) FROM documents d),0)+
    COALESCE((SELECT sum(octet_length(c.payload::text)) FROM cases c),0)>2000000 AS exceeded
)
SELECT project_membership_id::text AS project_membership_id,
  organization_membership_id::text AS organization_membership_id, budget.exceeded AS budget_exceeded,
  CASE WHEN budget.exceeded THEN '[]'::jsonb ELSE
    COALESCE((SELECT jsonb_agg(d.payload ORDER BY d.id) FROM documents d),'[]'::jsonb) END AS documents,
  CASE WHEN budget.exceeded THEN '[]'::jsonb ELSE
    COALESCE((SELECT jsonb_agg(c.payload ORDER BY c.id) FROM cases c),'[]'::jsonb) END AS cases
FROM allowed CROSS JOIN budget`;

type ReadRow = { project_membership_id: string; organization_membership_id: string; budget_exceeded: boolean;
  documents: Array<Record<string, unknown>>; cases: Array<Record<string, unknown>> };

/** Server-internal human review only. Not registered as a module/controller/tool.
 * No model call, embedding, automatic extraction, data transfer, or write. Callers
 * must not route this view to a provider or background service. A later reliance
 * or disclosure requires a fresh authorized read, not a cached view. */
export interface NativeSemanticProjectAuthority {
  requireCurrentProjectAuthority(client: PoolClient, projectId: string, userId: string): Promise<unknown>;
}

export class QaSemanticNativeReader {
  constructor(private readonly db: DatabaseService, private readonly authority: NativeSemanticProjectAuthority) {}

  async readForHuman(projectId: string, userId: string | null | undefined, principal: ReviewPrincipal | undefined,
    selected: readonly NativeSemanticSelection[], methodRevision: string, asOfDate: string, transaction?:PoolClient): Promise<NativeSemanticRead> {
    return this.withSelection(projectId,userId,principal,selected,methodRevision,asOfDate,read=>read,transaction);
  }

  /** Nominate from explicit interpretation hypotheses against a fresh authorized
   * native capture. The expected basis comes from the earlier review read; the
   * caller cannot supply or replace the source text. The existing classifier
   * validates the complete bounded claim inventory before producing candidates.
   * This server-internal human-review result may contain exact authorized quotes,
   * not a complete project scan, authenticated durable receipt, accepted relation,
   * rule admission, or grant for later disclosure. Do not send it to a provider. */
  async nominateForHuman(projectId: string, userId: string | null | undefined, principal: ReviewPrincipal | undefined,
    selected: readonly NativeSemanticSelection[], methodRevision: string, asOfDate: string,
    expected: SemanticBasis, claims: readonly SemanticClaim[], transaction?:PoolClient): Promise<NativeSemanticNominationRead> {
    return this.withSelection<NativeSemanticNominationRead>(projectId,userId,principal,selected,methodRevision,asOfDate,
      read=>{
        if(read.status==="unavailable")return read;
        const nomination=reviewSemanticClaims(read.view,expected,claims);
        return {status:"available",purpose:read.purpose,asOfDate:read.asOfDate,nomination,
          ...(nomination.status==="evaluated"?{sourceWitnesses:read.sourceWitnesses}:{})};
      },transaction);
  }

  /** Server-internal, synchronous assessment within the same native read transaction.
   * Plan and receipt authenticity must already be established by their independently
   * authorized owner. No independently admitted rule read is wired to this reader;
   * derived reliance therefore remains unavailable (or known stale), even when its
   * conditional premises are current. No source text escapes this assessment method.
   * asOfDate is the selected effective date, not attestation of today's state.
   * This is a snapshot result, not a grant for a later disclosure or durable effect. */
  async assessForHuman(projectId: string, userId: string | null | undefined, principal: ReviewPrincipal | undefined,
    selected: readonly NativeSemanticSelection[], methodRevision: string, asOfDate: string,
    plan: ReliancePlan, trustedPlanDigest: unknown,
    receipts: readonly CandidateRelianceReceipt[]): Promise<NativeSemanticRelianceRead> {
    return this.withSelection<NativeSemanticRelianceRead>(projectId,userId,principal,selected,methodRevision,asOfDate,
      read=>read.status==="unavailable"?read:{status:"available",purpose:read.purpose,asOfDate:read.asOfDate,
        assessment:assessSemanticRelianceFromCandidates(plan,trustedPlanDigest,read.view,receipts)});
  }

  private async withSelection<T>(projectId: string, userId: string | null | undefined, principal: ReviewPrincipal | undefined,
    selected: readonly NativeSemanticSelection[], methodRevision: string, asOfDate: string,
    consume: (read:NativeSemanticRead)=>T, transaction?:PoolClient): Promise<T> {
    requireHumanReviewPrincipal(principal);
    if (!userId) throw new ForbiddenException({ error: "Current human project membership required" });
    if (typeof projectId !== "string" || !UUID.test(projectId) || typeof userId !== "string" || !UUID.test(userId) || !Array.isArray(selected) || selected.length < 1 ||
        selected.length > MAX_SOURCES || !nonblank(methodRevision) || methodRevision.length > 512 ||
        methodRevision.trim() !== methodRevision || !validDate(asOfDate) ||
        // Current native identities only; never discard unsupported version/scope constraints.
        Array.from(selected).some(s => !s || typeof s !== "object" || Array.isArray(s) ||
          Object.keys(s).length !== 2 || !Object.prototype.hasOwnProperty.call(s,"kind") ||
          !Object.prototype.hasOwnProperty.call(s,"id") ||
          !kinds.includes(s.kind) || typeof s.id !== "string" || !UUID.test(s.id)) ||
        new Set(selected.map(s => key(s.kind,s.id))).size !== selected.length) {
      throw new BadRequestException({ error: "Supply a bounded exact native source selection and review basis" });
    }
    const selection = selected.map(s => ({ kind: s.kind, id: s.id })).sort((a,b) => key(a.kind,a.id).localeCompare(key(b.kind,b.id)));
    const read=async(client:PoolClient)=>{
      await this.authority.requireCurrentProjectAuthority(client, projectId, userId);
      const row = (await client.query<ReadRow>(NATIVE_SEMANTIC_READ_SQL, [projectId,userId,
        selection.filter(s => s.kind !== "test_case").map(s => s.id),
        selection.filter(s => s.kind === "test_case").map(s => s.id)])).rows[0];
      if (!row || !nonblank(row.project_membership_id) || !nonblank(row.organization_membership_id))
        throw new ForbiddenException({ error: "Current human project membership required" });
      return consume(projectNativeSemanticSelection(projectId, userId, selection, methodRevision, asOfDate, row));
    };
    // A native proposal owner may supply its own open transaction. Recheck
    // authority and read sources there; never create a second snapshot.
    return transaction?read(transaction):this.db.transaction(read);
  }
}

/** Project only exact authorized source records. Missing, rejected, draft, stale,
 * future or expired selected items invalidate the whole selected view. Completeness
 * means the explicit selection only, not the project or upstream corpus. Project-shared
 * approved architecture is descriptive human review context; it is not runtime
 * evidence or an accepted requirement and does not open any AI/agent source path.
 * The representation is requirement JSON, governed-document stored text, or selected case
 * authoring fields. Other source fields bind the revision but are not all interpreted;
 * approval and date eligibility do not establish applicability to a proposed claim. */
export function projectNativeSemanticSelection(projectId: string, userId: string,
  selection: readonly NativeSemanticSelection[], methodRevision: string, asOfDate: string, row: ReadRow): NativeSemanticRead {
  const unavailable = (): NativeSemanticRead => ({ status: "unavailable", reason: "selection_unavailable" });
  if (row.budget_exceeded === true) return { status: "unavailable", reason: "source_budget_exceeded" };
  if (row.budget_exceeded !== false || !Array.isArray(row.documents) || !Array.isArray(row.cases) ||
      row.documents.length + row.cases.length !== selection.length) return unavailable();
  const sources = new Map<string,SemanticSource>();
  const witnesses = new Map<string,NativeSemanticSourceWitness>();
  const oversized = new Set<string>();
  let chars=0, capacityExceeded=false;
  const applicable=(kind:SelectedKind, metadata:unknown)=>{
    if(kind==="requirement"||kind==="test_case")return true;
    try {
      const governed=normalizeGovernedMetadata(metadata,kind);
      const effectivity=governed.effectivity as {from:string|null;to:string|null};
      return !((effectivity.from&&effectivity.from>asOfDate)||(effectivity.to&&effectivity.to<asOfDate));
    } catch { return false; }
  };
  for (const d of row.documents) {
    const kind = d.document_type === "requirement_note" ? "requirement" : d.document_type;
    if (kind !== "requirement" && kind !== "policy" && kind !== "user_manual" && kind !== "architecture") return unavailable();
    if(d.project_id!==projectId||typeof d.id!=="string"||!UUID.test(d.id))return unavailable();
    const id=key(kind,d.id);
    if(sources.has(id)||oversized.has(id))return unavailable();
    if(d.payload_exceeded===true){
      if(!applicable(kind,d.governed_metadata))return unavailable();
      oversized.add(id);
      continue;
    }
    if (typeof d.version_id !== "string" || !UUID.test(d.version_id) ||
        !nonblank(d.representation) || !d.snapshot_metadata || typeof d.snapshot_metadata !== "object") return unavailable();
    const metadata = d.snapshot_metadata as Record<string,unknown>;
    // SQL verifies exact approved snapshot and actor; recompute native full content
    // digest, including source metadata and governed policy/manual metadata.
    if (typeof metadata.sourceVersionId !== "string" || !UUID.test(metadata.sourceVersionId) ||
        metadata.sourceVersionId === d.version_id ||
        typeof metadata.contentDigest !== "string" || metadata.contentDigest !== knowledgeDocumentContentDigest(d) ||
        metadata.actorKind !== "human_session" || metadata.actorId !== d.reviewed_by ||
        metadata.projectId !== projectId || metadata.documentType !== d.document_type ||
        metadata.authority !== (kind === "requirement" ? "requirement_review" : "governed_document_review")) return unavailable();
    if(!applicable(kind,d.governed_metadata))return unavailable();
    const sourceRevision=digest([d.version_id,metadata.contentDigest]);
    sources.set(id,{ id, projectId, kind, originId: JSON.stringify(["knowledge_document",projectId,d.id]),
      version:sourceRevision, text:d.representation });
    // The native approval row is immutable; its sourceVersionId is checked
    // against the exact submitted predecessor in the authorized SQL statement.
    witnesses.set(id,{kind:"knowledge_document",sourceId:id,sourceRevision,documentId:d.id,
      approvedVersionId:d.version_id,submittedVersionId:metadata.sourceVersionId,contentDigest:metadata.contentDigest});
  }
  for(const c of row.cases) {
    if(c.project_id!==projectId || typeof c.id!=="string" || !UUID.test(c.id) ||
       typeof c.version_id!=="string" || !/^[a-f0-9]{64}$/.test(c.version_id) ||
       typeof c.approval_receipt_id!=="string" || !UUID.test(c.approval_receipt_id) ||
       typeof c.approval_receipt_count!=="string" || !/^[1-9][0-9]*$/.test(c.approval_receipt_count) ||
       typeof c.status_epoch!=="string" || !/^[1-9][0-9]*$/.test(c.status_epoch)) return unavailable();
    const id=key("test_case",c.id);
    if(sources.has(id)||oversized.has(id))return unavailable();
    if(c.payload_exceeded===true){oversized.add(id);continue;}
    if(!nonblank(c.representation))return unavailable();
    // The native content digest is retained as one input, not the whole
    // reliance revision. A new receipt or observed status occurrence changes
    // this source basis even when its interpretation text is identical.
    // Older content-only candidate receipts must requalify; do not rewrite them.
    const sourceRevision=digest(["tesbo-native-case-basis-v2",c.version_id,c.approval_receipt_id,
      c.approval_receipt_count,c.status_epoch]);
    sources.set(id,{id,projectId,kind:"test_case",originId:JSON.stringify(["test_case",projectId,c.id]),
      version:sourceRevision,text:c.representation});
    witnesses.set(id,{kind:"test_case",sourceId:id,sourceRevision,testcaseId:c.id,semanticRevision:c.version_id,
      approvalReceiptId:c.approval_receipt_id,approvalReceiptCount:c.approval_receipt_count,statusEpoch:c.status_epoch});
  }
  const ordered: SemanticSource[]=[];
  const sourceWitnesses: NativeSemanticSourceWitness[]=[];
  for(const s of selection){
    const id=key(s.kind,s.id);
    if(oversized.has(id)){capacityExceeded=true;continue;}
    const source=sources.get(id), witness=witnesses.get(id);
    if(!source||!witness) return unavailable();
    chars+=source.text.length;
    if(source.text.length>MAX_TEXT || chars>MAX_VIEW)capacityExceeded=true;
    ordered.push(source);
    sourceWitnesses.push(witness);
  }
  // Complete the exact typed selection check before classifying per-source or
  // character capacity. No marker can become a source, revision or witness.
  if(capacityExceeded)return {status:"unavailable",reason:"source_budget_exceeded"};
  const scopeFingerprint=digest(["tesbo-native-human-review-v1",projectId,userId,row.project_membership_id,row.organization_membership_id,
    selection.map(s=>key(s.kind,s.id)),asOfDate]);
  const revision=digest(ordered.map(s=>[s.id,s.version,s.originId,digest(s.text)]));
  return {status:"available",purpose:"local_human_review_only",asOfDate,
    view:{basis:{projectId,scopeFingerprint,revision,methodRevision},inventory:"complete",sources:ordered},sourceWitnesses};
}
