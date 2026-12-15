import { createHash } from "node:crypto";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { requireHumanReviewPrincipal, type ReviewPrincipal } from "../common/human-review-principal";
import type { DatabaseService } from "../database/database.service";
import type { PoolClient } from "pg";
import { API_TOKEN_CURRENT_GENERATION_SQL } from "../auth/api-token.service";
import { hasApprovedMcpToolPermission, isOAuthMcpGrant, readMcpAccess, RUNTIME_CANDIDATE_DISCOVERY_TOOL } from "../mcp/mcp-access";
import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import type { NativeSemanticProjectAuthority } from "./qa-semantic-native-reader";
import { reconcileRuntimeObservation, parseRuntimeObservation, type RuntimeObservation, type RuntimeObservationScope } from "./runtime-observation-reconciliation";

export const RUNTIME_CANDIDATE_SCHEMA = "tesbo-runtime-observation-candidate/1";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_HISTORY = 64;
const MAX_BODY_BYTES = 8192;
const MAX_SNAPSHOT_BYTES = 65_536;
const DIGEST = /^[a-f0-9]{64}$/;

export interface NativeObservationRef { documentId: string; versionId: string }
export interface NativeObservationVersionRow extends NativeObservationRef {
  projectId: string;
  body: string;
  title: string;
  contentJson: unknown;
  contentHtml: string | null;
  snapshotMetadata: unknown;
}
export interface NativeObservationReadRow {
  projectMembershipId: string;
  organizationMembershipId: string;
  versions: NativeObservationVersionRow[];
}
export type NativeObservationReview =
  | { status: "unavailable"; reason: "selection_unavailable" | "invalid_candidate_or_conflicting_identity" }
  | {
      status: "candidate_only";
      purpose: "local_human_review_only";
      historyCompleteness: "unknown";
      disposition: "reported_replay_in_selection" | "reported_identity_or_effect_conflict" |
        "reported_conflicting_history" | "history_incomplete" | "context_unknown" | "limited_observation";
      sources: Array<NativeObservationRef & { bodySha256: string }>;
      reportedEvidenceIds: string[];
      /** Selected history versions related to the comparison, not verified runtime evidence. */
      reportedRelatedSources: Array<NativeObservationRef & { bodySha256: string; reportedEvidenceId: string }>;
      authorityAssertion: "none";
      coverageAssertion: "none";
      removalAssertion: "none";
      repairAuthorization: "none";
    };

function invalidSelection(): never {
  throw new BadRequestException({ error: "Select an exact bounded runtime candidate version and distinct history versions" });
}
function uuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function ref(raw: unknown): NativeObservationRef {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidSelection();
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).length !== 2 || !Object.prototype.hasOwnProperty.call(r, "documentId") ||
      !Object.prototype.hasOwnProperty.call(r, "versionId") || !uuid(r.documentId) || !uuid(r.versionId)) invalidSelection();
  return { documentId: r.documentId, versionId: r.versionId };
}
const key = (r: NativeObservationRef) => JSON.stringify([r.documentId, r.versionId]);
function selection(incoming: unknown, history: unknown): NativeObservationRef[] {
  if (!Array.isArray(history) || history.length > MAX_HISTORY) invalidSelection();
  const selected = [ref(incoming), ...Array.from(history, ref)];
  if (new Set(selected.map(r => r.versionId)).size !== selected.length) invalidSelection();
  return selected;
}

/** Native KB is the owner of submitted versions. This projection neither
 * creates an observation store nor admits client claims as verified evidence.
 * Current human access and selected version rows share one read statement;
 * the existing project authority owner is locked on the same transaction.
 */
const NATIVE_RUNTIME_ALLOWED = `WITH allowed AS MATERIALIZED (
  SELECT p.id, p.organization_id, pm.id AS project_membership_id, om.id AS organization_membership_id
    FROM projects p
    JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2
    JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2
    JOIN users u ON u.id=$2 AND u.active_organization_id=p.organization_id
   WHERE p.id=$1 AND p.archived_at IS NULL
     AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
     AND (to_jsonb(p)->>'deleted_at') IS NULL
     AND (to_jsonb(pm)->>'deleted_at') IS NULL AND (to_jsonb(om)->>'deleted_at') IS NULL
)`;
const NATIVE_RUNTIME_DOCUMENT_PREDICATE = `d.is_deleted=false AND d.document_type='ai_memory' AND d.source_provider IS NULL`;
function nativeRuntimeSubmittedVersionPredicate(projectColumn: "d.project_id" | "a.id"): string {
  return `v.snapshot_kind='submitted' AND v.submission_key IS NOT NULL
     AND v.created_by IS NOT NULL
     AND v.snapshot_metadata @> jsonb_build_object('authority','candidate','projectId',${projectColumn},'documentType','ai_memory')
     AND v.snapshot_metadata->>'actorKind' IN ('human_session','api_token')
     AND v.snapshot_metadata->>'actorId'=v.created_by::text
     AND v.snapshot_metadata->>'sourceProvider' IS NULL`;
}
const NATIVE_RUNTIME_VERSION_PREDICATE = `${NATIVE_RUNTIME_DOCUMENT_PREDICATE}
     AND ${nativeRuntimeSubmittedVersionPredicate("d.project_id")}`;


