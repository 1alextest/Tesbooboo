import { isDeepStrictEqual } from "node:util";
import { API_TOKEN_CURRENT_GENERATION_SQL, requireCurrentProjectWriteToken } from "../auth/api-token.service";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { LegacyService } from "../legacy/legacy.service";
import { TESTCASE_APPROVAL_CURRENT_SQL } from "../legacy/testcase-edit-revision";
import { StorageService } from "../storage/storage.service";
import { summarizeQaVerificationGaps, type QaVerificationGaps } from "./qa-verification-gaps";

/** Opt-in storage availability checks plus a bounded retained-admission digest comparison. */
export interface QaEvidenceByteCheck {
  checked: number;
  available: number;
  unavailable: number;
  byteMismatch: number;
  truncated: boolean;
  /** Partitions the selected attachment population; no content/effect authority. */
  admissionIntegrity: QaAdmissionIntegrity;
  note: string;
}

export interface QaAdmissionIntegrity {
  matched: number;
  mismatched: number;
  unavailable: number;
  notRecorded: number;
  notCheckedBudget: number;
  invalidBasis: number;
}
type AdmissionComparison = keyof QaAdmissionIntegrity;
type EvidenceCheck = { executionId: string; check: { available: boolean; bytes: number | null; byteMismatch: boolean };
  admission: AdmissionComparison };

const MAX_EVIDENCE_BYTE_CHECKS = 100;
// Keep the existing stat/HEAD population, but bound additional streaming work.
const MAX_ADMISSION_DIGEST_BYTES = 32 * 1024 * 1024;
const MAX_ADMISSION_DIGEST_READS = 16;
const ADMISSION_DIGEST_TIMEOUT_MS = 10_000;

type EvidenceRow = { id: string; entity_id: string; storage_path: string; file_size: string | null; created_at: string;
  automation_admission_sha256: string | null };
