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

/** Compare already-authorized, comparable cache snapshots, not live upstream state or coverage. */
export function deriveCachedReferenceLossReview(before: GraphSnapshot, after: GraphSnapshot): CachedReferenceLossReview {
  if (before.projectId !== after.projectId) throw new Error("Reference review requires the same project");
  const retained = new Set(after.nodes.filter(n => n.type === "cached_requirement").map(n => n.id));
  const current = new Set(after.edges.filter(e => e.type === REFERENCE).map(e => e.to));
  const previous = new Map<string, Set<string>>();
  for (const edge of before.edges) {
    if (edge.type !== REFERENCE || !retained.has(edge.to) || current.has(edge.to) ||
        !requirementId(edge.to, before.projectId)) continue;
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
  for (const candidate of candidates) {
    if (!candidate.reasons.includes("reference_changed")) continue;
    for (const id of candidate.requirementNodeIds) {
      if (!requirementId(id, projectId) || removedNodeIds.includes(id)) continue;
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