/** The parameter slots are fixed by the two server-owned statements below. */
function nativeSnapshotWithinBudget(bodyLimit: "$4" | "$5", snapshotLimit: "$5" | "$8"): string {
  return `octet_length(v.content_text)<=${bodyLimit}
     AND octet_length(v.content_text) + octet_length(v.title)
       + octet_length(COALESCE(v.content_json::text,'')) + octet_length(COALESCE(v.content_html,''))
       + octet_length(v.snapshot_metadata::text)<=${snapshotLimit}`;
}

export const NATIVE_RUNTIME_CANDIDATE_READ_SQL = `
${NATIVE_RUNTIME_ALLOWED}, versions AS MATERIALIZED (
  SELECT d.id::text AS "documentId", v.id::text AS "versionId",
         d.project_id::text AS "projectId", v.content_text AS body,
         v.title, v.content_json AS "contentJson", v.content_html AS "contentHtml",
         v.snapshot_metadata AS "snapshotMetadata"
    FROM jsonb_to_recordset($3::jsonb) AS s("documentId" uuid, "versionId" uuid)
    JOIN knowledge_documents d ON d.id=s."documentId"
    JOIN allowed a ON a.id=d.project_id AND a.organization_id=d.organization_id
    JOIN knowledge_document_versions v ON v.document_id=d.id AND v.id=s."versionId"
   WHERE ${NATIVE_RUNTIME_VERSION_PREDICATE}
     AND ${nativeSnapshotWithinBudget("$4", "$5")}
)
SELECT a.project_membership_id::text AS "projectMembershipId",
       a.organization_membership_id::text AS "organizationMembershipId",
       COALESCE((SELECT jsonb_agg(to_jsonb(v) ORDER BY v."versionId") FROM versions v),'[]'::jsonb) AS versions
  FROM allowed a
`;

/** The selected incoming native version is the anchor. Only earlier versions of
 * that same document are considered, ordered by the existing unique
 * (document_id, version_number) key, not by an agent's observedAt claim.
 * A sentinel detects truncation. Oversized or malformed retained candidate
 * bodies within the selected window must not silently disappear. */
export const NATIVE_RUNTIME_HISTORY_READ_SQL = `
${NATIVE_RUNTIME_ALLOWED}, anchor AS MATERIALIZED (
  SELECT d.id AS document_id, v.id AS version_id, v.version_number
    FROM knowledge_documents d JOIN allowed a ON a.id=d.project_id AND a.organization_id=d.organization_id
    JOIN knowledge_document_versions v ON v.document_id=d.id
   WHERE d.id=$3::uuid AND v.id=$4::uuid AND ${NATIVE_RUNTIME_VERSION_PREDICATE}
), prior_window AS MATERIALIZED (
  SELECT v.id AS version_id, v.version_number
    FROM anchor k
    JOIN knowledge_documents d ON d.id=k.document_id
    JOIN knowledge_document_versions v ON v.document_id=d.id AND v.version_number<k.version_number
   WHERE ${NATIVE_RUNTIME_VERSION_PREDICATE}
   ORDER BY v.version_number DESC LIMIT $6
), selected AS (
  SELECT version_id, version_number, true AS incoming FROM anchor
  UNION ALL
  SELECT version_id, version_number, false AS incoming FROM prior_window ORDER BY incoming DESC, version_number DESC
), bounded AS (
  SELECT * FROM selected ORDER BY incoming DESC, version_number DESC LIMIT $7
)
SELECT a.project_membership_id::text AS "projectMembershipId",
       a.organization_membership_id::text AS "organizationMembershipId",
       (SELECT count(*) FROM prior_window)>$7-1 AS "windowTruncated",
       COALESCE((SELECT jsonb_agg(
         jsonb_build_object('documentId',k.document_id::text,'versionId',v.id::text,'projectId',a.id::text)
         || CASE WHEN ${nativeSnapshotWithinBudget("$5", "$8")} THEN jsonb_build_object(
           'body',v.content_text,'title',v.title,'contentJson',v.content_json,
           'contentHtml',v.content_html,'snapshotMetadata',v.snapshot_metadata
         ) ELSE jsonb_build_object('body',NULL::text) END
         ORDER BY b.incoming DESC,b.version_number DESC)
         FROM bounded b CROSS JOIN anchor k JOIN knowledge_document_versions v
           ON v.id=b.version_id AND v.document_id=k.document_id),'[]'::jsonb) AS versions
  FROM allowed a
`;

