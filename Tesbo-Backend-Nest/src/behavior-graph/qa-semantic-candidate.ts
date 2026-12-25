import { createHash } from "node:crypto";

/** Bounded internal semantic review preparation, not a source reader or edge writer.
 * The caller must supply one independently authorized, coherent native source view.
 * Matching labels and exact quotes do not prove the proposed interpretation. */
// Architecture is descriptive design context, not an implementation observation or normative obligation.
export type SemanticSourceKind = "policy" | "user_manual" | "requirement" | "implementation" | "test_case" | "architecture";
export type SemanticBasis = { projectId: string; scopeFingerprint: string; revision: string; methodRevision: string };
export type SemanticSource = { id: string; version: string; projectId: string; kind: SemanticSourceKind; originId: string; text: string };
export type SemanticSourceView = { basis: SemanticBasis; inventory: "complete" | "partial" | "unknown"; sources: readonly SemanticSource[] };
export type SemanticClaim = {
  sourceId: string; version: string; start: number; end: number; quote: string;
  /** Explicit proposed normalized meanings, not inferred authority or verified facts. */
  actor: string; action: string; target: string; condition: string;
  effect: "required" | "forbidden"; rationale: string; counterexample: string;
};
export type SemanticSourceReference = Omit<SemanticSource, "text"> & { textDigest: string };
export type SemanticReview =
  | { status: "unavailable"; reason: "invalid_basis" | "source_unavailable" | "stale_basis" | "invalid_claim" | "unresolved_conditions" | "shared_origin" | "receipt_unverified" }
  | { status: "no_comparable_pair"; reason: "different_proposed_subject" }
  | { status: "candidate_only"; kind: "possible_relationship" | "possible_internal_obligation_conflict" | "possible_guidance_conflict" | "possible_obligation_conflict" | "possible_behavior_discrepancy" | "possible_test_expectation_conflict" | "possible_interpretation_conflict";
      evidenceRelationship: "same_source" | "distinct_origins_unverified";
      basis: SemanticBasis; sources: readonly [SemanticSourceReference, SemanticSourceReference];
      claims: readonly [SemanticClaim, SemanticClaim]; coverageAssertion: "none"; executionAssertion: "none"; authorityAssertion: "none" };

const MAX_SOURCES = 50; // internal pilot bound; larger views must be explicitly partitioned by the caller
const MAX_SOURCE_CHARS = 100_000;
const MAX_VIEW_CHARS = 500_000;
const MAX_CLAIMS = 32;
const KINDS: readonly SemanticSourceKind[] = ["policy", "user_manual", "requirement", "implementation", "test_case", "architecture"];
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
  let chars = 0;
  for (const source of view.sources) {
    if (!source || source.projectId !== view.basis.projectId || !filled(source.id) || !filled(source.version) ||
        !filled(source.originId) || !KINDS.includes(source.kind) || typeof source.text !== "string" || source.text.length > MAX_SOURCE_CHARS || sources.has(source.id)) return null;
    chars += source.text.length;
    if (chars > MAX_VIEW_CHARS) return null;
    sources.set(source.id, source);
  }
  return sources;
}
// Retained JSON receipts and explicit interpretation hypotheses have closed field inventories.
// Fresh discovery may still project supported fields from a broader source view or basis.
const exactReceiptFields = (value: unknown, fields: readonly string[]): boolean =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length &&
  fields.every(field => Object.prototype.hasOwnProperty.call(value, field));
const CLAIM_FIELDS = ["sourceId", "version", "start", "end", "quote", "actor", "action", "target", "condition",
  "effect", "rationale", "counterexample"] as const;

