import { createHash } from "node:crypto";
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { API_TOKEN_CURRENT_GENERATION_SQL } from "../auth/api-token.service";
import { CurrentCacheGraphReader } from "./current-cache-graph.reader";
import { prepareQaChangeReviewReceipt, type QaChangeReviewReceipt } from "./qa-change-review-receipt";
import type { GraphCaptureForComparison } from "./graph-comparison-gate";
import { projectImplementationObservations } from "./implementation-observation-graph";
import { VerifiedPinnedSource } from "./implementation-source-verifier";
import type { ProjectSourceBinding } from "./project-source-binding";
import { classifyReceiptCaptureBasis, type QaReceiptCaptureBasis } from "./qa-consequence-preview";

/** Current native read authority, evaluated in the same statement as disclosure.
 * Optional credential is the authenticated transport identity, never a request argument.
 * The shared generation predicate retains existing legacy-token compatibility.
 */
function historyReadAuthority(tokenParam: "$4" | "$5"): string {
  return `SELECT DISTINCT p.id FROM projects p
    JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2::uuid
    JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2::uuid
    JOIN users u ON u.id=$2::uuid AND u.active_organization_id=p.organization_id
   WHERE p.id=$1::uuid
     AND (to_jsonb(p)->>'deleted_at') IS NULL
     AND (to_jsonb(p)->>'archived_at') IS NULL
     AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
     AND (to_jsonb(pm)->>'deleted_at') IS NULL
     AND (to_jsonb(om)->>'deleted_at') IS NULL
     AND (${tokenParam}::uuid IS NULL OR EXISTS (
       SELECT 1 FROM api_tokens t WHERE t.id=${tokenParam}::uuid
         AND t.project_id=p.id AND t.user_id=$2::uuid
         AND EXISTS (SELECT 1 FROM unnest(string_to_array(t.scopes,',')) AS scope(value) WHERE btrim(scope.value)='read')
         AND ${API_TOKEN_CURRENT_GENERATION_SQL}
     ))`;
}

/** Internal history entry. This does not signal delivery or user acceptance. */
export interface PersistedGraphObservation {
  id: string;
  revision: string;
  stored: boolean;
  reviewReceipt: QaChangeReviewReceipt | null;
}

/**
 * A project-serialized, authorized, database-backed capture path. It is never
 * exposed through REST/MCP and never accepts a client-supplied snapshot.
 * No notifications or approvals are issued from this writer.
 */
@Injectable()
export class CurrentCacheGraphHistory {
  constructor(
    private readonly db: DatabaseService,
    private readonly reader: CurrentCacheGraphReader
  ) {}