export interface NativeObservationHistoryReadRow extends NativeObservationReadRow {
  windowTruncated: boolean;
}
export type NativeObservationHistoryReview =
  | Extract<NativeObservationReview,{status:"unavailable"}>
  | (Extract<NativeObservationReview,{status:"candidate_only"}> & {
      retainedWindow: "bounded_prior_document_versions";
      windowTruncated: boolean;
    });

/** The SQL ordering is part of this internal reader contract. The result still
 * concerns reported candidates, not a verified event index or complete history. */
export function projectNativeRuntimeHistory(projectId:string, incoming:NativeObservationRef,
  row:NativeObservationHistoryReadRow):NativeObservationHistoryReview {
  const unavailable = ():NativeObservationHistoryReview => ({status:"unavailable",reason:"selection_unavailable"});
  if(!row || typeof row.windowTruncated!=="boolean" || !Array.isArray(row.versions) ||
      row.versions.length<1 || row.versions.length>MAX_HISTORY+1 ||
      (row.windowTruncated && row.versions.length!==MAX_HISTORY+1))return unavailable();
  const [first,...prior]=row.versions;
  if(!first || key(first)!==key(incoming) ||
      prior.some(v=>!v || v.documentId!==incoming.documentId))return unavailable();
  const reviewed=projectNativeRuntimeCandidates(projectId,[incoming,...prior.map(v=>({
    documentId:v.documentId,versionId:v.versionId
  }))],row);
  return reviewed.status==="candidate_only"?{...reviewed,
    retainedWindow:"bounded_prior_document_versions",windowTruncated:row.windowTruncated}:reviewed;
}

/** A bounded scan of the existing submitted-version population, not an authoritative
 * observation index. A page may have zero matching candidates and a continuation.
 * Version-ID ordering is deterministic, not temporal. Each page reauthorizes;
 * this is not a frozen inventory across requests.
 */
const SEARCH_CONTEXT_FIELDS = ["bindingId", "bindingRevision", "environmentId", "adapterProfileId",
  "buildRevision", "actorContextId", "stateContextId"] as const;
type SearchContextField = typeof SEARCH_CONTEXT_FIELDS[number];
const SEARCH_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface NativeRuntimeCandidateQuery {
  subjectId: string;
  context: Partial<Pick<RuntimeObservationScope, SearchContextField>>;
  beforeVersionId: string | null;
  scanLimit: number;
}
export interface NativeRuntimeCandidatePage {
  status: "candidate_only";
  purpose: "local_human_review_only";
  historyCompleteness: "unknown";
  scannedCount: number;
  omittedCount: number;
  unrecognizedOrUnavailableCount: number;
  nextCursor: string | null;
  candidates: Array<NativeObservationRef & {
    bodySha256: string; reportedSubjectId: string;
    reportedContext: Omit<RuntimeObservationScope, "projectId">;
    reportedObservedAt: string; reportedFactKind: RuntimeObservation["fact"]["kind"];
  }>;
  authorityAssertion: "none";
  coverageAssertion: "none";
  removalAssertion: "none";
  repairAuthorization: "none";
}
export type McpRuntimeCandidatePage = Omit<NativeRuntimeCandidatePage, "purpose"> & {
  purpose: "delegated_candidate_discovery_only";
  /** Counters describe only the indexable submitted subject population, never the project corpus. */
  population: "indexable_submitted_subject_candidates";
};
type NativeRuntimeScanRow = {
  projectMembershipId: string; organizationMembershipId: string;
  versions: Array<NativeObservationRef & {projectId:string; snapshot: Omit<NativeObservationVersionRow,"projectId"|"documentId"|"versionId"> | null}>;
};