function validClaim(claim: SemanticClaim): boolean {
  return exactReceiptFields(claim, CLAIM_FIELDS) && [claim.sourceId, claim.version, claim.actor, claim.action, claim.target, claim.condition].every(v => filled(v)) &&
    filled(claim.rationale, 2000) && filled(claim.counterexample, 2000) &&
    (claim.effect === "required" || claim.effect === "forbidden") && typeof claim.quote === "string" &&
    claim.quote.trim().length > 0 && claim.quote.length <= 4000 && Number.isSafeInteger(claim.start) &&
    Number.isSafeInteger(claim.end) && claim.start >= 0 && claim.end > claim.start;
}
// Same claim-inventory grain in discovery and reliance; rationale and
// counterexample are retained as receipt content, not another nomination.
function claimIdentityTuple(claim: SemanticClaim) {
  return [claim.sourceId, claim.version, claim.start, claim.end,
    claim.actor, claim.action, claim.target, claim.condition, claim.effect];
}
function exactQuote(source: SemanticSource, claim: SemanticClaim): boolean {
  // Offsets refer to exact UTF-16 code units of the authorized representation, not normalized display text.
  return claim.end <= source.text.length && source.text.slice(claim.start, claim.end) === claim.quote;
}
function sourceReference(source: SemanticSource): SemanticSourceReference {
  // Bind the entire exact representation, including qualifiers outside the selected quote.
  // UTF-16LE preserves the same code units used by span offsets.
  return { id: source.id, version: source.version, projectId: source.projectId, kind: source.kind,
    originId: source.originId, textDigest: createHash("sha256").update(source.text, "utf16le").digest("hex") };
}
function copyBasis(basis: SemanticBasis): SemanticBasis {
  return { projectId: basis.projectId, scopeFingerprint: basis.scopeFingerprint,
    revision: basis.revision, methodRevision: basis.methodRevision };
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
  // Same-source, disjoint opposing normative clauses may nominate an internal
  // inconsistency, but never independently corroborate one another.
  const normative = (source: SemanticSource) => source.kind === "policy" || source.kind === "requirement";
  const internalConflict = a.id === b.id && normative(a) && left.effect !== right.effect &&
    (left.end <= right.start || right.end <= left.start);
  if ((a.id === b.id || a.originId === b.originId) && !internalConflict) {
    return { status: "unavailable", reason: "shared_origin" };
  }
  if (left.actor !== right.actor || left.action !== right.action || left.target !== right.target) {
    return { status: "no_comparable_pair", reason: "different_proposed_subject" };
  }
  if (left.condition !== right.condition) return { status: "unavailable", reason: "unresolved_conditions" };
  const kind = internalConflict ? "possible_internal_obligation_conflict" :
    left.effect === right.effect ? "possible_relationship" :
    normative(a) && normative(b) ? "possible_obligation_conflict" :
    (a.kind === "user_manual" && normative(b)) || (b.kind === "user_manual" && normative(a)) ? "possible_guidance_conflict" :
    ((a.kind === "implementation" && normative(b)) || (b.kind === "implementation" && normative(a))) ? "possible_behavior_discrepancy" :
    ((a.kind === "test_case" && normative(b)) || (b.kind === "test_case" && normative(a))) ? "possible_test_expectation_conflict" :
    "possible_interpretation_conflict";
  return { status: "candidate_only", kind, evidenceRelationship: a.id === b.id ? "same_source" : "distinct_origins_unverified",
    basis: copyBasis(view.basis), sources: [sourceReference(a), sourceReference(b)],
    claims: [copyClaim(left), copyClaim(right)], coverageAssertion: "none", executionAssertion: "none", authorityAssertion: "none" };
}

const candidateKinds = ["possible_relationship", "possible_internal_obligation_conflict", "possible_guidance_conflict", "possible_obligation_conflict",
  "possible_behavior_discrepancy", "possible_test_expectation_conflict", "possible_interpretation_conflict"] as const;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function exactCandidateReceipt(prior: SemanticCandidate): boolean {
  return exactReceiptFields(prior, ["status", "kind", "evidenceRelationship", "basis", "sources", "claims",
    "coverageAssertion", "executionAssertion", "authorityAssertion"]) &&
    exactReceiptFields(prior.basis, ["projectId", "scopeFingerprint", "revision", "methodRevision"]) &&
    Array.from(prior.sources).every(ref => exactReceiptFields(ref,
      ["id", "version", "projectId", "kind", "originId", "textDigest"])) &&
    Array.from(prior.claims).every(claim => exactReceiptFields(claim, CLAIM_FIELDS));
}

/** Canonical identity of a candidate, not a signature or an authorization grant.
 * The expected digest for historical reliance must come from an independently
 * authenticated native receipt owner, NEVER from the submitted historical object. */
export function semanticCandidateDigest(prior: SemanticReview): string | null {
  if (!prior || prior.status !== "candidate_only" || !validBasis(prior.basis) ||
      !candidateKinds.includes(prior.kind) ||
      !["same_source", "distinct_origins_unverified"].includes(prior.evidenceRelationship) ||
      !Array.isArray(prior.claims) || prior.claims.length !== 2 || !validClaim(prior.claims[0]) || !validClaim(prior.claims[1]) ||
      !Array.isArray(prior.sources) || prior.sources.length !== 2 ||
      prior.coverageAssertion !== "none" || prior.executionAssertion !== "none" || prior.authorityAssertion !== "none" || !exactCandidateReceipt(prior)) return null;
  for (const ref of prior.sources) {
    if (!ref || !filled(ref.id) || !filled(ref.version) || !filled(ref.originId) ||
        ref.projectId !== prior.basis.projectId || !KINDS.includes(ref.kind) || !isDigest(ref.textDigest)) return null;
  }
  // Bind ordered claims, their exact interpretation/rationale/counterexample,
  // selected references and full-source hashes; reject unrecognized retained fields above.
  const refs = prior.sources.map(ref => [ref.id, ref.version, ref.projectId, ref.kind, ref.originId, ref.textDigest]);
  return createHash("sha256").update(JSON.stringify(["tesbo-semantic-candidate-v2", copyBasis(prior.basis),
    prior.kind, prior.evidenceRelationship, refs, prior.claims.map(copyClaim), "none", "none", "none"]), "utf16le").digest("hex");
}

