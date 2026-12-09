import { createHash } from "node:crypto";
import { compareComparableGraphCaptures, type GraphCaptureForComparison } from "./graph-comparison-gate";
import { deriveQaReviewCandidates, type QaReviewCandidate } from "./qa-review-candidates";
import { IMPLEMENTATION_PROJECTION_CONTRACT } from "./implementation-observation-graph";
import { deriveSourceDeclarationReview, type SourceDeclarationReview } from "./qa-source-declaration-review";
import { CURRENT_CACHE_PROJECTION_CONTRACT } from "./current-cache-graph-projection";
import { deriveCachedReferenceLossReview, type CachedReferenceLossReview } from "./qa-cached-reference-review";

/**
 * Internal immutable-data proposal for the existing Tesbo QA review/notification
 * workflow, NOT a new notification store, actor or approval authority.
 * Only a server-side, authenticated capture provider may supply these inputs.
 */
export interface QaChangeReviewReceipt {
  id: string;
  projectId: string;
  source: {
    contractId: string;
    scopeFingerprint: string;
    fromRevision: string;
    toRevision: string;
  };
  status: "needs_qa_triage";
  /** Exact source delta, including changes with no explicitly linked test case. */
  changed: {
    addedNodeIds: string[];
    modifiedNodeIds: string[];
    removedNodeIds: string[];
    addedEdgeIds: string[];
    modifiedEdgeIds: string[];
    removedEdgeIds: string[];
  };
  /** Additive receipt-time view; historical receipts may not carry it. */
  sourceDeclarationReview?: SourceDeclarationReview | null;
  /** Recorded loss of the last explicit cached case reference; not coverage. */
  cachedReferenceLossReview?: CachedReferenceLossReview | null;
  candidates: QaReviewCandidate[];
  unlinkedCaseNodeIds: string[];
  evidence: {
    basis: "cached_source_reference_only" | "source_declaration_unattested" | "verified_source_bytes_unverified_semantics";
    upstreamFreshness: "unverified";
    coverageAssertion: "none";
    executionAssertion: "none";
    verification: "not_performed";
  };
}

/** Stable transition identity, not a signature or full receipt-content digest. */
export function qaChangeReviewReceiptIdentity(projectId: string, source: QaChangeReviewReceipt["source"]): string {
  return createHash("sha256").update(JSON.stringify([
    "tesbo-qa-review-receipt-v1",
    projectId,
    source.contractId,
    source.scopeFingerprint,
    source.fromRevision,
    source.toRevision
  ]), "utf8").digest("hex");
}

/**
 * Stable identity gives a future native notification writer an idempotency key.
 * It is computed from the actual compared revisions + source contract/scope;
 * retries cannot manufacture distinct work, and another project/scope cannot
 * collide. The presence of a receipt is NOT proof that it has been delivered.
 */
export function prepareQaChangeReviewReceipt(
  before: GraphCaptureForComparison,
  after: GraphCaptureForComparison
): QaChangeReviewReceipt | null {
  const impact = deriveQaReviewCandidates(before, after);
  const delta = compareComparableGraphCaptures(before, after);
  // No change, no notification; an existing unlinked case is NOT itself
  // proof of a new gap and must not generate endless repeat notifications.
  if (before.snapshot!.revision === after.snapshot!.revision) return null;
  // A source-only change can still require triage even if there are no linked
  // test cases; do not silently lose this as "no impact."
  const source = {
    contractId: before.contractId,
    scopeFingerprint: before.sourceScopeFingerprint,
    fromRevision: impact.fromRevision,
    toRevision: impact.toRevision
  };
  const id = qaChangeReviewReceiptIdentity(impact.projectId, source);

  return {
    id,
    projectId: impact.projectId,
    source,
    status: "needs_qa_triage",
    changed: {
      addedNodeIds: delta.addedNodes,
      modifiedNodeIds: delta.modifiedNodes,
      removedNodeIds: delta.removedNodes,
      addedEdgeIds: delta.addedEdges,
      modifiedEdgeIds: delta.modifiedEdges,
      removedEdgeIds: delta.removedEdges
    },
    ...(after.contractId === IMPLEMENTATION_PROJECTION_CONTRACT ? {
      sourceDeclarationReview: deriveSourceDeclarationReview(before.snapshot!, after.snapshot!, delta)
    } : {}),
    ...(after.contractId === CURRENT_CACHE_PROJECTION_CONTRACT ||
      after.contractId === IMPLEMENTATION_PROJECTION_CONTRACT ? {
      cachedReferenceLossReview: deriveCachedReferenceLossReview(before.snapshot!, after.snapshot!)
    } : {}),
    candidates: impact.candidates,
    unlinkedCaseNodeIds: impact.unlinkedCaseNodeIds,
    evidence: {
      basis: after.contractId === IMPLEMENTATION_PROJECTION_CONTRACT
        ? ("sourceByteEvidence" in after && after.sourceByteEvidence === "verified_pinned_git"
          ? "verified_source_bytes_unverified_semantics"
          : "source_declaration_unattested")
        : "cached_source_reference_only",
      upstreamFreshness: "unverified",
      coverageAssertion: "none",
      executionAssertion: "none",
      verification: "not_performed"
    }
  };
}