function searchInvalid(): never {
  throw new BadRequestException({ error: "Supply a valid subjectId, optional exact context fields, scanLimit (1–64), and version cursor" });
}
function searchId(value: unknown): value is string { return typeof value === "string" && SEARCH_ID.test(value); }
export function parseNativeRuntimeCandidateQuery(raw: unknown): NativeRuntimeCandidateQuery {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) searchInvalid();
  const q = raw as Record<string, unknown>;
  const allowed = new Set<string>(["subjectId", "scanLimit", "beforeVersionId", ...SEARCH_CONTEXT_FIELDS]);
  if (Object.keys(q).some(k=>!allowed.has(k)) ||
      !Object.prototype.hasOwnProperty.call(q,"subjectId") || !searchId(q.subjectId)) searchInvalid();
  const scanLimit = q.scanLimit === undefined ? 25 :
    typeof q.scanLimit === "string" && /^[1-9][0-9]?$/.test(q.scanLimit) ? Number(q.scanLimit) : NaN;
  if (!Number.isInteger(scanLimit) || scanLimit < 1 || scanLimit > MAX_HISTORY) searchInvalid();
  if (q.beforeVersionId !== undefined && !uuid(q.beforeVersionId)) searchInvalid();
  const context: NativeRuntimeCandidateQuery["context"] = {};
  for (const field of SEARCH_CONTEXT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(q,field)) {
      if (!searchId(q[field])) searchInvalid();
      context[field] = q[field];
    }
  }
  return { subjectId: q.subjectId, context, beforeVersionId: q.beforeVersionId as string|undefined ?? null, scanLimit };
}

function parseNativeCandidateBody(body: string): RuntimeObservation {
  if (Buffer.byteLength(body,"utf8") > MAX_BODY_BYTES) throw Error("invalid candidate");
  const raw: unknown = JSON.parse(body);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("invalid candidate");
  const parsed = raw as Record<string, unknown>;
  if (Object.keys(parsed).length !== 2 || parsed.schemaVersion !== RUNTIME_CANDIDATE_SCHEMA ||
      !Object.prototype.hasOwnProperty.call(parsed,"observation")) throw Error("invalid candidate");
  const observation = parseRuntimeObservation(parsed.observation);
  // The closed candidate schema contains only the envelope, observation, scope
  // and fact objects, all with exact member sets and scalar leaves. JSON.parse
  // silently collapses duplicate raw members (including escaped equivalents).
  // Count member tokens on the syntax-checked original, not just the surviving
  // object: each collapsed member adds at least one token. Scan whole strings
  // so a colon inside a string cannot be mistaken for a structural member.
  const strings = /"(?:[^"\\]|\\[\s\S])*"/g;
  const colon = /[ \t\r\n]*:/y;
  let rawMemberCount = 0;
  for (const token of body.matchAll(strings)) {
    colon.lastIndex = token.index! + token[0].length;
    if (colon.test(body)) rawMemberCount++;
  }
  const expectedMemberCount = Object.keys(parsed).length + Object.keys(observation).length +
    Object.keys(observation.scope).length + Object.keys(observation.fact).length;
  if (rawMemberCount !== expectedMemberCount) throw Error("ambiguous candidate members");
  return observation;
}

/** Coherent permission and native version scan; the full native representation is checked before using reported claims. Only bounded, eligible snapshot bytes
 * are returned. Keep oversized rows in the scan population, but do not transfer bytes.
 * Search and exact review share the same native eligibility and authorization rules.
 */
function nativeRuntimeCandidateScanSql(indexedSubject:boolean):string {
  // Keep document eligibility and submitted-version provenance shared. For the
  // indexed population drive the ordered version lookup from the one allowed
  // project, then check the actual native document by ID before the page limit.
  // OFFSET 0 keeps the correlated document check from being pulled into a
  // document-driven join (observed 71 repeated subject-index probes in CI).
  // This does not cap all matching-version work or force a specific index.
  const eligible=indexedSubject ? `
  SELECT matched.document_id, matched.version_id, matched.project_id
    FROM allowed a
    CROSS JOIN LATERAL (
      SELECT v.document_id, v.id AS version_id, a.id AS project_id
        FROM knowledge_document_versions v
       WHERE ${nativeRuntimeSubmittedVersionPredicate("a.id")}
         AND ($3::uuid IS NULL OR v.id < $3::uuid)
         AND v.snapshot_metadata->>'projectId'=a.id::text AND v.snapshot_metadata->>'documentType'='ai_memory'
         AND runtime_observation_candidate_subject_v1(v.content_text) IS NOT NULL
         AND runtime_observation_candidate_subject_v1(v.content_text) COLLATE "C"=$7
         AND EXISTS (
           SELECT 1 FROM knowledge_documents d
            WHERE d.id=v.document_id AND d.project_id=a.id AND d.organization_id=a.organization_id
              AND ${NATIVE_RUNTIME_DOCUMENT_PREDICATE}
            OFFSET 0
         )
       ORDER BY v.id DESC LIMIT $6
    ) matched
   ORDER BY matched.version_id DESC LIMIT $6
` : `
  SELECT d.id AS document_id, v.id AS version_id, d.project_id
    FROM allowed a
    JOIN knowledge_documents d ON d.project_id=a.id AND d.organization_id=a.organization_id
    JOIN knowledge_document_versions v ON v.document_id=d.id
   WHERE ${NATIVE_RUNTIME_VERSION_PREDICATE}
     AND ($3::uuid IS NULL OR v.id < $3::uuid)
   ORDER BY v.id DESC LIMIT $6
`;
  return `
${NATIVE_RUNTIME_ALLOWED}, eligible AS MATERIALIZED (${eligible}
), versions AS MATERIALIZED (
  SELECT e.document_id::text AS "documentId", e.version_id::text AS "versionId",
         e.project_id::text AS "projectId",
         CASE WHEN ${nativeSnapshotWithinBudget("$4", "$5")}
           THEN jsonb_build_object('body',v.content_text,'title',v.title,'contentJson',v.content_json,
             'contentHtml',v.content_html,'snapshotMetadata',v.snapshot_metadata)
           ELSE NULL END AS snapshot
    FROM eligible e JOIN knowledge_document_versions v ON v.id=e.version_id AND v.document_id=e.document_id
)
SELECT a.project_membership_id::text AS "projectMembershipId",
       a.organization_membership_id::text AS "organizationMembershipId",
       COALESCE((SELECT jsonb_agg(to_jsonb(v) ORDER BY v."versionId"::uuid DESC) FROM versions v),'[]'::jsonb) AS versions
  FROM allowed a
`;
}
export const NATIVE_RUNTIME_CANDIDATE_SCAN_SQL = nativeRuntimeCandidateScanSql(false);
export const NATIVE_RUNTIME_SUBJECT_SCAN_SQL = nativeRuntimeCandidateScanSql(true);

