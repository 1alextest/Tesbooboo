import type { GraphSnapshot } from "./graph-change-impact";
import type { QaReviewCandidate } from "./qa-review-candidates";

const LIMIT = 50;
const REFERENCE = "references_cached_requirement";
export interface CachedReferenceLossReview {
  version: 1;
  lostLastReferenceCount: number;
  leads: Array<{ requirementNodeId: string; previousReferenceCount: number }>;
}

function requirementId(id: unknown, projectId: string): id is string {
  if (typeof id !== "string") return false;
  try {
    const p: unknown = JSON.parse(id);
    return Array.isArray(p) && JSON.stringify(p) === id && p.length === 4 &&
      p[0] === "cached_requirement" && p[1] === projectId &&
      ["jira", "linear", "notion"].includes(p[2]) && typeof p[3] === "string" && p[3].trim().length > 0;
  } catch { return false; }
}

function caseId(id: unknown, projectId: string): id is string {
  if (typeof id !== "string") return false;
  try {
    const p: unknown = JSON.parse(id);
    return Array.isArray(p) && JSON.stringify(p) === id && p.length === 3 &&
      p[0] === "test_case" && p[1] === projectId && typeof p[2] === "string" && p[2].trim().length > 0;
  } catch { return false; }
}

function scopedReferences(snapshot: GraphSnapshot) {
  const nodes = new Map(snapshot.nodes.map(n => [n.id, n.type]));
  return snapshot.edges.filter(edge => edge.type === REFERENCE &&
    nodes.get(edge.from) === "test_case" && nodes.get(edge.to) === "cached_requirement" &&
    caseId(edge.from, snapshot.projectId) && requirementId(edge.to, snapshot.projectId));
}

/** Compare already-authorized, comparable cache or combined implementation snapshots,
 * not live upstream state or coverage. */
export function deriveCachedReferenceLossReview(before: GraphSnapshot, after: GraphSnapshot): CachedReferenceLossReview | null {
  if (before.projectId !== after.projectId) throw new Error("Reference review requires the same project");
  const previousReferences = scopedReferences(before);
  const currentReferences = scopedReferences(after);
  // Rejected reference-labelled relationships are unknown evidence, not absence.
  if (previousReferences.length !== before.edges.filter(e => e.type === REFERENCE).length ||
      currentReferences.length !== after.edges.filter(e => e.type === REFERENCE).length) return null;
  const retained = new Set(after.nodes.filter(n => n.type === "cached_requirement").map(n => n.id));
  const current = new Set(currentReferences.map(e => e.to));
  const previous = new Map<string, Set<string>>();
  for (const edge of previousReferences) {
    if (!retained.has(edge.to) || current.has(edge.to)) continue;
    const cases = previous.get(edge.to) ?? new Set<string>();
    cases.add(edge.from);
    previous.set(edge.to, cases);
  }
  const leads = [...previous].sort(([a], [b]) => a.localeCompare(b))
    .map(([requirementNodeId, cases]) => ({ requirementNodeId, previousReferenceCount: cases.size }));
  return { version: 1, lostLastReferenceCount: leads.length, leads: leads.slice(0, LIMIT) };
}

/** Old or inconsistent receipt projections are unavailable, not zero. Candidate corroboration
 * checks shape/scope only; it cannot re-attest historical or current graph truth. */
export function readCachedReferenceLossReview(value: unknown, projectId: string,
  candidates: readonly QaReviewCandidate[], removedNodeIds: readonly string[]): CachedReferenceLossReview | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Partial<CachedReferenceLossReview>;
  if (r.version !== 1 || typeof r.lostLastReferenceCount !== "number" ||
      !Number.isSafeInteger(r.lostLastReferenceCount) || r.lostLastReferenceCount < 0 ||
      !Array.isArray(r.leads) || r.leads.length !== Math.min(LIMIT, r.lostLastReferenceCount)) return null;
  const byRequirement = new Map<string, Set<string>>();
  const seenCases = new Set<string>();
  const removed = new Set(removedNodeIds);
  for (const candidate of candidates) {
    if (!candidate || !caseId(candidate.caseNodeId, projectId) || seenCases.has(candidate.caseNodeId) ||
        !Array.isArray(candidate.reasons) || candidate.reasons.length === 0 ||
        candidate.reasons.some(reason => !["case_changed", "requirement_reference", "reference_changed"].includes(reason)) ||
        !Array.isArray(candidate.requirementNodeIds) ||
        candidate.requirementNodeIds.some(id => !requirementId(id, projectId)) ||
        new Set(candidate.requirementNodeIds).size !== candidate.requirementNodeIds.length) return null;
    seenCases.add(candidate.caseNodeId);
    if (!candidate.reasons.includes("reference_changed")) continue;
    for (const id of candidate.requirementNodeIds) {
      if (removed.has(id)) continue;
      const cases = byRequirement.get(id) ?? new Set<string>();
      cases.add(candidate.caseNodeId);
      byRequirement.set(id, cases);
    }
  }
  if (r.lostLastReferenceCount > byRequirement.size) return null;
  const seen = new Set<string>();
  const leads: CachedReferenceLossReview["leads"] = [];
  for (const lead of r.leads) {
    if (!lead || !requirementId(lead.requirementNodeId, projectId) || seen.has(lead.requirementNodeId) ||
        !Number.isSafeInteger(lead.previousReferenceCount) || lead.previousReferenceCount < 1 ||
        byRequirement.get(lead.requirementNodeId)?.size !== lead.previousReferenceCount) return null;
    seen.add(lead.requirementNodeId);
    leads.push({ requirementNodeId: lead.requirementNodeId, previousReferenceCount: lead.previousReferenceCount });
  }
  return { version: 1, lostLastReferenceCount: r.lostLastReferenceCount, leads };
}