/** Exact structural nomination identity within one capture. This is only an
 * in-memory duplicate guard, not a receipt digest, semantic equivalence,
 * source independence, rule admission or an authority assertion. Preserve
 * all original receipt revisions and their rationale/counterexample text. */
export function semanticCandidateNominationKey(prior: SemanticReview): string | null {
  if (semanticCandidateDigest(prior) === null || prior.status !== "candidate_only") return null;
  const sides = prior.sources.map((ref, i) => JSON.stringify([
    ref.id, ref.version, ref.projectId, ref.kind, ref.originId, ref.textDigest,
    claimIdentityTuple(prior.claims[i]), prior.claims[i].quote
  ]));
  return JSON.stringify([copyBasis(prior.basis), prior.kind, prior.evidenceRelationship, sides.sort()]);
}

/** Revalidate direct necessary premises only after binding the exact historical
 * interpretation to an independently supplied trusted receipt digest.
 * Without that separate receipt basis, a caller must make a fresh nomination.
 * No historical source identities or quotes are returned on an unavailable result. */
export function recheckSemanticPair(view: SemanticSourceView, prior: SemanticReview, trustedReceiptDigest: unknown): SemanticReview {
  const digest = semanticCandidateDigest(prior);
  if (digest === null || prior.status !== "candidate_only") return { status: "unavailable", reason: "invalid_claim" };
  if (!isDigest(trustedReceiptDigest) || trustedReceiptDigest !== digest) {
    return { status: "unavailable", reason: "receipt_unverified" };
  }
  const current = reviewSemanticPair(view, prior.basis, prior.claims[0], prior.claims[1]);
  if (current.status !== "candidate_only") return current;
  if (semanticCandidateDigest(current) !== digest) return { status: "unavailable", reason: "stale_basis" };
  return current;
}

export type SemanticCandidate = Extract<SemanticReview, { status: "candidate_only" }>;
/** Request-local comparison trace, not a stable claim/receipt identity or a grant.
 * Indices refer to the exact supplied hypothesis order and this result's candidates. */
export type SemanticPairDisposition = { leftClaimIndex: number; rightClaimIndex: number } & (
  { status: "candidate_only"; candidateIndex: number } |
  { status: "no_comparable_pair"; reason: "different_proposed_subject" } |
  { status: "unavailable"; reason: "shared_origin" | "unresolved_conditions" }
);

export type SemanticBatchReview =
  | { status: "unavailable"; reason: "invalid_basis" | "stale_basis" | "invalid_claim_inventory" | "source_unavailable" | "invalid_claim" }
  | { status: "evaluated"; basis: SemanticBasis; claimCount: number; pairsEvaluated: number;
      candidates: SemanticCandidate[]; pairDispositions: SemanticPairDisposition[]; nonComparablePairs: number;
      unresolvedPairs: { sharedOrigin: number; conditions: number };
      coverageAssertion: "none"; executionAssertion: "none"; authorityAssertion: "none" };

/** Enumerate every unordered pair in a bounded, explicitly supplied claim inventory.
 * This is deterministic candidate discovery, not extraction, exhaustive corpus search,
 * accepted semantic inference or a proof that a project has no conflicts. */
