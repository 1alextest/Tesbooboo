import { qaChangeReviewReceiptIdentity, type QaChangeReviewReceipt } from './qa-change-review-receipt';
import { CURRENT_CACHE_PROJECTION_CONTRACT } from './current-cache-graph-projection';
import { IMPLEMENTATION_PROJECTION_CONTRACT } from './implementation-observation-graph';
import { isImplementationObservationNodeId, readSourceDeclarationReview, type SourceDeclarationReview } from './qa-source-declaration-review';
import { readCachedReferenceLossReview, type CachedReferenceLossReview } from './qa-cached-reference-review';

/**
 * A truthful, *read-only* explanation of one already-committed and project-authorized
 * graph review receipt. No AI/provider calls or new record lifecycle.
 *
 * An explicit cached source reference can nominate a case for investigation, but cannot
 * establish a normative policy, semantic cause, model conformance or an actual test pass.
 */
/** Relative to the latest persisted capture, not live source freshness or approval. */
export type QaReceiptCaptureBasis =
  | "latest_recorded"
  | "historical_later_same_scope"
  | "historical_later_other_scope"
  | "unknown";

type CaptureMetadata = { id: string; contractId: string; scopeFingerprint: string; revision: string };

function isCaptureMetadata(value: unknown): value is CaptureMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && /^[1-9][0-9]{0,18}$/.test(row.id) &&
    BigInt(row.id) <= 9223372036854775807n &&
    [row.contractId, row.scopeFingerprint, row.revision].every(v => typeof v === "string" && v.trim().length > 0);
}

/**
 * Selected receipt, immediate project predecessor and latest metadata must
 * come from the same authorized ledger read. The writer compares consecutive
 * captures in a single scope; a matching earlier revision is not sufficient.
 * A later capture cannot silently refresh an older receipt. This is recorded
 * lineage consistency, not authenticated semantics or live source freshness.
 */
export function classifyReceiptCaptureBasis(
  receipt: QaChangeReviewReceipt, historyId: string, selected: unknown, latest: unknown, predecessor: unknown
): QaReceiptCaptureBasis {
  if (!isCaptureMetadata(selected) || !isCaptureMetadata(latest) || !isCaptureMetadata(predecessor) ||
      selected.id !== historyId || selected.contractId !== receipt.source?.contractId ||
      selected.scopeFingerprint !== receipt.source?.scopeFingerprint ||
      selected.revision !== receipt.source?.toRevision ||
      BigInt(predecessor.id) >= BigInt(selected.id) ||
      predecessor.contractId !== selected.contractId ||
      predecessor.scopeFingerprint !== selected.scopeFingerprint ||
      predecessor.revision !== receipt.source?.fromRevision ||
      predecessor.revision === selected.revision ||
      BigInt(latest.id) < BigInt(selected.id)) return "unknown";
  // The authorized reader already checked the project's native identity.
  // Reuse the writer's exact transition key; a valid-looking foreign/stale
  // key must not certify recorded lineage. This is not content authentication.
  if (typeof receipt.projectId !== "string" || !receipt.projectId ||
      receipt.id !== qaChangeReviewReceiptIdentity(receipt.projectId, {
        contractId: selected.contractId, scopeFingerprint: selected.scopeFingerprint,
        fromRevision: predecessor.revision, toRevision: selected.revision
      })) return "unknown";
  const sameScope = latest.contractId === selected.contractId &&
    latest.scopeFingerprint === selected.scopeFingerprint;
  if (latest.id === selected.id) {
    return sameScope && latest.revision === selected.revision ? "latest_recorded" : "unknown";
  }
  return sameScope ? "historical_later_same_scope" : "historical_later_other_scope";
}

export interface QaConsequencePreview {
  receiptId: string;
  projectId: string;
  source: QaChangeReviewReceipt['source'];
  status: 'needs_qa_triage';
  basis: QaChangeReviewReceipt['evidence']['basis'];
  candidateEffects: Array<{
    caseNodeId: string;
    requirementNodeIds: string[];
    observedReasons: string[];
    consequence: 'review_existing_case_expectations';
    confidence: 'candidate_only';
    condition: 'independent_expectation_and_applicability_review_required';
  }>;
  /** Receipt-time nominations only; null means this cached-graph projection is unavailable. */
  cachedRequirementReview: {
    changedRequirementCount: number;
    withoutNomination: Array<{ requirementNodeId: string; change: 'added' | 'modified' | 'removed' }>;
  } | null;
  cachedReferenceLossReview: CachedReferenceLossReview | null;
  sourceDeclarationReview: SourceDeclarationReview | null;
  unlinkedCaseNodeIds: string[];
  changedNodeIds: string[];
  unlinkedOrUnprovenChange: boolean;
  unsupportedClaims: readonly [
    'approved_policy_consequences',
    'user_manual_consequences',
    'semantic_causality',
    'deployment_impact',
    'executed_coverage'
  ];
  coverageAssertion: 'none';
  executionAssertion: 'none';
  sourceFreshness: 'unverified';
  nextAction: 'qa_review';
}