/** The page is a scan receipt, not a proof of absence or a verified observation.
 * No raw body or executable locator is included. Nonmatching and unreadable
 * rows still advance the cursor; never stop merely because matches are empty.
 */
export function projectNativeRuntimeCandidatePage(projectId:string, query:NativeRuntimeCandidateQuery,
  row:NativeRuntimeScanRow):NativeRuntimeCandidatePage {
  if (!uuid(projectId) || !row || !uuid(row.projectMembershipId) || !uuid(row.organizationMembershipId) ||
      !Array.isArray(row.versions) || row.versions.length > query.scanLimit+1) {
    throw new Error("Invalid native runtime candidate page");
  }
  let preceding = query.beforeVersionId;
  for (const v of row.versions) {
    if (!v || v.projectId!==projectId || !uuid(v.documentId) || !uuid(v.versionId) ||
        (preceding!==null && v.versionId>=preceding) ||
        (v.snapshot!==null && (!v.snapshot || typeof v.snapshot!=="object" || Array.isArray(v.snapshot) ||
          typeof v.snapshot.body!=="string" || Buffer.byteLength(v.snapshot.body,"utf8")>MAX_BODY_BYTES))) {
      throw new Error("Invalid native runtime candidate page");
    }
    preceding=v.versionId;
  }
  const scanned = row.versions.slice(0,query.scanLimit);
  const candidates:NativeRuntimeCandidatePage["candidates"]=[];
  let omittedCount=0, unrecognizedOrUnavailableCount=0;
  for (const v of scanned) {
    let observation:RuntimeObservation;
    try {
      if(v.snapshot===null) throw Error("unavailable");
      const exact:NativeObservationVersionRow={...v.snapshot,documentId:v.documentId,versionId:v.versionId,projectId:v.projectId};
      if(!hasMatchingNativeContent(exact)) throw Error("unavailable historical representation");
      observation=parseNativeCandidateBody(exact.body);
      if(observation.scope.projectId!==projectId) throw Error("foreign claim");
    } catch { unrecognizedOrUnavailableCount++; continue; }
    if(observation.subjectId!==query.subjectId ||
        SEARCH_CONTEXT_FIELDS.some(field=>query.context[field]!==undefined && query.context[field]!==observation.scope[field])) {
      omittedCount++; continue;
    }
    const { bindingId, bindingRevision, environmentId, adapterProfileId,
      buildRevision, actorContextId, stateContextId }=observation.scope;
    const reportedContext={bindingId,bindingRevision,environmentId,adapterProfileId,
      buildRevision,actorContextId,stateContextId};
    candidates.push({documentId:v.documentId,versionId:v.versionId,
      bodySha256:createHash("sha256").update(v.snapshot!.body,"utf8").digest("hex"),
      reportedSubjectId:observation.subjectId,reportedContext,reportedObservedAt:observation.observedAt,
      reportedFactKind:observation.fact.kind});
  }
  return {status:"candidate_only",purpose:"local_human_review_only",historyCompleteness:"unknown",
    scannedCount:scanned.length,omittedCount,unrecognizedOrUnavailableCount,
    nextCursor:row.versions.length>query.scanLimit?scanned[scanned.length-1].versionId:null,candidates,
    authorityAssertion:"none",coverageAssertion:"none",removalAssertion:"none",repairAuthorization:"none"};
}