export function reviewSemanticClaims(view: SemanticSourceView, expected: SemanticBasis,
  claims: readonly SemanticClaim[]): SemanticBatchReview {
  const sources = index(view);
  if (!sources || !validBasis(expected)) return { status: "unavailable", reason: "invalid_basis" };
  if (!sameBasis(view.basis, expected)) return { status: "unavailable", reason: "stale_basis" };
  if (!Array.isArray(claims) || claims.length > MAX_CLAIMS) return { status: "unavailable", reason: "invalid_claim_inventory" };
  const seen = new Set<string>();
  for (const claim of claims) {
    if (!validClaim(claim)) return { status: "unavailable", reason: "invalid_claim" };
    const source = sources.get(claim.sourceId);
    if (!source) return { status: "unavailable", reason: "source_unavailable" };
    if (source.version !== claim.version) return { status: "unavailable", reason: "stale_basis" };
    if (!exactQuote(source, claim)) return { status: "unavailable", reason: "invalid_claim" };
    const key = JSON.stringify(claimIdentityTuple(claim));
    if (seen.has(key)) return { status: "unavailable", reason: "invalid_claim_inventory" };
    seen.add(key);
  }
  const candidates: SemanticCandidate[] = [];
  const pairDispositions: SemanticPairDisposition[] = [];
  const unresolvedPairs = { sharedOrigin: 0, conditions: 0 };
  let pairsEvaluated = 0, nonComparablePairs = 0;
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const result = reviewSemanticPair(view, expected, claims[i], claims[j]);
      pairsEvaluated++;
      const indices = { leftClaimIndex: i, rightClaimIndex: j };
      if (result.status === "candidate_only") {
        pairDispositions.push({ ...indices, status: result.status, candidateIndex: candidates.length });
        candidates.push(result);
      } else if (result.status === "no_comparable_pair") {
        nonComparablePairs++;
        pairDispositions.push({ ...indices, status: result.status, reason: result.reason });
      } else if (result.reason === "shared_origin" || result.reason === "unresolved_conditions") {
        if (result.reason === "shared_origin") unresolvedPairs.sharedOrigin++;
        else unresolvedPairs.conditions++;
        pairDispositions.push({ ...indices, status: result.status, reason: result.reason });
      } else if (result.reason === "receipt_unverified") return { status: "unavailable", reason: "invalid_claim" };
      else return { status: "unavailable", reason: result.reason };
    }
  }
  return { status: "evaluated", basis: copyBasis(view.basis), claimCount: claims.length, pairsEvaluated,
    candidates, pairDispositions, nonComparablePairs, unresolvedPairs, coverageAssertion: "none", executionAssertion: "none", authorityAssertion: "none" };
}


/** A diagnostic for an already authenticated candidate, not selective approval.
 * Exact necessary source identity and the broader selected evidence frontier are
 * separate. An unchanged pair in a changed frontier still requires review for
 * potential counterevidence. No source identifiers or text are emitted here. */
export type SemanticPairBasisDiagnostic =
  | { state: "candidate_basis_current"; reason: "exact_capture_current" }
  | { state: "requalification_required"; reason: "necessary_source_changed" | "broader_capture_changed" }
  | { state: "unavailable"; reason: "receipt_unverified" | "source_view_unavailable" | "scope_or_method_changed" |
      "necessary_source_unavailable" | "inconsistent_candidate" };

export function diagnoseSemanticPairReliance(view: SemanticSourceView, prior: SemanticReview,
  trustedReceiptDigest: unknown): SemanticPairBasisDiagnostic {
  const digest = semanticCandidateDigest(prior);
  if (digest === null || !isDigest(trustedReceiptDigest) || digest !== trustedReceiptDigest ||
      prior.status !== "candidate_only") return { state: "unavailable", reason: "receipt_unverified" };
  const sources = index(view);
  if (!sources) return { state: "unavailable", reason: "source_view_unavailable" };
  if (view.basis.projectId !== prior.basis.projectId ||
      view.basis.scopeFingerprint !== prior.basis.scopeFingerprint ||
      view.basis.methodRevision !== prior.basis.methodRevision) {
    return { state: "unavailable", reason: "scope_or_method_changed" };
  }
  let changed = false, missing = false;
  for (let i = 0; i < 2; i++) {
    const expected = prior.sources[i], claim = prior.claims[i];
    if (expected.id !== claim.sourceId || expected.version !== claim.version)
      return { state: "unavailable", reason: "inconsistent_candidate" };
    const source = sources.get(expected.id);
    if (!source) { missing = true; continue; }
    const actual = sourceReference(source);
    if (actual.version !== expected.version || actual.kind !== expected.kind ||
        actual.originId !== expected.originId || actual.projectId !== expected.projectId ||
        actual.textDigest !== expected.textDigest) changed = true;
  }
  // Missing evidence is not a claim that an inaccessible source changed.
  if (missing) return { state: "unavailable", reason: "necessary_source_unavailable" };
  if (changed) return { state: "requalification_required", reason: "necessary_source_changed" };
  const comparison = reviewSemanticPair(view, view.basis, prior.claims[0], prior.claims[1]);
  if (comparison.status !== "candidate_only" || comparison.kind !== prior.kind ||
      comparison.evidenceRelationship !== prior.evidenceRelationship)
    return { state: "unavailable", reason: "inconsistent_candidate" };
  if (view.basis.revision !== prior.basis.revision)
    return { state: "requalification_required", reason: "broader_capture_changed" };
  return recheckSemanticPair(view, prior, trustedReceiptDigest).status === "candidate_only" ?
    { state: "candidate_basis_current", reason: "exact_capture_current" } :
    { state: "unavailable", reason: "inconsistent_candidate" };
}