/** Keep the current cache projector's canonical tuple and project boundary.
 * Unsupported graph contracts and invalid identities cannot certify an empty inventory.
 */
function cachedNodeKind(id: unknown, projectId: string): 'case' | 'requirement' | null {
  if (typeof id !== 'string') return null;
  try {
    const parts: unknown = JSON.parse(id);
    if (!Array.isArray(parts) || JSON.stringify(parts) !== id || parts[1] !== projectId) return null;
    const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
    if (parts.length === 3 && parts[0] === 'test_case' && nonempty(parts[2])) return 'case';
    if (parts.length === 4 && parts[0] === 'cached_requirement' &&
        ['jira', 'linear', 'notion'].includes(parts[2]) && nonempty(parts[3])) return 'requirement';
    return null;
  } catch { return null; }
}

function summarizeCachedRequirementReview(receipt: QaChangeReviewReceipt): QaConsequencePreview['cachedRequirementReview'] {
  const cacheOnly = receipt.source.contractId === CURRENT_CACHE_PROJECTION_CONTRACT;
  const combined = receipt.source.contractId === IMPLEMENTATION_PROJECTION_CONTRACT;
  if (!cacheOnly && !combined) return null;
  // Validate recognized projection identities even if its evidence basis
  // cannot qualify the summary. Do not emit an invalid candidate projection.
  const changes = new Map<string, 'added' | 'modified' | 'removed'>();
  const seenNodes = new Set<string>();
  for (const [change, ids] of [
    ['added', receipt.changed.addedNodeIds],
    ['modified', receipt.changed.modifiedNodeIds],
    ['removed', receipt.changed.removedNodeIds]
  ] as const) {
    for (const id of ids) {
      const kind = cachedNodeKind(id, receipt.projectId);
      if ((!kind && !(combined && isImplementationObservationNodeId(id, receipt.projectId))) ||
          seenNodes.has(id)) throw new MalformedQaConsequenceReceiptError();
      seenNodes.add(id);
      if (kind === 'requirement') changes.set(id, change);
    }
  }
  const nominated = new Set<string>();
  const seenCases = new Set<string>();
  for (const candidate of receipt.candidates) {
    if (cachedNodeKind(candidate.caseNodeId, receipt.projectId) !== 'case' ||
        seenCases.has(candidate.caseNodeId) || !Array.isArray(candidate.requirementNodeIds)) {
      throw new MalformedQaConsequenceReceiptError();
    }
    seenCases.add(candidate.caseNodeId);
    for (const id of candidate.requirementNodeIds) {
      if (cachedNodeKind(id, receipt.projectId) !== 'requirement') throw new MalformedQaConsequenceReceiptError();
      nominated.add(id);
    }
  }
  if (receipt.unlinkedCaseNodeIds.some(id => cachedNodeKind(id, receipt.projectId) !== 'case')) {
    throw new MalformedQaConsequenceReceiptError();
  }
  if (cacheOnly ? receipt.evidence.basis !== 'cached_source_reference_only' :
      !['source_declaration_unattested', 'verified_source_bytes_unverified_semantics'].includes(receipt.evidence.basis)) {
    return null;
  }
  // A nomination may describe a historical edge, not a currently linked or approved case.
  // Never translate the absence of a receipt-time nomination into confirmed missing coverage.
  return {
    changedRequirementCount: changes.size,
    withoutNomination: [...changes].filter(([id]) => !nominated.has(id))
      .map(([requirementNodeId, change]) => ({ requirementNodeId, change }))
      .sort((a, b) => a.requirementNodeId.localeCompare(b.requirementNodeId))
  };
}

/** A retained representation may be structurally invalid even after an authorized
 * exact native read. This error means explanation is unavailable, not that the
 * receipt or any historical native handoff should be deleted or rewritten. */
export class MalformedQaConsequenceReceiptError extends Error {
  constructor() {
    super('Malformed authoritative QA review receipt');
    this.name = 'MalformedQaConsequenceReceiptError';
  }
}

function nonblankReceiptString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function receiptStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonblankReceiptString) && new Set(value).size === value.length;
}