/** Human review plus explicitly consented MCP candidate discovery. No
 * automatic provider invocation, execution, approval or write.
 * Authorization at this read is not authorization for later reliance.
 */
export class RuntimeObservationNativeReader {
  constructor(private readonly db: DatabaseService, private readonly authority: NativeSemanticProjectAuthority) {}

  async searchForHuman(projectId:string,userId:string|null|undefined,principal:ReviewPrincipal|undefined,
    rawQuery:unknown):Promise<NativeRuntimeCandidatePage> {
    requireHumanReviewPrincipal(principal);
    if(!userId) throw new ForbiddenException({error:"Current human project membership required"});
    if(!uuid(projectId)||!uuid(userId)) searchInvalid();
    const query=parseNativeRuntimeCandidateQuery(rawQuery);
    return this.db.transaction(async client=>{
      await this.authority.requireCurrentProjectAuthority(client,projectId,userId);
      return this.scanCurrent(client,projectId,userId,query);
    });
  }

  /**
   * Trusted MCP dispatcher only. No human-session impersonation, wildcard
   * consent, legacy unbound credential, OAuth grant, or request-supplied actor.
   * Keep candidate payloads inert and existing human review routes unchanged.
   */
  async searchForMcpClient(projectId:string,userId:string|null|undefined,
    tokenId:string|null|undefined,rawQuery:unknown):Promise<McpRuntimeCandidatePage> {
    const denied=()=>new ForbiddenException({error:"Current explicitly approved API credential required for runtime candidate discovery"});
    if(!uuid(projectId)||!uuid(userId)||!uuid(tokenId)) throw denied();
    const query=parseNativeRuntimeCandidateQuery(rawQuery);
    const settled=await this.db.transaction(async client=>{
      // The shared native authority locks project settings and membership rows.
      const authority=await this.authority.requireCurrentProjectAuthority(client,projectId,userId);
      if(!authority||typeof authority!=="object") throw denied();
      // Exclude the compatibility branch for old unbound tokens. Pin the actual
      // token row through this read; the existing generation predicate owns
      // the relationship between issuance and current membership.
      const credential=await client.query<{scopes:string|null}>(`SELECT t.scopes FROM api_tokens t WHERE t.id=$1 AND t.project_id=$2 AND t.user_id=$3
        AND t.project_membership_id IS NOT NULL AND t.organization_membership_id IS NOT NULL
        AND ${API_TOKEN_CURRENT_GENERATION_SQL} FOR SHARE OF t`,[tokenId,projectId,userId]);
      const scopes=typeof credential.rows[0]?.scopes==="string"
        ?credential.rows[0].scopes.split(",").map(s=>s.trim()):[];
      let access;
      try { access=readMcpAccess((authority as Record<string,unknown>).settings); }
      catch { throw denied(); }
      const grant=access.clients.find(c=>!isOAuthMcpGrant(c)&&c.tokenId===tokenId);
      if(credential.rows.length!==1||!access.enabled||!grant||
         (grant.expiresAt!==null&&Date.parse(grant.expiresAt)<=Date.now())||
         grant.scopes.some(scope=>!scopes.includes(scope))||
         !hasApprovedMcpToolPermission(scopes,grant,"read",RUNTIME_CANDIDATE_DISCOVERY_TOOL)) throw denied();
      const page=await this.scanCurrent(client,projectId,userId,query,true);
      // Time-based expiry is independent of row locks; do not disclose a page
      // if the named grant expires while the query is running.
      if(grant.expiresAt!==null&&Date.parse(grant.expiresAt)<=Date.now()) throw denied();
      return {page,expiresAt:grant.expiresAt};
    });
    // The transaction can still await COMMIT after the callback returns.
    // Expiry is independent of the locked grant, including that final wait.
    if(settled.expiresAt!==null&&Date.parse(settled.expiresAt)<=Date.now()) throw denied();
    return {...settled.page,purpose:"delegated_candidate_discovery_only",population:"indexable_submitted_subject_candidates"};
  }

  private async scanCurrent(client:PoolClient,projectId:string,userId:string,
    query:NativeRuntimeCandidateQuery,indexedSubject=false):Promise<NativeRuntimeCandidatePage> {
    const values:unknown[]=[projectId,userId,query.beforeVersionId,MAX_BODY_BYTES,MAX_SNAPSHOT_BYTES,query.scanLimit+1];
    if(indexedSubject) values.push(query.subjectId);
    const result=await client.query<NativeRuntimeScanRow>(
      indexedSubject?NATIVE_RUNTIME_SUBJECT_SCAN_SQL:NATIVE_RUNTIME_CANDIDATE_SCAN_SQL,values);
    const row=result.rows[0];
    if(result.rows.length!==1||!row||!uuid(row.projectMembershipId)||!uuid(row.organizationMembershipId)) {
      throw new ForbiddenException({error:"Current project membership required"});
    }
    return projectNativeRuntimeCandidatePage(projectId,query,row);
  }