type RunLinkRead = { allowed: boolean; authority_basis: string[] | null; links: QaRunCaseLink[];
  review_receipt: unknown; evidence: EvidenceRow[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY_ID = /^[1-9][0-9]{0,18}$/;
const MAX_HISTORY = 9223372036854775807n;

export interface QaRunCaseExecution {
  id: string;
  /** Native result, not a graph-inferred pass/fail or approval. */
  status: string;
  executedAt: string | null;
  /** Temporal relationship only; does not prove matching deployed build. */
  executedAfterHandoff: boolean;
  actualResultRecorded: boolean;
  defectKey: string | null;
  /** Count of active native attachment metadata, not verification of stored file bytes. */
  evidenceFileCount: number;
  evidenceAddedAfterHandoffCount: number;
  /** Present only when the caller asked for byte verification. */
  evidenceBytes?: QaEvidenceByteCheck;
}

/** Compare an internally pinned source commit to the commit REPORTED by a run.
 * Equality cannot establish which build the target actually deployed.
 */
export interface QaRunCommitComparison {
  sourceCommitSha: string | null;
  runReportedCommitSha: string | null;
  comparison: "unknown" | "reported_equal_unverified" | "reported_different";
}
export interface QaRunCaseLink {
  commitProvenance?: QaRunCommitComparison;
  runId: string;
  caseId: string;
  linkedAt: string;
  runName: string;
  runStatus: string;
  /** A historical handoff may outlive a soft-removed case in that run. */
  caseStillInRun: boolean;
  execution: QaRunCaseExecution | null;
}

/**
 * Stores ONLY relationships to canonical run/case/receipt rows, not their copies.
 * A prepared run is not a passed test or a coverage claim.
 *
 * Every write rechecks current organization/project membership, run ownership,
 * active cycle items AND nomination in the immutable committed review receipt.
 */
@Injectable()
export class GraphReviewRunLinks {
  constructor(
    private readonly db: DatabaseService,
    private readonly legacy: LegacyService,
    private readonly storage: StorageService
  ) {}

  private validHistory(id: string): void {
    if (!HISTORY_ID.test(id) || BigInt(id) > MAX_HISTORY) {
      throw new NotFoundException({ error: "Change review not found" });
    }
  }

  async listForUser(userId: string | null | undefined, projectId: string, historyId: string,
    options: { verifyEvidenceBytes?: boolean; apiTokenId?: string } = {}):
    Promise<{ links: QaRunCaseLink[]; summary: QaVerificationGaps | null }> {
    if (!userId) throw new ForbiddenException({ error: "Project membership required" });
    this.validHistory(historyId);
    await this.legacy.requireProjectAccess(userId, projectId);
    const read = () => this.db.query<RunLinkRead>(
      `WITH allowed AS MATERIALIZED (
         SELECT p.id, pm.id AS project_membership_id, om.id AS organization_membership_id FROM projects p
           JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2::uuid
           JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
           JOIN users u ON u.id=$2::uuid AND u.active_organization_id=p.organization_id
          WHERE p.id=$1::uuid
            AND ($5::uuid IS NULL OR EXISTS (
              SELECT 1 FROM api_tokens t WHERE t.id=$5::uuid AND t.project_id=p.id AND t.user_id=$2::uuid
                AND EXISTS (SELECT 1 FROM unnest(string_to_array(t.scopes,',')) AS scope(value) WHERE btrim(scope.value)='read')
                AND ${API_TOKEN_CURRENT_GENERATION_SQL}
            ))
            AND (to_jsonb(p)->>'deleted_at') IS NULL
            AND (to_jsonb(p)->>'archived_at') IS NULL
            AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
            AND (to_jsonb(pm)->>'deleted_at') IS NULL
            AND (to_jsonb(om)->>'deleted_at') IS NULL
       ), linked AS MATERIALIZED (
         SELECT l.linked_at, l.cycle_id, l.testcase_id, e.id AS execution_id, jsonb_build_object(
           'runId', l.cycle_id::text, 'caseId', l.testcase_id::text,
           'linkedAt', l.linked_at, 'runName', c.name, 'runStatus', c.status,
           'caseStillInRun', ci.id IS NOT NULL,
           'commitProvenance', jsonb_build_object(
             'sourceCommitSha', provenance.source_sha,
             'runReportedCommitSha', provenance.run_sha,
             'comparison', CASE
               WHEN provenance.source_sha IS NULL OR provenance.run_sha IS NULL THEN 'unknown'
               WHEN provenance.source_sha=provenance.run_sha THEN 'reported_equal_unverified'
               ELSE 'reported_different' END
           ),
           'execution', CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
             'id', e.id::text, 'status', e.status, 'executedAt', e.executed_at,
             'executedAfterHandoff', (
               e.executed_at IS NOT NULL AND e.executed_at >= l.linked_at
             ),
             'actualResultRecorded', NULLIF(btrim(e.actual_result), '') IS NOT NULL,
             'defectKey', e.defect_key,
             'evidenceFileCount', (
               SELECT COUNT(*)::int FROM attachments att
                WHERE att.project_id=l.project_id
                  AND att.entity_type='execution' AND att.entity_id=e.id
                  AND att.deleted_at IS NULL
             ),
             'evidenceAddedAfterHandoffCount', (
               SELECT COUNT(*)::int FROM attachments att
                WHERE att.project_id=l.project_id
                  AND att.entity_type='execution' AND att.entity_id=e.id
                  AND att.deleted_at IS NULL AND att.created_at >= l.linked_at
             )
           ) END
         ) AS link
           FROM graph_review_run_case_links l
           JOIN graph_capture_history h ON h.id=l.history_id AND h.project_id=l.project_id
           JOIN cycles c ON c.id=l.cycle_id AND c.project_id=l.project_id
           CROSS JOIN LATERAL (
             SELECT
               CASE WHEN h.capture_json->>'sourceByteEvidence'='verified_pinned_git'
                 AND length(h.capture_json->>'observedCommitSha') IN (40,64)
                 AND translate(lower(h.capture_json->>'observedCommitSha'),
                   '0123456789abcdef','')=''
                 THEN lower(h.capture_json->>'observedCommitSha') ELSE NULL END AS source_sha,
               CASE WHEN length(c.commit_sha) IN (40,64)
                 AND translate(lower(c.commit_sha),'0123456789abcdef','')=''
                 THEN lower(c.commit_sha) ELSE NULL END AS run_sha
           ) provenance
           LEFT JOIN testcases tc ON tc.id=l.testcase_id
             AND tc.project_id=l.project_id AND tc.deleted_at IS NULL
           LEFT JOIN cycle_items ci ON ci.cycle_id=l.cycle_id
             AND ci.testcase_id=l.testcase_id AND ci.deleted_at IS NULL
             AND c.deleted_at IS NULL AND tc.id IS NOT NULL
           LEFT JOIN executions e ON e.cycle_item_id=ci.id AND e.deleted_at IS NULL
           JOIN allowed a ON a.id=l.project_id
          WHERE l.history_id=$3::bigint AND h.review_receipt_json IS NOT NULL
       ), selected_evidence AS MATERIALIZED (
         SELECT att.id::text, att.entity_id::text, att.storage_path, att.file_size::text, att.created_at,
                att.automation_admission_sha256
           FROM attachments att JOIN allowed a ON a.id=att.project_id
          WHERE $4::boolean AND att.entity_type='execution' AND att.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM linked l WHERE l.execution_id=att.entity_id)
          ORDER BY att.created_at, att.id LIMIT ${MAX_EVIDENCE_BYTE_CHECKS + 1}
       )
       SELECT EXISTS(
         SELECT 1 FROM allowed a JOIN graph_capture_history h
           ON h.project_id=a.id AND h.id=$3::bigint AND h.review_receipt_json IS NOT NULL
       ) AS allowed,
       (SELECT jsonb_build_array(a.project_membership_id::text,a.organization_membership_id::text) FROM allowed a) AS authority_basis,
       (SELECT h.review_receipt_json FROM graph_capture_history h
         JOIN allowed a ON a.id=h.project_id
        WHERE h.id=$3::bigint AND h.review_receipt_json IS NOT NULL) AS review_receipt,
       COALESCE((SELECT jsonb_agg(link ORDER BY linked_at,cycle_id,testcase_id,execution_id) FROM linked),'[]'::jsonb) AS links,
       COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at,s.id) FROM selected_evidence s),'[]'::jsonb) AS evidence`,
      [projectId, userId, historyId, options.verifyEvidenceBytes === true, options.apiTokenId ?? null]
    );
    const row = (await read()).rows[0];
    if (!row?.allowed) throw new NotFoundException({ error: "Committed change review not found" });
    if (options.verifyEvidenceBytes) {
      // Storage I/O is outside DB locks. Recheck the exact authority and
      // selected metadata before each additional content read and disclosure.
      // This does not cancel already dispatched I/O or lock authority across it.
      const requireUnchangedBasis = async () => {
        const current = (await read()).rows[0];
        if (!current?.allowed || !isDeepStrictEqual(row.authority_basis, current.authority_basis)) {
          throw new NotFoundException({ error: "Committed change review not found" });
        }
        if (!isDeepStrictEqual(row, current)) {
          throw new ConflictException({ code: "EVIDENCE_BASIS_CHANGED",
            error: "Run or evidence changed during verification. Refresh and try again." });
        }
      };
      const checkedRows = row.evidence.slice(0, MAX_EVIDENCE_BYTE_CHECKS);
      const sizeChecks = await Promise.all(checkedRows.map(evidence =>
        // Both native execution upload paths use executions/<project>/<execution>/<file>.
        // A missing digest is not permission to probe an explicitly contradictory scope.
        (evidence.automation_admission_sha256 != null || evidence.storage_path.startsWith("executions/")) &&
          !this.isAdmissionStorageScope(projectId, evidence)
          ? { available: false, bytes: null, byteMismatch: false }
          : this.storage.verify(evidence.storage_path, evidence.file_size == null ? null : Number(evidence.file_size))));
      let remainingBytes = MAX_ADMISSION_DIGEST_BYTES, remainingReads = MAX_ADMISSION_DIGEST_READS;
      const deadline = AbortSignal.timeout(ADMISSION_DIGEST_TIMEOUT_MS);
      const checks: EvidenceCheck[] = [];
      for (let i = 0; i < checkedRows.length; i++) {
        const evidence = checkedRows[i];
        const digest = evidence.automation_admission_sha256;
        const bytes = Number(evidence.file_size);
        let admission: AdmissionComparison;
        if (digest == null) admission = "notRecorded";
        else if (!/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(bytes) || bytes <= 0 ||
          !this.isAdmissionStorageScope(projectId, evidence)) admission = "invalidBasis";
        else if (deadline.aborted || remainingReads <= 0 || bytes > remainingBytes) admission = "notCheckedBudget";
        else {
          // Charge the requested bytes even on failure. Do not use HEAD/stat as
          // a digest oracle; the two observations may occur at different times.
          await requireUnchangedBasis();
          if (deadline.aborted) admission = "notCheckedBudget";
          else {
            remainingBytes -= bytes;
            remainingReads--;
            admission = await this.storage.compareStoredDigest(evidence.storage_path, bytes, digest, deadline);
          }
        }
        checks.push({ executionId: evidence.entity_id, check: sizeChecks[i], admission });
      }
      if (checkedRows.length) await requireUnchangedBasis();
      this.annotateEvidenceBytes(row.links, checks, row.evidence.length > checkedRows.length);
    }
    return { links: row.links,
      summary: summarizeQaVerificationGaps(projectId.toLowerCase(), row.review_receipt, row.links) };
  }

  /** Native execution upload writers own this project/execution object binding. Refuse
   * a mismatched key before probing storage, even if metadata was corrupted. */
  private isAdmissionStorageScope(projectId: string, evidence: EvidenceRow): boolean {
    if (typeof evidence.storage_path !== "string") return false;
    const parts = evidence.storage_path.split("/");
    return parts.length === 4 && parts[0] === "executions" &&
      parts[1].toLowerCase() === projectId.toLowerCase() &&
      parts[2].toLowerCase() === evidence.entity_id.toLowerCase() &&
      /^[a-f0-9-]{36}(?:\.[a-z0-9]{1,10})?$/i.test(parts[3]);
  }

  /**
   * Metadata rows prove a row exists, not that its object is readable. Summarize separate
   * bounded availability and retained-digest comparisons for the selected attachments. It never
   * changes an attachment, an execution, a case or a result; verification is not content review.
   */
  private annotateEvidenceBytes(links: QaRunCaseLink[],
    checks: EvidenceCheck[],
    truncated: boolean): void {
    for (const link of links) {
      const execution = link.execution;
      if (!execution) continue;
      const selected = checks.filter((entry) => entry.executionId === execution.id);
      const mine = selected.map(entry => entry.check);
      const admissionIntegrity: QaAdmissionIntegrity = { matched: 0, mismatched: 0, unavailable: 0,
        notRecorded: 0, notCheckedBudget: 0, invalidBasis: 0 };
      for (const entry of selected) admissionIntegrity[entry.admission]++;
      execution.evidenceBytes = {
        checked: mine.length,
        available: mine.filter((check) => check.available).length,
        unavailable: mine.filter((check) => !check.available).length,
        byteMismatch: mine.filter((check) => check.byteMismatch).length,
        truncated,
        admissionIntegrity,
        note: "Storage availability/size and admission digest comparisons are separate observations; contradictory execution-scope keys are not probed and count as unavailable; a missing admission digest remains not recorded. Digest work is limited to 16 files, a 32 MiB recorded-size budget and a 10-second streaming deadline; neither check proves the evidence supports the result."
      };
    }
  }

  async linkForUser(
    userId: string | null | undefined, projectId: string,
    historyId: string, cycleId: string, raw: unknown, apiTokenId?: string
  ): Promise<{ historyId: string; runId: string; selected: number; newlyLinked: number }> {
    if (!userId) throw new ForbiddenException({ error: "Project membership required" });
    this.validHistory(historyId);
    if (!UUID.test(cycleId)) throw new NotFoundException({ error: "Test run not found" });
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        Object.keys(raw).length !== 1 || !Object.prototype.hasOwnProperty.call(raw, "testcaseIds")) {
      throw new BadRequestException({ error: "Only testcaseIds may be submitted" });
    }
    const ids = (raw as { testcaseIds?: unknown }).testcaseIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200 ||
        ids.some((id) => typeof id !== "string" || !UUID.test(id)) ||
        new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) {
      throw new BadRequestException({ error: "Select 1–200 distinct canonical testcaseIds" });
    }
    await this.legacy.requireProjectAccess(userId, projectId);
    // Entire candidate/run/membership check and persistence is one atomic
    // transaction: a stale/deleted/foreign case cannot partially link a batch.
    const linked = await this.db.transaction(async (client) => {
      // Lock the shared current workspace/project authority and exact initiating
      // credential through persistence, including an idempotent replay.
      await this.legacy.requireCurrentProjectAuthority(client, projectId, userId);
      if (apiTokenId !== undefined) {
        await requireCurrentProjectWriteToken(client, projectId, userId, apiTokenId);
      }
      // Native review dependency writers serialize on the case row (V155).
      // Read the exact receipt in a fresh statement after any lock wait; the
      // status label and a historical run membership are not current approval.
      await client.query(
        "SELECT id FROM testcases WHERE project_id=$1::uuid AND id=ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY id FOR SHARE",
        [projectId, ids]
      );
      const result = await client.query<{ eligible_count: number; newly_linked: number }>(
        `WITH authorized AS MATERIALIZED (
           SELECT p.id FROM projects p
             JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2::uuid
             JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
            WHERE p.id=$1::uuid AND pm.role IN ('owner','manager','qa_engineer')
              AND (to_jsonb(p)->>'deleted_at') IS NULL
              AND (to_jsonb(p)->>'archived_at') IS NULL
              AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
              AND (to_jsonb(pm)->>'deleted_at') IS NULL
              AND (to_jsonb(om)->>'deleted_at') IS NULL
            FOR SHARE OF p, pm, om
         ),
         eligible AS MATERIALIZED (
           SELECT a.id AS project_id, h.id AS history_id,
                  c.id AS cycle_id, ci.testcase_id
             FROM authorized a
             JOIN graph_capture_history h ON h.project_id=a.id AND h.id=$3::bigint
                  AND h.review_receipt_json IS NOT NULL
                  -- Match the native receipt reader's exact stored project identity.
                  AND h.review_receipt_json->'projectId'=to_jsonb(a.id::text)
             JOIN cycles c ON c.project_id=a.id AND c.id=$4::uuid
                  AND c.deleted_at IS NULL
             JOIN cycle_items ci ON ci.cycle_id=c.id AND ci.deleted_at IS NULL
                  AND ci.testcase_id=ANY($5::uuid[])
             JOIN testcases ON testcases.id=ci.testcase_id AND testcases.project_id=a.id
                  AND testcases.deleted_at IS NULL AND ${TESTCASE_APPROVAL_CURRENT_SQL}
            WHERE EXISTS (
              SELECT 1
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(h.review_receipt_json->'candidates')='array'
                    THEN h.review_receipt_json->'candidates' ELSE '[]'::jsonb END
                ) candidate
               WHERE CASE
                 -- The native producer and verification reader require a string
                 -- containing a JSON node identity, not a raw array or arbitrary text.
                 WHEN jsonb_typeof(candidate->'caseNodeId')='string'
                   AND pg_input_is_valid(candidate->>'caseNodeId', 'jsonb')
                 THEN (candidate->>'caseNodeId')::jsonb =
                   jsonb_build_array('test_case', a.id::text, ci.testcase_id::text)
                 ELSE false END
            )
         ),
         written AS (
           INSERT INTO graph_review_run_case_links
             (project_id, history_id, cycle_id, testcase_id, linked_by_user_id)
           SELECT project_id, history_id, cycle_id, testcase_id, $2::uuid FROM eligible
           ON CONFLICT (project_id, history_id, cycle_id, testcase_id) DO NOTHING
           RETURNING testcase_id
         )
         SELECT (SELECT COUNT(DISTINCT testcase_id)::int FROM eligible) AS eligible_count,
                (SELECT COUNT(*)::int FROM written) AS newly_linked`,
        [projectId, userId, historyId, cycleId, ids]
      );
      const counts = result.rows[0];
      if (!counts || counts.eligible_count !== ids.length) {
        throw new ConflictException({
          error: "Every selected case must be Approved with a current exact human-review receipt, active, nominated and present in this project's test run"
        });
      }
      return counts.newly_linked;
    });
    return { historyId, runId: cycleId, selected: ids.length, newlyLinked: linked };
  }
}