export function explainQaConsequenceReceipt(receipt: QaChangeReviewReceipt): QaConsequencePreview {
  if (!receipt || receipt.status !== 'needs_qa_triage' ||
      !nonblankReceiptString(receipt.projectId) || !nonblankReceiptString(receipt.id) ||
      !nonblankReceiptString(receipt.source?.contractId) ||
      !nonblankReceiptString(receipt.source?.scopeFingerprint) ||
      !nonblankReceiptString(receipt.source?.fromRevision) ||
      !nonblankReceiptString(receipt.source?.toRevision) ||
      !Array.isArray(receipt.candidates) ||
      !receipt.candidates.every(candidate => candidate !== null && typeof candidate === 'object' &&
        !Array.isArray(candidate) && nonblankReceiptString(candidate.caseNodeId) &&
        receiptStringList(candidate.requirementNodeIds) && receiptStringList(candidate.reasons) &&
        candidate.reasons.length > 0 &&
        candidate.reasons.every(reason => ['case_changed', 'requirement_reference', 'reference_changed'].includes(reason))) ||
      !receiptStringList(receipt.unlinkedCaseNodeIds) ||
      !receipt.changed || !receiptStringList(receipt.changed.addedNodeIds) ||
      !receiptStringList(receipt.changed.modifiedNodeIds) ||
      !receiptStringList(receipt.changed.removedNodeIds) ||
      !receiptStringList(receipt.changed.addedEdgeIds) ||
      !receiptStringList(receipt.changed.modifiedEdgeIds) ||
      !receiptStringList(receipt.changed.removedEdgeIds) ||
      !receipt.evidence ||
      !['cached_source_reference_only', 'source_declaration_unattested',
        'verified_source_bytes_unverified_semantics'].includes(receipt.evidence.basis) ||
      receipt.evidence.coverageAssertion !== 'none' || receipt.evidence.executionAssertion !== 'none') {
    throw new MalformedQaConsequenceReceiptError();
  }
  // The writer produces disjoint change partitions and one nomination per
  // case. Do not collapse contradictory or repeated records into a clean set.
  const changedNodeIds = [
    ...receipt.changed.addedNodeIds,
    ...receipt.changed.modifiedNodeIds,
    ...receipt.changed.removedNodeIds
  ];
  const changedEdgeIds = [
    ...receipt.changed.addedEdgeIds,
    ...receipt.changed.modifiedEdgeIds,
    ...receipt.changed.removedEdgeIds
  ];
  if (new Set(changedNodeIds).size !== changedNodeIds.length ||
      new Set(changedEdgeIds).size !== changedEdgeIds.length ||
      new Set(receipt.candidates.map(candidate => candidate.caseNodeId)).size !== receipt.candidates.length) {
    throw new MalformedQaConsequenceReceiptError();
  }
  const cachedRequirementReview = summarizeCachedRequirementReview(receipt);
  changedNodeIds.sort();
  const effects = receipt.candidates.map(candidate => ({
    caseNodeId: candidate.caseNodeId,
    requirementNodeIds: [...candidate.requirementNodeIds].sort(),
    observedReasons: [...candidate.reasons].sort(),
    consequence: 'review_existing_case_expectations' as const,
    confidence: 'candidate_only' as const,
    condition: 'independent_expectation_and_applicability_review_required' as const
  })).sort((a, b) => a.caseNodeId.localeCompare(b.caseNodeId));
  // Unsupported contracts retain their bounded historical explanation but
  // cannot qualify the cached-requirement inventory.
  return {
    receiptId: receipt.id,
    projectId: receipt.projectId,
    source: { ...receipt.source },
    status: 'needs_qa_triage',
    basis: receipt.evidence.basis,
    candidateEffects: effects,
    cachedRequirementReview,
    cachedReferenceLossReview: cachedRequirementReview !== null
      ? readCachedReferenceLossReview(receipt.cachedReferenceLossReview, receipt.projectId, receipt.candidates, receipt.changed.removedNodeIds) : null,
    sourceDeclarationReview: receipt.source.contractId === IMPLEMENTATION_PROJECTION_CONTRACT &&
      (receipt.evidence.basis === 'source_declaration_unattested' ||
        receipt.evidence.basis === 'verified_source_bytes_unverified_semantics')
      ? readSourceDeclarationReview(receipt.sourceDeclarationReview, receipt.projectId, receipt.changed) : null,
    unlinkedCaseNodeIds: [...receipt.unlinkedCaseNodeIds].sort(),
    changedNodeIds,
    // A reference-derived candidate is not independent assurance of actual consequences.
    // Mixed source deltas remain unproven even when one possible case link is nominated.
    unlinkedOrUnprovenChange: changedNodeIds.length > 0 ||
      receipt.changed.addedEdgeIds.length > 0 || receipt.changed.modifiedEdgeIds.length > 0 ||
      receipt.changed.removedEdgeIds.length > 0,
    unsupportedClaims: [
      'approved_policy_consequences',
      'user_manual_consequences',
      'semantic_causality',
      'deployment_impact',
      'executed_coverage'
    ],
    coverageAssertion: 'none',
    executionAssertion: 'none',
    sourceFreshness: 'unverified',
    nextAction: 'qa_review'
  };
}
