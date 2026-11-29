/** Bounded internal semantic review preparation, not a source reader or edge writer.
 * The caller must supply one independently authorized, coherent native source view.
 * Matching labels and exact quotes do not prove the proposed interpretation. */
export type SemanticSourceKind = "policy" | "user_manual" | "requirement" | "implementation" | "test_case";
export type SemanticBasis = { projectId: string; scopeFingerprint: string; revision: string; methodRevision: string };
export type SemanticSource = { id: string; version: string; projectId: string; kind: SemanticSourceKind; originId: string; text: string };
export type SemanticSourceView = { basis: SemanticBasis; inventory: "complete" | "partial" | "unknown"; sources: readonly SemanticSource[] };
export type SemanticClaim = {
  sourceId: string; version: string; start: number; end: number; quote: string;
  /** Explicit proposed normalized meanings, not inferred authority or verified facts. */
  actor: string; action: string; target: string; condition: string;
  effect: "required" | "forbidden"; rationale: string; counterexample: string;
};
export type SemanticReview =
  | { status: "unavailable"; reason: "invalid_basis" | "source_unavailable" | "stale_basis" | "invalid_claim" | "unresolved_conditions" | "shared_origin" }
  | { status: "no_comparable_pair"; reason: "different_proposed_subject" }
  | { status: "candidate_only"; kind: "possible_relationship" | "possible_guidance_conflict" | "possible_obligation_conflict" | "possible_behavior_discrepancy";
      basis: SemanticBasis; sources: readonly [Omit<SemanticSource, "text">, Omit<SemanticSource, "text">];
      claims: readonly [SemanticClaim, SemanticClaim]; coverageAssertion: "none"; executionAssertion: "none"; authorityAssertion: "none" };

const MAX_SOURCES = 50; // internal pilot bound; larger views must be explicitly partitioned by the caller
const KINDS: readonly SemanticSourceKind[] = ["policy", "user_manual", "requirement", "implementation", "test_case"];
const filled = (value: unknown, max = 512): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= max && value.trim() === value;
function validBasis(basis: SemanticBasis): boolean {
  return !!basis && [basis.projectId, basis.scopeFingerprint, basis.revision, basis.methodRevision].every(v => filled(v));
}
function sameBasis(a: SemanticBasis, b: SemanticBasis): boolean {
  return validBasis(a) && validBasis(b) && a.projectId === b.projectId && a.scopeFingerprint === b.scopeFingerprint &&
    a.revision === b.revision && a.methodRevision === b.methodRevision;
}
function index(view: SemanticSourceView): Map<string, SemanticSource> | null {
  if (!view || !validBasis(view.basis) || view.inventory !== "complete" || !Array.isArray(view.sources) || view.sources.length > MAX_SOURCES) return null;
  const sources = new Map<string, SemanticSource>();
  for (const source of view.sources) {
    if (!source || source.projectId !== view.basis.projectId || !filled(source.id) || !filled(source.version) ||
        !filled(source.originId) || !KINDS.includes(source.kind) || typeof source.text !== "string" || sources.has(source.id)) return null;
    sources.set(source.id, source);
  }
  return sources;
}
function validClaim(claim: SemanticClaim): boolean {
  return !!claim && [claim.sourceId, claim.version, claim.actor, claim.action, claim.target, claim.condition].every(v => filled(v)) &&
    filled(claim.rationale, 2000) && filled(claim.counterexample, 2000) &&
    (claim.effect === "required" || claim.effect === "forbidden") && typeof claim.quote === "string" &&
    claim.quote.trim().length > 0 && claim.quote.length <= 4000 && Number.isSafeInteger(claim.start) &&
    Number.isSafeInteger(claim.end) && claim.start >= 0 && claim.end > claim.start;
}
function exactQuote(source: SemanticSource, claim: SemanticClaim): boolean {
  // Offsets refer to exact UTF-16 code units of the authorized representation, not normalized display text.
  return claim.end <= source.text.length && source.text.slice(claim.start, claim.end) === claim.quote;
}
function sourceReference(source: SemanticSource): Omit<SemanticSource, "text"> {
  return { id: source.id, version: source.version, projectId: source.projectId, kind: source.kind, originId: source.originId };
}
function copyClaim(claim: SemanticClaim): SemanticClaim {
  return { sourceId: claim.sourceId, version: claim.version, start: claim.start, end: claim.end, quote: claim.quote,
    actor: claim.actor, action: claim.action, target: claim.target, condition: claim.condition,
    effect: claim.effect, rationale: claim.rationale, counterexample: claim.counterexample };
}

/** Compare a pair of explicit interpretation hypotheses; no prior edge is required.
 * Exact actor/action/target/condition matching is a conservative first slice, not NLP.
 * A different condition remains unresolved; do not infer overlap, exclusion or precedence. */
export function reviewSemanticPair(view: SemanticSourceView, expected: SemanticBasis, left: SemanticClaim, right: SemanticClaim): SemanticReview {
  const sources = index(view);
  if (!sources || !validBasis(expected)) return { status: "unavailable", reason: "invalid_basis" };
  if (!sameBasis(view.basis, expected)) return { status: "unavailable", reason: "stale_basis" };
  if (!validClaim(left) || !validClaim(right)) return { status: "unavailable", reason: "invalid_claim" };
  const a = sources.get(left.sourceId), b = sources.get(right.sourceId);
  if (!a || !b) return { status: "unavailable", reason: "source_unavailable" };
  if (a.version !== left.version || b.version !== right.version) return { status: "unavailable", reason: "stale_basis" };
  if (!exactQuote(a, left) || !exactQuote(b, right)) return { status: "unavailable", reason: "invalid_claim" };
  // Restatements from one origin cannot count as independent corroboration.
  if (a.id === b.id || a.originId === b.originId) return { status: "unavailable", reason: "shared_origin" };
  if (left.actor !== right.actor || left.action !== right.action || left.target !== right.target) {
    return { status: "no_comparable_pair", reason: "different_proposed_subject" };
  }
  if (left.condition !== right.condition) return { status: "unavailable", reason: "unresolved_conditions" };
  const normative = (source: SemanticSource) => source.kind === "policy" || source.kind === "requirement";
  const kind = left.effect === right.effect ? "possible_relationship" :
    normative(a) && normative(b) ? "possible_obligation_conflict" :
    (a.kind === "user_manual" && normative(b)) || (b.kind === "user_manual" && normative(a)) ? "possible_guidance_conflict" :
    "possible_behavior_discrepancy";
  return { status: "candidate_only", kind, basis: { ...view.basis }, sources: [sourceReference(a), sourceReference(b)],
    claims: [copyClaim(left), copyClaim(right)], coverageAssertion: "none", executionAssertion: "none", authorityAssertion: "none" };
}

/** Revalidate direct necessary premises before reusing a historical candidate.
 * Does not disclose old source identities or quotes on an unavailable result. This is not a
 * persisted reverse dependency index, live authorization check or general transitive calculus. */
export function recheckSemanticPair(view: SemanticSourceView, prior: SemanticReview): SemanticReview {
  if (prior.status !== "candidate_only") return { status: "unavailable", reason: "invalid_claim" };
  const current = reviewSemanticPair(view, prior.basis, prior.claims[0], prior.claims[1]);
  if (current.status !== "candidate_only") return current;
  if (current.kind !== prior.kind || current.sources.some((source, i) => {
    const old = prior.sources[i];
    return !old || source.id !== old.id || source.version !== old.version || source.projectId !== old.projectId ||
      source.kind !== old.kind || source.originId !== old.originId;
  })) return { status: "unavailable", reason: "stale_basis" };
  return current;
}
