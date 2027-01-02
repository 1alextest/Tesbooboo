/**
 * Internal, bounded reconciliation of project-local runtime evidence references.
 * A caller MUST authorize the complete input, verify producer/binding and evidence
 * references, and resolve the proposed subject identity independently. This is not
 * a persistence API, source attestation, requirement oracle, or runtime locator store.
 * Partial exploration must never enter the complete source-snapshot diff as inventory.
 */
export interface RuntimeObservationScope {
  projectId: string;
  bindingId: string;
  bindingRevision: string;
  environmentId: string;
  adapterProfileId: string;
  buildRevision: string | null;
  actorContextId: string | null;
  stateContextId: string | null;
}

export interface RuntimeObservation {
  scope: RuntimeObservationScope;
  subjectId: string;
  producerId: string;
  eventId: string;
  evidenceId: string;
  evidenceSha256: string;
  observedAt: string;
  fact: {
    kind: "observed";
    identityFingerprint: string;
    interactionFingerprint: string;
    effectFingerprint: string | null;
  } | { kind: "not_observed" | "blocked" | "unknown" };
}

export type RuntimeReconciliationDisposition = "replay" | "new_context_candidate" |
  "different_build_needs_verification" | "consistent_observation" |
  "interaction_change_candidate" | "identity_or_effect_conflict" | "conflicting_history" |
  "limited_observation" | "context_unknown" | "history_incomplete";

