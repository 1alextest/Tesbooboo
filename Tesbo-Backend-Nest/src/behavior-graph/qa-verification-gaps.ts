import type { QaRunCaseLink } from "./graph-review-run-links";

/**
 * An assessment of remaining human QA work derived only from the committed
 * review receipt and current canonical Tesbo run links. It is NOT coverage,
 * deployed-build attestation, evidence-byte verification, or approval.
 */
export interface QaVerificationGaps {
  nominatedCaseCount: number;
  /** Currently attached to an active canonical run, not merely linked in history. */
  selectedCaseCount: number;
  notSelectedCount: number;
  /** Durable prior selections whose case is no longer active in any nominated run. */
  historicalSelectionOnlyCount: number;
  withoutSubsequentResultCount: number;
  withSubsequentResultCount: number;
  withLaterEvidenceMetadataCount: number;
  historicalResultOnlyCount: number;
  invalidOrRepeatedNominationCount: number;
  unlinkedCaseNodeCount: number;
  observedChangeCount: number;
  sourceOnlyChangeNeedsTriage: boolean;
  coverageAssertion: "none";
  approvalAssertion: "none";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function candidateId(value: unknown, projectId: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const node = (value as { caseNodeId?: unknown }).caseNodeId;
  if (typeof node !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(node);
    if (!Array.isArray(parsed) || parsed.length !== 3 ||
        parsed[0] !== "test_case" || parsed[1] !== projectId ||
        typeof parsed[2] !== "string" || !UUID.test(parsed[2]) ||
        parsed[2] !== parsed[2].toLowerCase()) return null;
    // Match the canonical UUID text in the native writer; never normalize a
    // contradictory retained identity into a positive nomination.
    return parsed[2];
  } catch { return null; }
}

function countChanged(receipt: Record<string, unknown>): number {
  const changed = receipt.changed;
  if (!changed || typeof changed !== "object" || Array.isArray(changed)) return 0;
  const ids = new Set<string>();
  for (const key of ["addedNodeIds", "modifiedNodeIds", "removedNodeIds",
    "addedEdgeIds", "modifiedEdgeIds", "removedEdgeIds"]) {
    const values = (changed as Record<string, unknown>)[key];
    if (!Array.isArray(values)) continue;
    for (const value of values) if (typeof value === "string") ids.add(key + ":" + value);
  }
  return ids.size;
}

export function summarizeQaVerificationGaps(
  projectId: string, receipt: unknown, links: readonly QaRunCaseLink[]
): QaVerificationGaps | null {
  const r = receipt && typeof receipt === "object" && !Array.isArray(receipt)
    ? receipt as Record<string, unknown> : null;
  // The native history container is not proof of the nested receipt scope.
  // An unavailable population must not be reported as a confirmed empty one.
  if (!r || r.projectId !== projectId || !Array.isArray(r.candidates)) return null;
  const raw = r.candidates;
  const ids = new Set<string>();
  let invalidOrRepeatedNominationCount = 0;
  for (const entry of raw) {
    const id = candidateId(entry, projectId);
    if (!id || ids.has(id)) invalidOrRepeatedNominationCount++;
    else ids.add(id);
  }

  let selectedCaseCount = 0, historicalSelectionOnlyCount = 0;
  let withSubsequentResultCount = 0, withLaterEvidenceMetadataCount = 0, historicalResultOnlyCount = 0;
  for (const id of ids) {
    const history = links.filter((link) => link.caseId.toLowerCase() === id);
    // A soft-deleted cycle item/case/run is a valid historical receipt, but
    // it cannot satisfy current QA test selection or contribute a new result.
    const selected = history.filter((link) => link.caseStillInRun);
    if (selected.length) selectedCaseCount++;
    else if (history.length) historicalSelectionOnlyCount++;
    const subsequent = selected.some((link) => link.execution &&
      link.execution.executedAfterHandoff && link.execution.executedAt &&
      link.execution.status !== "Untested");
    if (subsequent) withSubsequentResultCount++;
    if (selected.some((link) => (link.execution?.evidenceAddedAfterHandoffCount ?? 0) > 0)) {
      withLaterEvidenceMetadataCount++;
    }
    if (!subsequent && selected.some((link) => link.execution &&
      link.execution.executedAt && !link.execution.executedAfterHandoff &&
      link.execution.status !== "Untested")) historicalResultOnlyCount++;
  }

  const count = ids.size;
  const observedChangeCount = countChanged(r);
  return {
    nominatedCaseCount: count,
    selectedCaseCount,
    notSelectedCount: count - selectedCaseCount,
    historicalSelectionOnlyCount,
    withoutSubsequentResultCount: count - withSubsequentResultCount,
    withSubsequentResultCount,
    withLaterEvidenceMetadataCount,
    historicalResultOnlyCount,
    invalidOrRepeatedNominationCount,
    unlinkedCaseNodeCount: Array.isArray(r.unlinkedCaseNodeIds) ? r.unlinkedCaseNodeIds.length : 0,
    observedChangeCount,
    sourceOnlyChangeNeedsTriage: raw.length === 0 && observedChangeCount > 0,
    coverageAssertion: "none",
    approvalAssertion: "none"
  };
}