  /**
   * Read-only, bounded review feed. This is not a new public QA inbox.
   * Authorization and data selection happen in the SAME SQL statement so a
   * revoked member never receives an earlier captured private snapshot.
   */
  async listForUser(
    userId: string | null | undefined,
    projectId: string,
    limit = 25,
    beforeId?: unknown,
    apiTokenId?: string
  ): Promise<Array<{
    id: string;
    revision: string;
    capturedAt: string;
    reviewReceipt: QaChangeReviewReceipt | null;
    changeState: "baseline" | "source_scope_changed" | "changed";
  }>> {
    if (!userId) throw new ForbiddenException({ error: "Authenticated project membership required" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ConflictException({ error: "Graph history limit must be 1–100" });
    }
    if (beforeId !== undefined && (typeof beforeId !== "string" || !/^[1-9][0-9]*$/.test(beforeId) ||
        beforeId.length > 19 || BigInt(beforeId) > 9223372036854775807n)) {
      throw new ConflictException({ error: "Invalid history cursor" });
    }
    const result = await this.db.query<{
      authorized: boolean;
      entries: Array<{
        id: string; revision: string; capturedAt: string; reviewReceipt: QaChangeReviewReceipt | null;
        changeState: "baseline" | "source_scope_changed" | "changed"
      }>;
    }>(
      `WITH allowed AS MATERIALIZED (${historyReadAuthority("$5")})
       , bounded_history AS MATERIALIZED (
         -- The oldest returned row needs exactly one older project occurrence
         -- for its changeState. Bound metadata before sequencing; never
         -- materialize all historical receipt payloads merely to return a page.
         SELECT h.id, h.contract_id, h.source_scope_fingerprint
           FROM graph_capture_history h
          WHERE h.project_id=$1::uuid AND EXISTS (SELECT 1 FROM allowed)
            AND ($3::bigint IS NULL OR h.id < $3::bigint)
          ORDER BY h.id DESC LIMIT ($4::int + 1)
       ), sequenced AS (
         SELECT h.*,
           LAG(h.contract_id) OVER (ORDER BY h.id) AS prior_contract,
           LAG(h.source_scope_fingerprint) OVER (ORDER BY h.id) AS prior_scope
           FROM bounded_history h
       ), page AS MATERIALIZED (
         SELECT * FROM sequenced ORDER BY id DESC LIMIT $4
       )
       SELECT EXISTS(SELECT 1 FROM allowed) AS authorized,
              COALESCE(
                (SELECT jsonb_agg(jsonb_build_object(
                   'id', x.id::text, 'revision', h.revision,
                   'capturedAt', h.captured_at, 'reviewReceipt', h.review_receipt_json,
                   'changeState', CASE
                     WHEN x.prior_contract IS NULL THEN 'baseline'
                     WHEN x.prior_contract IS DISTINCT FROM x.contract_id
                       OR x.prior_scope IS DISTINCT FROM x.source_scope_fingerprint
                       THEN 'source_scope_changed'
                     ELSE 'changed' END
                 ) ORDER BY x.id DESC)
                   FROM page x JOIN graph_capture_history h
                     ON h.id=x.id AND h.project_id=$1::uuid),
                '[]'::jsonb
              ) AS entries`,
      [projectId, userId, beforeId ?? null, limit, apiTokenId ?? null]
    );
    if (!result.rows[0]?.authorized) {
      throw new ForbiddenException({ error: "Project membership required for graph history" });
    }
    return result.rows[0].entries;
  }

  /**
   * Read one exact existing QA observation for a member. The membership check and the
   * selected receipt are evaluated inside the SAME SQL statement; this cannot expose
   * another project's receipt after a role revocation or project archival.
   *
   * This is read-only. It does not capture sources, generate tests, or approve anything.
   */
  async readReceiptForUser(
    userId: string | null | undefined, projectId: string, historyId: unknown, apiTokenId?: string
  ): Promise<QaChangeReviewReceipt> {
    return (await this.readReceiptWithCaptureBasisForUser(userId, projectId, historyId, apiTokenId)).receipt;
  }

  /** Compare receipt, immediate predecessor and latest persisted capture at one authorized read boundary. */
  async readReceiptWithCaptureBasisForUser(
    userId: string | null | undefined, projectId: string, historyId: unknown, apiTokenId?: string
  ): Promise<{ receipt: QaChangeReviewReceipt; captureBasis: QaReceiptCaptureBasis }> {
    if (!userId) throw new ForbiddenException({ error: "Authenticated project membership required" });
    if (typeof historyId !== "string" || !/^[1-9][0-9]{0,18}$/.test(historyId) ||
        BigInt(historyId) > 9223372036854775807n) {
      throw new NotFoundException({ error: "QA change receipt not found" });
    }
    const result = await this.db.query<{
      authorized: boolean;
      authorized_project_id: string | null;
      receipt: QaChangeReviewReceipt | null;
      selected_metadata: unknown;
      latest_metadata: unknown;
      predecessor_metadata: unknown;
    }>(
      `WITH allowed AS MATERIALIZED (${historyReadAuthority("$4")}), selected AS MATERIALIZED (
         SELECT h.id, h.contract_id, h.source_scope_fingerprint, h.revision, h.review_receipt_json
           FROM graph_capture_history h JOIN allowed a ON a.id=h.project_id
          WHERE h.id=$3::bigint AND h.review_receipt_json IS NOT NULL
       ), predecessor AS MATERIALIZED (
         SELECT h.id, h.contract_id, h.source_scope_fingerprint, h.revision
           FROM graph_capture_history h JOIN allowed a ON a.id=h.project_id
           JOIN selected s ON h.id<s.id
          ORDER BY h.id DESC LIMIT 1
       ), latest AS MATERIALIZED (
         SELECT h.id, h.contract_id, h.source_scope_fingerprint, h.revision
           FROM graph_capture_history h JOIN allowed a ON a.id=h.project_id
          WHERE EXISTS (SELECT 1 FROM selected)
          ORDER BY h.id DESC LIMIT 1
       )
       SELECT EXISTS(SELECT 1 FROM allowed) AS authorized,
              (SELECT id::text FROM allowed) AS authorized_project_id,
              (SELECT review_receipt_json FROM selected) AS receipt,
              (SELECT jsonb_build_object('id', id::text, 'contractId', contract_id,
                 'scopeFingerprint', source_scope_fingerprint, 'revision', revision)
                 FROM selected) AS selected_metadata,
              (SELECT jsonb_build_object('id', id::text, 'contractId', contract_id,
                 'scopeFingerprint', source_scope_fingerprint, 'revision', revision)
                 FROM predecessor) AS predecessor_metadata,
              (SELECT jsonb_build_object('id', id::text, 'contractId', contract_id,
                 'scopeFingerprint', source_scope_fingerprint, 'revision', revision)
                 FROM latest) AS latest_metadata`,
      [projectId, userId, historyId, apiTokenId ?? null]
    );
    if (!result.rows[0]?.authorized) {
      throw new ForbiddenException({ error: "Project membership required for graph receipt" });
    }
    const receipt = result.rows[0].receipt;
    // Validate retained provenance against the identity authorized by this very statement.
    // Do not rewrite a historical receipt or compare against caller spelling.
    const canonicalProjectId = result.rows[0].authorized_project_id;
    if (!receipt || !canonicalProjectId || receipt.projectId !== canonicalProjectId) {
      throw new NotFoundException({ error: "QA change receipt not found" });
    }
    return { receipt, captureBasis: classifyReceiptCaptureBasis(
      receipt, historyId, result.rows[0].selected_metadata, result.rows[0].latest_metadata,
      result.rows[0].predecessor_metadata
    ) };
  }

  /** Only invoked by the server-owned binding+Git verifier coordinator. */
  async captureVerifiedImplementationForUser(
    userId: string | null | undefined,
    projectId: string,
    verified: { binding: ProjectSourceBinding; observation: VerifiedPinnedSource; revalidatePinnedRef: () => Promise<boolean> },
    apiTokenId?: string
  ): Promise<PersistedGraphObservation> {
    if (!verified || !(verified.observation instanceof VerifiedPinnedSource) ||
        typeof verified.revalidatePinnedRef !== "function" ||
        verified.binding.projectId !== projectId ||
        typeof verified.binding.bindingGeneration !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(verified.binding.bindingGeneration) ||
        verified.observation.value.projectId !== projectId ||
        verified.binding.repositoryId !== verified.observation.value.repositoryId ||
        verified.binding.refName !== verified.observation.value.refName ||
        JSON.stringify([...verified.binding.selectionPrefixes].sort()) !==
          JSON.stringify([...(verified.observation.value.selectionPrefixes ?? [])].sort())) {
      throw new ConflictException({ error: "Source observation does not match authorized binding" });
    }
    return this.recordForUser(userId, projectId, verified, apiTokenId);
  }

  async captureForUser(userId: string | null | undefined, projectId: string): Promise<PersistedGraphObservation> {
    return this.recordForUser(userId, projectId);
  }

  private async recordForUser(
    userId: string | null | undefined,
    projectId: string,
    verified?: { binding: ProjectSourceBinding; observation: VerifiedPinnedSource; revalidatePinnedRef: () => Promise<boolean> },
    apiTokenId?: string
  ): Promise<PersistedGraphObservation> {
    if (!userId) throw new ForbiddenException({ error: "Authenticated project membership required" });
    return this.db.transaction(async (client) => {
      // Serialize all history writers for one project. The source is captured
      // after the lock on this same transaction client, not on a separate pool
      // connection where another commit could reorder our observations.
      // Hash the database UUID identity, not the spelling supplied by the caller.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", [projectId]);
      if (verified) {
        // Hold the configured binding stable until COMMIT; a retired/changed
        // binding must never authorize a historical source assertion.
        const scoped = await client.query<{ project_id: string }>(
          `SELECT b.project_id FROM project_source_bindings b
             WHERE b.project_id=$1::uuid AND b.enabled=true
               AND b.repository_id=$2 AND b.checkout_key=$3 AND b.ref_name=$4
               AND b.selection_prefixes=$5::text[] AND b.binding_generation=$6::uuid
             FOR SHARE OF b`,
          [projectId, verified.binding.repositoryId, verified.binding.checkoutKey,
            verified.binding.refName, verified.binding.selectionPrefixes, verified.binding.bindingGeneration]
        );
        if (scoped.rows.length !== 1) {
          throw new ConflictException({ error: "Source binding changed before graph history commit" });
        }
      }
      // The reader owns current native workspace authority. Reuse its locked
      // credential fence after the project/binding waits and before the second
      // protected Git read, not only before replay or durable history. These
      // same-transaction authority locks remain held through ref validation
      // and commit; binding-before-authority lock order stays unchanged.
      const native = apiTokenId === undefined
        ? await this.reader.captureForUserInTransaction(userId, projectId, client)
        : await this.reader.captureForUserInTransaction(userId, projectId, client, apiTokenId);
      if (verified) {
        // Source bytes were pinned BEFORE the DB transaction. Recheck the
        // branch under the project lock so an older scan cannot commit after
        // a newer scan and masquerade as a reverse-ordered implementation change.
        let current = false;
        try { current = await verified.revalidatePinnedRef(); } catch { current = false; }
        if (!current) {
          throw new ConflictException({ error: "Source ref moved before graph history commit" });
        }
      }
      const capture = verified
        ? (() => {
          const projected = projectImplementationObservations(native, verified.observation.value);
          // Current generation is independently read and held through commit.
          // Equal settings after disable/re-enable are not the same scope.
          // Legacy captures have no generation; leave their original receipts
          // intact and never compare them as a continuous current generation.
          return {
            ...projected,
            sourceScopeFingerprint: createHash("sha256").update(JSON.stringify([
              "tesbo-native-source-binding-scope-v1", projected.sourceScopeFingerprint, verified.binding.bindingGeneration
            ])).digest("hex"),
            sourceBindingGeneration: verified.binding.bindingGeneration,
            // Byte-checked Git is still not verified runtime semantics.
            sourceByteEvidence: "verified_pinned_git" as const
          };
        })()
        : native;
      if (capture.inventoryStatus !== "complete" || !capture.snapshot ||
          capture.unresolvedDiagnostics.length !== 0) {
        throw new ConflictException({
          error: "Graph capture not comparable: cached source inventory incomplete or ambiguous",
          diagnostics: capture.unresolvedDiagnostics
        });
      }

      const previous = await client.query<{ id: string; capture_json: GraphCaptureForComparison }>(
        `SELECT h.id::text AS id, h.capture_json
           FROM graph_capture_history h
          WHERE h.project_id = $1::uuid ORDER BY h.id DESC LIMIT 1`,
        [projectId]
      );
      const before = previous.rows[0]?.capture_json ?? null;
      if (before?.contractId === capture.contractId &&
          before.sourceScopeFingerprint === capture.sourceScopeFingerprint &&
          before.snapshot?.revision === capture.snapshot.revision) {
        return { id: previous.rows[0].id, revision: capture.snapshot.revision,
          stored: false, reviewReceipt: null };
      }

      // Repointed/missing source scopes are discontinuities, not a clean delta.
      // Keep the new observation, but never claim QA candidates across scopes.
      const receipt = before?.snapshot && before.inventoryStatus === "complete" &&
        before.contractId === capture.contractId &&
        before.sourceScopeFingerprint === capture.sourceScopeFingerprint
          ? prepareQaChangeReviewReceipt(before, capture)
          : null;

      // Second membership recheck in the INSERT itself: a revoked principal
      // cannot persist a capture even if authorization changed after the SELECT.
      const saved = await client.query<{ id: string }>(
        `INSERT INTO graph_capture_history
           (project_id, captured_by_user_id, contract_id, source_scope_fingerprint,
            revision, capture_json, review_receipt_json)
         SELECT p.id, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb
           FROM projects p
           JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2::uuid
           JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2::uuid
           JOIN users u ON u.id=$2::uuid AND u.active_organization_id=p.organization_id
          WHERE p.id=$1::uuid
            AND (to_jsonb(p)->>'deleted_at') IS NULL
            AND (to_jsonb(p)->>'archived_at') IS NULL
            AND COALESCE((to_jsonb(p)->>'is_archived')::boolean,false)=false
            AND (to_jsonb(pm)->>'deleted_at') IS NULL
            AND (to_jsonb(om)->>'deleted_at') IS NULL
          RETURNING id::text`,
        [projectId, userId, capture.contractId, capture.sourceScopeFingerprint,
          capture.snapshot.revision, JSON.stringify(capture), receipt ? JSON.stringify(receipt) : null]
      );
      if (saved.rows.length !== 1) {
        throw new ForbiddenException({ error: "Project membership changed before graph history commit" });
      }
      return { id: saved.rows[0].id, revision: capture.snapshot.revision,
        stored: true, reviewReceipt: receipt };
    });
  }
}