export interface RuntimeReconciliation {
  disposition: RuntimeReconciliationDisposition;
  relatedEvidenceIds: string[];
  /** Exact related historical events; not a list of independently sufficient premises. */
  relatedObservationRefs: Array<Pick<RuntimeObservation, "producerId" | "eventId" | "evidenceId">>;
  authority: "observation_only";
  coverageAssertion: "none";
  removalAssertion: "none";
  repairAuthorization: "none";
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_HISTORY = 250;
function invalid(): never { throw new Error("Invalid scoped runtime observation input"); }
function record(raw: unknown, keys: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(row, key))) invalid();
  return row;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) invalid();
  return value;
}
function optionalId(value: unknown): string | null { return value === null ? null : id(value); }
function hash(value: unknown): string {
  if (typeof value !== "string" || !SHA.test(value)) invalid();
  return value;
}
function time(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalid();
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) invalid();
  return value;
}
/** Validate reported observation shape; this grants no provenance or authority. */
export function parseRuntimeObservation(raw: unknown): RuntimeObservation {
  const row = record(raw, ["scope", "subjectId", "producerId", "eventId", "evidenceId", "evidenceSha256", "observedAt", "fact"]);
  const s = record(row.scope, ["projectId", "bindingId", "bindingRevision", "environmentId", "adapterProfileId", "buildRevision", "actorContextId", "stateContextId"]);
  const scope: RuntimeObservationScope = {
    projectId: id(s.projectId), bindingId: id(s.bindingId), bindingRevision: id(s.bindingRevision),
    environmentId: id(s.environmentId), adapterProfileId: id(s.adapterProfileId),
    buildRevision: optionalId(s.buildRevision), actorContextId: optionalId(s.actorContextId),
    stateContextId: optionalId(s.stateContextId)
  };
  const rawFact = row.fact as Record<string, unknown> | null;
  let fact: RuntimeObservation["fact"];
  if (rawFact?.kind === "observed") {
    const f = record(rawFact, ["kind", "identityFingerprint", "interactionFingerprint", "effectFingerprint"]);
    fact = { kind: "observed", identityFingerprint: hash(f.identityFingerprint), interactionFingerprint: hash(f.interactionFingerprint), effectFingerprint: f.effectFingerprint === null ? null : hash(f.effectFingerprint) };
  } else {
    const f = record(rawFact, ["kind"]);
    if (f.kind !== "not_observed" && f.kind !== "blocked" && f.kind !== "unknown") invalid();
    fact = { kind: f.kind };
  }
  return {
    scope,
    subjectId: id(row.subjectId),
    producerId: id(row.producerId),
    eventId: id(row.eventId),
    evidenceId: id(row.evidenceId),
    evidenceSha256: hash(row.evidenceSha256),
    observedAt: time(row.observedAt),
    fact
  };
}
function parseHistory(raw: unknown): RuntimeObservation[] {
  if (!Array.isArray(raw) || raw.length > MAX_HISTORY) invalid();
  const rows: RuntimeObservation[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(raw, i)) invalid();
    rows.push(parseRuntimeObservation(raw[i]));
  }
  return rows;
}
function scopeKey(s: RuntimeObservationScope): string {
  return JSON.stringify([s.projectId, s.bindingId, s.bindingRevision, s.environmentId, s.adapterProfileId, s.actorContextId, s.stateContextId]);
}
function known(s: RuntimeObservationScope): boolean {
  return s.buildRevision !== null && s.actorContextId !== null && s.stateContextId !== null;
}
function mayOverlapContext(historical: RuntimeObservation, incoming: RuntimeObservation): boolean {
  if (historical.subjectId !== incoming.subjectId) return false;
  if (scopeKey(historical.scope) === scopeKey(incoming.scope)) return true;
  // Only a known incoming context can expand its retained-history query.
  // A missing historical actor/state may overlap, but does not establish equality.
  const h = historical.scope, n = incoming.scope;
  return known(n) && h.projectId === n.projectId &&
    h.bindingId === n.bindingId && h.bindingRevision === n.bindingRevision &&
    h.environmentId === n.environmentId && h.adapterProfileId === n.adapterProfileId &&
    (h.actorContextId === null || h.actorContextId === n.actorContextId) &&
    (h.stateContextId === null || h.stateContextId === n.stateContextId);
}
function eventKey(o: RuntimeObservation): string { return JSON.stringify([o.producerId, o.eventId]); }
function result(disposition: RuntimeReconciliationDisposition, related: RuntimeObservation[] = []): RuntimeReconciliation {
  const relatedObservationRefs = [...related].sort((a, b) => eventKey(a) < eventKey(b) ? -1 : eventKey(a) > eventKey(b) ? 1 : 0)
    .map(({ producerId, eventId, evidenceId }) => ({ producerId, eventId, evidenceId }));
  return { disposition, relatedEvidenceIds: [...new Set(related.map(o => o.evidenceId))].sort(), relatedObservationRefs,
    authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" };
}

/** No new identity, relationship, verified status, repair, or coverage is admitted here.
 * Fingerprints are comparison hints from the caller, not semantic equivalence proof.
 * History can be partial; absence of an observation is never absence of functionality.
 */
export function reconcileRuntimeObservation(projectId: string, incoming: unknown, history: readonly unknown[]): RuntimeReconciliation {
  id(projectId);
  const prior = parseHistory(history);
  const next = parseRuntimeObservation(incoming);
  if (next.scope.projectId !== projectId) invalid();
  if (prior.some(o => o.scope.projectId !== projectId)) invalid();
  const events = new Map<string, RuntimeObservation>();
  const evidenceDigests = new Map<string, string>();
  for (const o of [...prior, next]) {
    const existing = evidenceDigests.get(o.evidenceId);
    if (existing !== undefined && existing !== o.evidenceSha256) invalid();
    evidenceDigests.set(o.evidenceId, o.evidenceSha256);
  }
  for (const o of prior) {
    if (events.has(eventKey(o))) invalid();
    events.set(eventKey(o), o);
  }
  const replay = events.get(eventKey(next));
  if (replay) {
    if (JSON.stringify(replay) !== JSON.stringify(next)) invalid();
    return result("replay", [replay]);
  }
  if (!known(next.scope)) return result("context_unknown");
  const sameContext = prior.filter(o => known(o.scope) && o.subjectId === next.subjectId && scopeKey(o.scope) === scopeKey(next.scope));
  const sameBuild = sameContext.filter(o => o.scope.buildRevision === next.scope.buildRevision);
  // A retained row with unknown context can still overlap this exact build.
  // Do not let a convenient exact match erase that uncertainty; only a known
  // differing axis/build excludes it from this comparison.
  const unresolvedSameBuild = prior.filter(o => !known(o.scope) && mayOverlapContext(o, next) &&
    (o.scope.buildRevision === null || o.scope.buildRevision === next.scope.buildRevision));
  const observations = sameBuild.filter((o): o is RuntimeObservation & { fact: Extract<RuntimeObservation["fact"], { kind: "observed" }> } => o.fact.kind === "observed");
  const hasNegative = sameBuild.some(o => o.fact.kind === "not_observed");
  // An inconclusive incoming observation must not erase a directly evidenced
  // contradiction already present in the same retained build/context.
  if ((hasNegative && (observations.length > 0 || next.fact.kind === "observed")) ||
      (next.fact.kind === "not_observed" && observations.length > 0)) {
    return result("conflicting_history", sameBuild);
  }
  if (new Set(observations.map(o => o.fact.identityFingerprint)).size > 1 ||
      new Set(observations.map(o => o.fact.interactionFingerprint)).size > 1 ||
      new Set(observations.map(o => o.fact.effectFingerprint).filter(f => f !== null)).size > 1) {
    return result("conflicting_history", observations);
  }
  if (next.fact.kind !== "observed") return result("limited_observation", [...sameBuild, ...unresolvedSameBuild]);
  if (sameBuild.length === 0) {
    // Previous builds still require reverification. Retain potentially current-build
    // uncertainty alongside them, without comparing unresolved effects as equal.
    if (sameContext.length) return result("different_build_needs_verification", [...sameContext, ...unresolvedSameBuild]);
    // A historical record with missing build/actor/state context may overlap
    // this subject. Unknown is not a distinct actor, state or build. Preserve
    // its exact reference as limited evidence, but never compare its effects
    // as if the missing fields matched. A known differing axis rules out overlap.
    const unresolvedContext = prior.filter(o => !known(o.scope) && mayOverlapContext(o, next));
    return unresolvedContext.length ? result("limited_observation", unresolvedContext) : result("new_context_candidate");
  }
  if (observations.length === 0) return result("limited_observation", [...sameBuild, ...unresolvedSameBuild]);
  const previous = observations[0].fact;
  if (previous.identityFingerprint !== next.fact.identityFingerprint ||
      observations.some(o => o.fact.effectFingerprint !== null && next.fact.kind === "observed" &&
        next.fact.effectFingerprint !== null && o.fact.effectFingerprint !== next.fact.effectFingerprint)) {
    return result("identity_or_effect_conflict", observations);
  }
  // Known context does not make an unsuccessful observation conclusive. Retain
  // blocked/unknown same-build attempts alongside matching observations; they
  // neither establish an opposite effect nor justify unqualified consistency.
  const inconclusiveSameBuild = sameBuild.some(o => o.fact.kind === "blocked" || o.fact.kind === "unknown");
  if (inconclusiveSameBuild || unresolvedSameBuild.length || observations.some(o => o.fact.effectFingerprint === null) || next.fact.effectFingerprint === null) {
    return result("limited_observation", [...sameBuild, ...unresolvedSameBuild]);
  }
  return result(previous.interactionFingerprint === next.fact.interactionFingerprint ? "consistent_observation" : "interaction_change_candidate", observations);
}


/**
 * Persistence-facing comparison basis. Exact event and evidence lookups are
 * independent of the bounded contextual query and must be resolved in the
 * same authorized, serialized storage operation. Null means an authoritative
 * not-found result, NEVER an unavailable read. Completeness refers only to
 * retained rows for the potentially overlapping subject/context query, not to application inventory.
 * For a known incoming context, that query must include historical rows with
 * missing actor/state as well as exact context rows, across retained builds.
 * This helper does not authenticate the basis or grant permission to persist.
 */
export interface RuntimeObservationHistoryBasis {
  exactEvent: RuntimeObservation | null;
  exactEvidenceDigest: string | null;
  contextRows: readonly RuntimeObservation[];
  contextCompleteness: "complete_retained_context" | "partial_retained_context";
}

export interface RuntimeHistoryReconciliation extends RuntimeReconciliation {
  historyBasis: RuntimeObservationHistoryBasis["contextCompleteness"];
}

export function reconcileRuntimeObservationWithHistory(
  projectId: string, incoming: unknown, rawBasis: unknown
): RuntimeHistoryReconciliation {
  const next = parseRuntimeObservation(incoming);
  const basis = record(rawBasis, ["exactEvent", "exactEvidenceDigest", "contextRows", "contextCompleteness"]);
  const completeness = basis.contextCompleteness;
  if (completeness !== "complete_retained_context" && completeness !== "partial_retained_context") invalid();
  const contextual = parseHistory(basis.contextRows);
  const comparison = reconcileRuntimeObservation(projectId, next, contextual);
  if (contextual.some(o => !mayOverlapContext(o, next))) invalid();

  const exactDigest = basis.exactEvidenceDigest === null ? null : hash(basis.exactEvidenceDigest);
  if (exactDigest !== null && exactDigest !== next.evidenceSha256) invalid();
  if (contextual.some(o => o.evidenceId === next.evidenceId) && exactDigest === null) invalid();

  const contextualEvent = contextual.find(o => eventKey(o) === eventKey(next));
  const exactEvent = basis.exactEvent === null ? null : parseRuntimeObservation(basis.exactEvent);
  if (exactEvent !== null) {
    if (eventKey(exactEvent) !== eventKey(next) || exactDigest === null) invalid();
    const replay = reconcileRuntimeObservation(projectId, next, [exactEvent]);
    if (replay.disposition !== "replay") invalid();
    if (contextualEvent && JSON.stringify(contextualEvent) !== JSON.stringify(exactEvent)) invalid();
    if (!contextualEvent && completeness === "complete_retained_context") invalid();
    return { ...replay, historyBasis: completeness };
  }
  if (contextualEvent) invalid();

  // A missing older row must not turn a sampled match into a consistency or
  // new-context finding. Directly observed conflicts remain visible.
  if (completeness === "partial_retained_context" &&
      comparison.disposition !== "identity_or_effect_conflict" &&
      comparison.disposition !== "conflicting_history" &&
      comparison.disposition !== "context_unknown") {
    return { ...comparison, disposition: "history_incomplete", historyBasis: completeness };
  }
  return { ...comparison, historyBasis: completeness };
}