  async reviewRetainedHistoryForHuman(projectId:string,userId:string|null|undefined,
    principal:ReviewPrincipal|undefined,incoming:unknown):Promise<NativeObservationHistoryReview> {
    requireHumanReviewPrincipal(principal);
    if(!userId)throw new ForbiddenException({error:"Current human project membership required"});
    if(!uuid(projectId)||!uuid(userId))invalidSelection();
    const anchor=ref(incoming);
    return this.db.transaction(async client=>{
      await this.authority.requireCurrentProjectAuthority(client,projectId,userId);
      const result=await client.query<NativeObservationHistoryReadRow>(NATIVE_RUNTIME_HISTORY_READ_SQL,
        [projectId,userId,anchor.documentId,anchor.versionId,MAX_BODY_BYTES,MAX_HISTORY+1,MAX_HISTORY+1,MAX_SNAPSHOT_BYTES]);
      const row=result.rows[0];
      if(result.rows.length!==1||!row||!uuid(row.projectMembershipId)||!uuid(row.organizationMembershipId))
        throw new ForbiddenException({error:"Current human project membership required"});
      return projectNativeRuntimeHistory(projectId,anchor,row);
    });
  }

  async reviewForHuman(projectId: string, userId: string | null | undefined,
    principal: ReviewPrincipal | undefined, incoming: unknown, history: unknown): Promise<NativeObservationReview> {
    requireHumanReviewPrincipal(principal);
    if (!userId) throw new ForbiddenException({ error: "Current human project membership required" });
    if (!uuid(projectId) || !uuid(userId)) invalidSelection();
    const selected = selection(incoming, history);
    return this.db.transaction(async client => {
      await this.authority.requireCurrentProjectAuthority(client, projectId, userId);
      const result = await client.query<NativeObservationReadRow>(
        NATIVE_RUNTIME_CANDIDATE_READ_SQL, [projectId, userId, JSON.stringify(selected), MAX_BODY_BYTES, MAX_SNAPSHOT_BYTES]);
      const row = result.rows[0];
      if (result.rows.length !== 1 || !row || !uuid(row.projectMembershipId) || !uuid(row.organizationMembershipId)) {
        throw new ForbiddenException({ error: "Current human project membership required" });
      }
      return projectNativeRuntimeCandidates(projectId, selected, row);
    });
  }
}

/**
 * Reconstruct the historical content digest from the immutable version and the
 * metadata captured by the native submission writer. Never substitute mutable
 * current-document fields (e.g. folder or title) or hash only candidate text.
 * This qualifies the recorded representation, not external evidence or truth.
 */
function hasMatchingNativeContent(v: NativeObservationVersionRow): boolean {
  const raw = v.snapshotMetadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      typeof v.title !== "string" || !Object.prototype.hasOwnProperty.call(v, "contentJson") ||
      v.contentJson === undefined || (v.contentHtml !== null && typeof v.contentHtml !== "string")) return false;
  const m = raw as Record<string, unknown>;
  const metadataKeys = ["schemaVersion", "actorId", "actorKind", "expectedRevision", "contentDigest",
    "documentType", "projectId", "folderId", "sourceProvider", "sourceExternalId",
    "sourceUrl", "sourceRole", "isReadOnly", "authority"];
  if (metadataKeys.some(k => !Object.prototype.hasOwnProperty.call(m, k)) ||
      m.schemaVersion !== 1 || !uuid(m.actorId) ||
      (m.actorKind !== "human_session" && m.actorKind !== "api_token") ||
      typeof m.expectedRevision !== "string" || !DIGEST.test(m.expectedRevision) ||
      typeof m.contentDigest !== "string" || !DIGEST.test(m.contentDigest) ||
      m.documentType !== "ai_memory" || m.projectId !== v.projectId || !uuid(m.folderId) ||
      m.sourceProvider !== null || m.authority !== "candidate" || typeof m.isReadOnly !== "boolean" ||
      [m.sourceExternalId, m.sourceUrl, m.sourceRole].some(x => x !== null && typeof x !== "string")) return false;
  if (Object.prototype.hasOwnProperty.call(m, "governedMetadata") &&
      (!m.governedMetadata || typeof m.governedMetadata !== "object" || Array.isArray(m.governedMetadata))) return false;
  try {
    // Bound the representation at the read boundary; no truncation can yield a
    // positive digest match. SQL also checks the byte budget before selecting it.
    const contentJson = v.contentJson === null ? "" : JSON.stringify(v.contentJson);
    const metadataJson = JSON.stringify(raw);
    const bytes = [v.body, v.title, contentJson, v.contentHtml ?? "", metadataJson]
      .reduce((sum, part) => sum + Buffer.byteLength(part, "utf8"), 0);
    if (bytes > MAX_SNAPSHOT_BYTES) return false;
    return knowledgeDocumentContentDigest({
      project_id: v.projectId, folder_id: m.folderId, title: v.title,
      content_json: v.contentJson, content_html: v.contentHtml, content_text: v.body,
      document_type: m.documentType, source_provider: m.sourceProvider,
      source_external_id: m.sourceExternalId, source_url: m.sourceUrl,
      source_role: m.sourceRole, is_read_only: m.isReadOnly, governed_metadata: m.governedMetadata
    }) === m.contentDigest;
  } catch {
    return false;
  }
}

/** Select only immutable native versions, not mutable latest text. An explicit
 * selected set is not a global event index or a complete contextual history.
 * Even an exact matching reported event is only a replay within this set.
 * Native submission authenticates the receipt, NOT its claimed runtime facts,
 * producer identity, target evidence bytes, or semantic subject.
 */
export function projectNativeRuntimeCandidates(projectId: string, selected: readonly NativeObservationRef[],
  row: NativeObservationReadRow): NativeObservationReview {
  const unavailable = (reason: "selection_unavailable" | "invalid_candidate_or_conflicting_identity"): NativeObservationReview =>
    ({ status: "unavailable", reason });
  if (!uuid(projectId) || !Array.isArray(selected) || selected.length < 1 || selected.length > MAX_HISTORY + 1 ||
      !row || !uuid(row.projectMembershipId) || !uuid(row.organizationMembershipId) ||
      !Array.isArray(row.versions) || row.versions.length !== selected.length) return unavailable("selection_unavailable");
  let exact: NativeObservationRef[];
  try { exact = selection(selected[0], selected.slice(1)); }
  catch { return unavailable("selection_unavailable"); }
  const expected = new Set(exact.map(key));
  const byRef = new Map<string, NativeObservationVersionRow>();
  for (const v of row.versions) {
    if (!v || v.projectId !== projectId || !uuid(v.documentId) || !uuid(v.versionId) ||
        !expected.has(key(v)) || byRef.has(key(v)) || typeof v.body !== "string" ||
        Buffer.byteLength(v.body, "utf8") > MAX_BODY_BYTES || !hasMatchingNativeContent(v)) return unavailable("selection_unavailable");
    byRef.set(key(v), v);
  }
  try {
    const versions = exact.map(r => byRef.get(key(r))!);
    const observations = versions.map(v => parseNativeCandidateBody(v.body));
    const result = reconcileRuntimeObservation(projectId, observations[0], observations.slice(1));
    const disposition = result.disposition === "replay" ? "reported_replay_in_selection" :
      result.disposition === "identity_or_effect_conflict" ? "reported_identity_or_effect_conflict" :
      result.disposition === "conflicting_history" ? "reported_conflicting_history" :
      result.disposition === "context_unknown" || result.disposition === "limited_observation" ? result.disposition : "history_incomplete";
    const sources = versions.map(v => ({ documentId: v.documentId, versionId: v.versionId,
      bodySha256: createHash("sha256").update(v.body, "utf8").digest("hex") }));
    // The reconciler has validated every observation and unique historical event.
    // Do not join on a shared evidence ID: an unrelated event may reference the same bytes.
    const eventRef = (o: Pick<RuntimeObservation, "producerId" | "eventId" | "evidenceId">) =>
      JSON.stringify([o.producerId, o.eventId, o.evidenceId]);
    const related = new Set(result.relatedObservationRefs.map(eventRef));
    const reportedRelatedSources = observations.slice(1).flatMap((o, i) =>
      related.has(eventRef(o)) ? [{ ...sources[i + 1], reportedEvidenceId: o.evidenceId }] : []);
    if (reportedRelatedSources.length !== related.size) throw Error("unresolved related observation");
    return { status: "candidate_only", purpose: "local_human_review_only", historyCompleteness: "unknown", disposition,
      sources, reportedEvidenceIds: result.relatedEvidenceIds, reportedRelatedSources,
      authorityAssertion: "none", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" };
  } catch {
    // A malformed or contradictory producer/event/evidence identity cannot be
    // silently discarded to produce a more favorable comparison.
    return unavailable("invalid_candidate_or_conflicting_identity");
  }
}
