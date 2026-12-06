import { reconcileRuntimeObservation, reconcileRuntimeObservationWithHistory, type RuntimeObservation, type RuntimeObservationHistoryBasis } from "./runtime-observation-reconciliation";

const digest = (c: string) => c.repeat(64);
const first: RuntimeObservation = {
  scope: { projectId: "project-a", bindingId: "target-a", bindingRevision: "r1", environmentId: "qa", adapterProfileId: "web", buildRevision: "build1", actorContextId: "editor", stateContextId: "draft" },
  subjectId: "submit-record", producerId: "runner-a", eventId: "e1", evidenceId: "proof1", evidenceSha256: digest("a"), observedAt: "2026-11-30T14:00:00.000Z",
  fact: { kind: "observed", identityFingerprint: digest("b"), interactionFingerprint: digest("c"), effectFingerprint: digest("d") }
};
const second = (patch: Partial<RuntimeObservation> = {}): RuntimeObservation => ({ ...first, eventId: "e2", evidenceId: "proof2", observedAt: "2026-11-30T14:01:00.000Z", ...patch });
const observed = (patch: Partial<Extract<RuntimeObservation["fact"], { kind: "observed" }>> = {}): RuntimeObservation["fact"] => ({ kind: "observed", identityFingerprint: digest("b"), interactionFingerprint: digest("c"), effectFingerprint: digest("d"), ...patch });
const check = (incoming: unknown, history: readonly unknown[] = [first]) => reconcileRuntimeObservation("project-a", incoming, history);

describe("runtime observation reconciliation", () => {
  it("allows discovery without a prior case and never claims authority or coverage", () => {
    expect(check(first, [])).toEqual({ disposition: "new_context_candidate", relatedEvidenceIds: [], relatedObservationRefs: [], authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" });
  });
  it("deduplicates exact event replay, independent of object key order", () => {
    const reordered = Object.assign({ fact: first.fact, observedAt: first.observedAt }, first);
    expect(check(reordered).disposition).toBe("replay");
    expect(check(reordered).relatedEvidenceIds).toEqual(["proof1"]);
  });
  it("refuses conflicting reuse of an event identity or duplicate history events", () => {
    expect(() => check({ ...first, evidenceId: "other" })).toThrow();
    expect(() => check(second(), [first, first])).toThrow();
  });
  it("does not merge distinct producers using the same event ID", () => {
    expect(check({ ...first, producerId: "runner-b" }).disposition).toBe("consistent_observation");
  });
  it("recognizes consistent repeated evidence without granting verification", () => {
    expect(check(second()).disposition).toBe("consistent_observation");
    expect(check(second()).repairAuthorization).toBe("none");
  });
  it("classifies a changed interaction as a candidate only", () => {
    const candidate = check(second({ fact: observed({ interactionFingerprint: digest("e") }) }));
    expect(candidate.disposition).toBe("interaction_change_candidate");
    expect(candidate.repairAuthorization).toBe("none");
  });
  it("does not heal an identically located but semantically different target or effect", () => {
    expect(check(second({ fact: observed({ identityFingerprint: digest("e") }) })).disposition).toBe("identity_or_effect_conflict");
    expect(check(second({ fact: observed({ effectFingerprint: digest("e") }) })).disposition).toBe("identity_or_effect_conflict");
  });
  it("does not infer equivalence when either effect fingerprint is missing", () => {
    expect(check(second({ fact: observed({ effectFingerprint: null }) })).disposition).toBe("limited_observation");
    expect(check(second(), [{ ...first, fact: observed({ effectFingerprint: null }) }]).disposition).toBe("limited_observation");
  });
  it("keeps distinct context axes and subjects separate, including a different adapter", () => {
    for (const patch of [{ actorContextId: "viewer" }, { stateContextId: "submitted" }, { environmentId: "staging" }, { adapterProfileId: "api" }, { bindingRevision: "r2" }, { bindingId: "target-b" }]) {
      expect(check(second({ scope: { ...first.scope, ...patch } })).disposition).toBe("new_context_candidate");
    }
    expect(check(second({ subjectId: "cancel-record" })).disposition).toBe("new_context_candidate");
  });
  it("requires reverification across builds without inventing an application change", () => {
    expect(check(second({ scope: { ...first.scope, buildRevision: "build2" } })).disposition).toBe("different_build_needs_verification");
  });
  it("does not label a previously observed exact context new when its build is unknown", () => {
    const unknownBuild = { ...first, scope: { ...first.scope, buildRevision: null } };
    const result = check(second(), [unknownBuild]);
    expect(result.disposition).toBe("limited_observation");
    expect(result.relatedEvidenceIds).toEqual(["proof1"]);
    expect(result.coverageAssertion).toBe("none");
    expect(check(second(), [{ ...unknownBuild, subjectId: "other" }]).disposition).toBe("new_context_candidate");
    const previousBuild = { ...second(), eventId: "old-build", scope: { ...first.scope, buildRevision: "build0" } };
    expect(check(second(), [unknownBuild, previousBuild]).disposition).toBe("different_build_needs_verification");
    const knownConflict = { ...first, eventId: "known-conflict", evidenceId: "proof3", fact: observed({ effectFingerprint: digest("e") }) };
    expect(check(second(), [unknownBuild, knownConflict]).disposition).toBe("identity_or_effect_conflict");
  });
  it("retains overlapping unknown actor/state history without inventing a new context or conflict", () => {
    for (const patch of [{ actorContextId: null }, { stateContextId: null },
      { actorContextId: null, stateContextId: null, buildRevision: null }]) {
      const unresolved = { ...first, scope: { ...first.scope, ...patch },
        fact: observed({ effectFingerprint: digest("e") }) };
      const result = check(second(), [unresolved]);
      expect(result).toMatchObject({ disposition: "limited_observation", relatedEvidenceIds: ["proof1"],
        relatedObservationRefs: [{ producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId }],
        coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" });
      expect(check(second(), [{ ...unresolved, scope: { ...unresolved.scope, environmentId: "staging" } }]).disposition)
        .toBe("new_context_candidate");
    }
    const knownDifferent = { ...first, scope: { ...first.scope, actorContextId: null, stateContextId: "submitted" } };
    expect(check(second(), [knownDifferent]).disposition).toBe("new_context_candidate");
    const missingState = { ...first, scope: { ...first.scope, actorContextId: "viewer", stateContextId: null } };
    expect(check(second(), [missingState]).disposition).toBe("new_context_candidate");
    const unresolved = { ...first, scope: { ...first.scope, actorContextId: null } };
    const knownConflict = { ...first, eventId: "known-conflict", evidenceId: "proof3", fact: observed({ effectFingerprint: digest("e") }) };
    expect(check(second(), [unresolved, knownConflict]).disposition).toBe("identity_or_effect_conflict");
    expect(check(second(), [unresolved, knownConflict]).relatedEvidenceIds).toEqual(["proof3"]);
  });
  it("does not discard unresolved potentially same-build counterevidence when an exact match also exists", () => {
    for (const patch of [{ actorContextId: null }, { stateContextId: null }, { buildRevision: null }]) {
      const unresolved = second({ scope: { ...first.scope, ...patch }, fact: { kind: "not_observed" } });
      const incoming = second({ eventId: "e3", evidenceId: "proof3" });
      for (const history of [[first, unresolved], [unresolved, first]]) {
        const actual = check(incoming, history);
        expect(actual).toMatchObject({ disposition: "limited_observation", relatedEvidenceIds: ["proof1", "proof2"],
          relatedObservationRefs: [
            { producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId },
            { producerId: unresolved.producerId, eventId: unresolved.eventId, evidenceId: unresolved.evidenceId }
          ], coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" });
        expect(check({ ...incoming, fact: observed({ interactionFingerprint: digest("e") }) }, history).disposition)
          .toBe("limited_observation");
        expect(check({ ...incoming, fact: { kind: "blocked" } }, history).relatedEvidenceIds)
          .toEqual(["proof1", "proof2"]);
        expect(check({ ...incoming, fact: observed({ effectFingerprint: digest("e") }) }, history)).toMatchObject({
          disposition: "identity_or_effect_conflict", relatedEvidenceIds: ["proof1"]
        });
      }
    }
  });
  it("retains potentially current-build uncertainty alongside previous-build reverification", () => {
    const previous = { ...first, scope: { ...first.scope, buildRevision: "build0" } };
    const incoming = second({ eventId: "e3", evidenceId: "proof3" });
    for (const patch of [{ actorContextId: null }, { stateContextId: null }, { buildRevision: null }]) {
      const unresolved = second({ scope: { ...first.scope, ...patch }, fact: { kind: "not_observed" } });
      for (const history of [[previous, unresolved], [unresolved, previous]]) {
        const actual = check(incoming, history);
        expect(actual).toMatchObject({
          disposition: "different_build_needs_verification", relatedEvidenceIds: ["proof1", "proof2"],
          relatedObservationRefs: [
            { producerId: previous.producerId, eventId: previous.eventId, evidenceId: previous.evidenceId },
            { producerId: unresolved.producerId, eventId: unresolved.eventId, evidenceId: unresolved.evidenceId }
          ], authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none"
        });
        for (const completeness of ["complete_retained_context", "partial_retained_context"] as const) {
          expect(reconcileRuntimeObservationWithHistory("project-a", incoming, {
            exactEvent: null, exactEvidenceDigest: null, contextRows: history, contextCompleteness: completeness
          })).toEqual({ ...actual, disposition: completeness === "complete_retained_context" ?
            "different_build_needs_verification" : "history_incomplete", historyBasis: completeness });
        }
      }
    }
    const nonoverlap = [
      second({ scope: { ...first.scope, actorContextId: null, buildRevision: "other-build" } }),
      second({ eventId: "e4", evidenceId: "proof4", scope: { ...first.scope, actorContextId: "viewer", stateContextId: null } })
    ];
    expect(check(incoming, [previous, ...nonoverlap])).toMatchObject({
      disposition: "different_build_needs_verification", relatedEvidenceIds: ["proof1"],
      relatedObservationRefs: [{ producerId: previous.producerId, eventId: previous.eventId, evidenceId: previous.evidenceId }]
    });
  });
  it("does not allow a known different build or context to suppress an exact match", () => {
    for (const patch of [{ actorContextId: null, buildRevision: "other-build" },
      { actorContextId: "viewer", stateContextId: null }, { actorContextId: null, environmentId: "other-env" }]) {
      const unresolved = second({ scope: { ...first.scope, ...patch }, fact: { kind: "not_observed" } });
      expect(check(second({ eventId: "e3", evidenceId: "proof3" }), [first, unresolved])).toMatchObject({
        disposition: "consistent_observation", relatedEvidenceIds: ["proof1"]
      });
    }
  });
  it("preserves unresolved overlap when the exact context contains only an inconclusive observation", () => {
    const unresolved = second({ scope: { ...first.scope, stateContextId: null }, fact: { kind: "not_observed" } });
    expect(check(second({ eventId: "e3", evidenceId: "proof3" }), [
      { ...first, fact: { kind: "blocked" } }, unresolved
    ])).toMatchObject({ disposition: "limited_observation", relatedEvidenceIds: ["proof1", "proof2"] });
  });
  it("preserves unknown or blocked context and explicit limited negative observations", () => {
    for (const patch of [{ actorContextId: null }, { stateContextId: null }, { buildRevision: null }]) {
      expect(check(second({ scope: { ...first.scope, ...patch } })).disposition).toBe("context_unknown");
    }
    for (const kind of ["not_observed", "blocked", "unknown"] as const) {
      expect(check(second({ fact: { kind } })).disposition).toBe(kind === "not_observed" ? "conflicting_history" : "limited_observation");
      expect(check(second({ fact: { kind } })).removalAssertion).toBe("none");
    }
  });
  it("retains conflicting same-build evidence rather than selecting the convenient observation", () => {
    const different = second({ fact: observed({ interactionFingerprint: digest("e") }) });
    const third = { ...second(), eventId: "e3", evidenceId: "proof3" };
    expect(check(third, [first, different]).disposition).toBe("conflicting_history");
    expect(check(third, [first, { ...different, fact: { kind: "not_observed" } }]).relatedEvidenceIds).toEqual(["proof1", "proof2"]);
  });
  it("rejects foreign project evidence even if it would otherwise be ignored", () => {
    const foreign = second({ scope: { ...first.scope, projectId: "project-b" } });
    expect(() => check(foreign)).toThrow();
    expect(() => check(second(), [foreign])).toThrow();
  });
  it("rejects inconsistent evidence byte identity without treating repeated evidence as independent proof", () => {
    expect(() => check(second({ evidenceId: first.evidenceId, evidenceSha256: digest("f") }))).toThrow();
    expect(check(second({ evidenceId: first.evidenceId })).relatedEvidenceIds).toEqual(["proof1"]);
  });
  it("does not invent a conflict from previously incomplete effect evidence", () => {
    const incomplete = { ...second(), fact: observed({ effectFingerprint: null }) };
    expect(check({ ...second(), eventId: "e3" }, [first, incomplete]).disposition).toBe("limited_observation");
  });
  it("does not let incomplete effect evidence conceal a known identity or effect conflict", () => {
    const incomplete = second({ fact: observed({ effectFingerprint: null }) });
    const next = { ...second(), eventId: "e3" };
    expect(check({ ...next, fact: observed({ identityFingerprint: digest("e") }) }, [first, incomplete]).disposition).toBe("identity_or_effect_conflict");
    expect(check({ ...next, fact: observed({ effectFingerprint: digest("e") }) }, [first, incomplete]).disposition).toBe("identity_or_effect_conflict");
  });
  it("rejects malformed fingerprints, times, additional fields and oversized history", () => {
    expect(() => check(second({ evidenceSha256: "not-a-digest" }))).toThrow();
    expect(() => check(second({ observedAt: "2026-02-30T14:00:00.000Z" }))).toThrow();
    expect(() => check({ ...second(), rawLocator: "not admitted" })).toThrow();
    expect(() => check(second(), Array.from({ length: 251 }, () => first))).toThrow();
  });
  it("does not mutate inputs or infer removal of omitted subjects", () => {
    const history = [first, { ...second({ subjectId: "other-control" }), eventId: "other" }];
    const before = JSON.stringify(history);
    expect(check(second(), history).relatedEvidenceIds).toEqual(["proof1"]);
    expect(JSON.stringify(history)).toBe(before);
  });
});


describe("runtime observation persistence-facing history basis", () => {
  const basis = (patch: Partial<RuntimeObservationHistoryBasis> = {}): RuntimeObservationHistoryBasis => ({
    exactEvent: null, exactEvidenceDigest: null, contextRows: [first],
    contextCompleteness: "complete_retained_context", ...patch
  });
  const compare = (incoming: unknown, history: unknown) => reconcileRuntimeObservationWithHistory("project-a", incoming, history);

  it("retains an exact replay even when its row falls outside a partial context window", () => {
    const history = basis({ exactEvent: first, exactEvidenceDigest: first.evidenceSha256, contextRows: [second()], contextCompleteness: "partial_retained_context" });
    expect(compare(first, history)).toEqual({ disposition: "replay", relatedEvidenceIds: ["proof1"], relatedObservationRefs: [{ producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId }], authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none", historyBasis: "partial_retained_context" });
    expect(() => compare({ ...first, fact: observed({ effectFingerprint: digest("e") }) }, history)).toThrow();
  });
  it("rejects evidence digest conflicts independently of context rows", () => {
    expect(() => compare(second(), basis({ exactEvidenceDigest: digest("f"), contextRows: [] }))).toThrow();
    expect(compare(second(), basis({ exactEvidenceDigest: second().evidenceSha256, contextRows: [] })).disposition).toBe("new_context_candidate");
  });
  it("does not treat a truncated window as a complete context or consistent history", () => {
    for (const contextRows of [[], [first]]) {
      const result = compare(second(), basis({ contextRows, contextCompleteness: "partial_retained_context" }));
      expect(result.disposition).toBe("history_incomplete");
      expect(result.repairAuthorization).toBe("none");
      expect(result.coverageAssertion).toBe("none");
    }
    expect(compare(second(), basis()).disposition).toBe("consistent_observation");
  });
  it("preserves uncertain build evidence without treating incomplete history as new", () => {
    const unknownBuild = { ...first, scope: { ...first.scope, buildRevision: null } };
    expect(compare(second(), basis({ contextRows: [unknownBuild] })).disposition).toBe("limited_observation");
    const partial = compare(second(), basis({ contextRows: [unknownBuild], contextCompleteness: "partial_retained_context" }));
    expect(partial.disposition).toBe("history_incomplete");
    expect(partial.relatedEvidenceIds).toEqual(["proof1"]);
  });
  it("admits overlapping unresolved historical actor/state rows through the persistence-facing basis", () => {
    const incompleteScopes = [
      { actorContextId: null },
      { stateContextId: null },
      { actorContextId: null, stateContextId: null, buildRevision: null }
    ];
    for (const patch of incompleteScopes) {
      const historical = { ...first, scope: { ...first.scope, ...patch } };
      for (const completeness of ["complete_retained_context", "partial_retained_context"] as const) {
        const result = compare(second(), basis({ contextRows: [historical], contextCompleteness: completeness }));
        expect(result).toMatchObject({
          disposition: completeness === "complete_retained_context" ? "limited_observation" : "history_incomplete",
          relatedEvidenceIds: ["proof1"],
          relatedObservationRefs: [{ producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId }],
          historyBasis: completeness, coverageAssertion: "none", repairAuthorization: "none", removalAssertion: "none"
        });
      }
    }
  });
  it("preserves mixed exact and unresolved context in the persistence-facing basis without claiming complete knowledge", () => {
    const unresolved = second({ scope: { ...first.scope, actorContextId: null }, fact: { kind: "not_observed" } });
    const incoming = second({ eventId: "e3", evidenceId: "proof3" });
    for (const completeness of ["complete_retained_context", "partial_retained_context"] as const) {
      expect(compare(incoming, basis({ contextRows: [first, unresolved], contextCompleteness: completeness }))).toMatchObject({
        disposition: completeness === "complete_retained_context" ? "limited_observation" : "history_incomplete",
        relatedEvidenceIds: ["proof1", "proof2"], historyBasis: completeness, repairAuthorization: "none"
      });
    }
  });
  it("still refuses an unresolved row with a known nonoverlapping context dimension", () => {
    for (const patch of [
      { actorContextId: null, stateContextId: "other-state" },
      { stateContextId: null, actorContextId: "other-actor" },
      { actorContextId: null, bindingId: "other-binding" },
      { actorContextId: null, environmentId: "other-env" },
      { stateContextId: null, adapterProfileId: "other-adapter" }
    ]) {
      expect(() => compare(second(), basis({ contextRows: [{ ...first, scope: { ...first.scope, ...patch } }] })))
        .toThrow("Invalid scoped runtime observation input");
    }
  });
  it("does not hide known conflicts behind a truncated window", () => {
    const result = compare(second({ fact: observed({ effectFingerprint: digest("e") }) }), basis({ contextCompleteness: "partial_retained_context" }));
    expect(result.disposition).toBe("identity_or_effect_conflict");
    expect(result.relatedEvidenceIds).toEqual(["proof1"]);
  });
  it("rejects contradictory exact lookups and context results", () => {
    expect(() => compare(first, basis())).toThrow();
    expect(() => compare(first, basis({ exactEvent: first, exactEvidenceDigest: first.evidenceSha256, contextRows: [] }))).toThrow();
    expect(() => compare(first, basis({ exactEvent: first }))).toThrow();
    expect(() => compare(second({ evidenceId: first.evidenceId }), basis())).toThrow();
    expect(compare(first, basis({ exactEvent: first, exactEvidenceDigest: first.evidenceSha256 })).disposition).toBe("replay");
  });
  it("rejects a wrong event, project, subject or context even when unrelated to the decision", () => {
    expect(() => compare(second(), basis({ exactEvent: first, exactEvidenceDigest: first.evidenceSha256 }))).toThrow();
    expect(() => compare(second(), basis({ contextRows: [{ ...first, scope: { ...first.scope, projectId: "project-b" } }] }))).toThrow();
    expect(() => compare(second(), basis({ contextRows: [{ ...first, subjectId: "other" }] }))).toThrow();
    expect(() => compare(second(), basis({ contextRows: [{ ...first, scope: { ...first.scope, actorContextId: "viewer" } }] }))).toThrow();
  });
  it("rejects unavailable or malformed lookup values rather than silently interpreting them as not found", () => {
    expect(() => compare(second(), { ...basis(), exactEvent: undefined })).toThrow();
    expect(() => compare(second(), { ...basis(), exactEvidenceDigest: undefined })).toThrow();
    expect(() => compare(second(), { ...basis(), contextCompleteness: "unknown" })).toThrow();
    expect(() => compare(second(), { ...basis(), contextRows: Array.from({ length: 251 }, () => first) })).toThrow();
  });
});

describe("retained contradiction and dense history regression", () => {
  const third = (patch: Partial<RuntimeObservation> = {}): RuntimeObservation => second({ eventId: "e3", evidenceId: "proof3", ...patch });
  const compare = (incoming: unknown, contextRows: readonly unknown[], contextCompleteness: RuntimeObservationHistoryBasis["contextCompleteness"] = "complete_retained_context") =>
    reconcileRuntimeObservationWithHistory("project-a", incoming, { exactEvent: null, exactEvidenceDigest: null, contextRows, contextCompleteness });
  const conflict = second({ fact: observed({ effectFingerprint: digest("e") }) });
  const negative = second({ fact: { kind: "not_observed" } });
  const blocked = third({ fact: { kind: "blocked" } });
  const unknown = third({ fact: { kind: "unknown" } });
  const expectResult = (result: ReturnType<typeof check>, disposition: ReturnType<typeof check>["disposition"], relatedEvidenceIds: string[]) => {
    expect(result).toMatchObject({ disposition, relatedEvidenceIds, authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" });
  };

  it("rejects sparse raw history before inspecting evidence identity", () => {
    for (const history of [Array(1), [first, ,]]) {
      expect(() => check(second(), history)).toThrow("Invalid scoped runtime observation input");
    }
  });
  it("rejects sparse retained context rows through the same validation boundary", () => {
    for (const history of [Array(1), [first, ,]]) {
      expect(() => compare(third(), history)).toThrow("Invalid scoped runtime observation input");
    }
  });
  it("preserves an existing effect contradiction when a new observation is blocked and history is partial", () => {
    expectResult(compare(blocked, [first, conflict], "partial_retained_context"), "conflicting_history", ["proof1", "proof2"]);
  });
  it("preserves an existing effect contradiction when a new observation is unknown and history is complete", () => {
    expectResult(compare(unknown, [first, conflict]), "conflicting_history", ["proof1", "proof2"]);
  });
  it("preserves a prior observed/not-observed contradiction despite a blocked observation", () => {
    expectResult(check(blocked, [first, negative]), "conflicting_history", ["proof1", "proof2"]);
  });
  it("preserves prior identity and interaction contradictions despite a blocked observation", () => {
    for (const field of ["identityFingerprint", "interactionFingerprint"] as const) {
      expectResult(check(blocked, [first, second({ fact: observed({ [field]: digest("e") }) })]), "conflicting_history", ["proof1", "proof2"]);
    }
  });
  it("keeps a blocked observation with consistent history limited", () => {
    expectResult(compare(blocked, [first, second()]), "limited_observation", ["proof1", "proof2"]);
  });
  it("keeps a partial consistent observed window incomplete", () => {
    expectResult(compare(third(), [first, second()], "partial_retained_context"), "history_incomplete", ["proof1", "proof2"]);
  });
  it("preserves a directly observed contradiction", () => {
    expectResult(compare(third(), [first, conflict]), "conflicting_history", ["proof1", "proof2"]);
  });
  it("does not transfer contradictions between builds", () => {
    expectResult(compare(third({ fact: { kind: "blocked" }, scope: { ...first.scope, buildRevision: "build2" } }), [first, conflict]), "limited_observation", []);
  });
  it("does not invent a contradiction from an unknown effect", () => {
    expectResult(compare(unknown, [first, second({ fact: observed({ effectFingerprint: null }) })]), "limited_observation", ["proof1", "proof2"]);
  });
  it("keeps exact replay idempotent even when retained observations contradict each other", () => {
    expectResult(reconcileRuntimeObservationWithHistory("project-a", first, { exactEvent: first, exactEvidenceDigest: first.evidenceSha256, contextRows: [first, conflict], contextCompleteness: "complete_retained_context" }), "replay", ["proof1"]);
  });
  it("preserves a contradiction between an incoming observation and prior not-observed evidence", () => {
    expectResult(check(third(), [negative]), "conflicting_history", ["proof2"]);
  });
  it("preserves a contradiction between incoming not-observed and prior observed evidence", () => {
    expectResult(check(third({ fact: { kind: "not_observed" } }), [first]), "conflicting_history", ["proof1"]);
  });
});

describe("exact related observation attribution", () => {
  it("distinguishes historical events even when their evidence IDs are identical", () => {
    const related = second({ producerId: "runner-b", eventId: first.eventId, evidenceId: first.evidenceId });
    const unrelated = second({ producerId: "runner-c", eventId: first.eventId, evidenceId: first.evidenceId, subjectId: "other-control" });
    const incoming = second({ eventId: "e3" });
    const result = check(incoming, [unrelated, related, first]);
    expect(result.relatedEvidenceIds).toEqual(["proof1"]);
    expect(result.relatedObservationRefs).toEqual([
      { producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId },
      { producerId: related.producerId, eventId: related.eventId, evidenceId: related.evidenceId }
    ]);
    expect(check(incoming, [first, related, unrelated])).toEqual(result);
  });
  it("attributes exact replay only to the matching historical producer/event", () => {
    const other = second({ producerId: "runner-b", eventId: first.eventId, evidenceId: first.evidenceId });
    expect(check(first, [other, first]).relatedObservationRefs).toEqual([
      { producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId }
    ]);
  });
});


describe("same-build inconclusive attempts alongside observed history", () => {
  const incoming = second({ eventId: "e3", evidenceId: "proof3" });
  it("retains blocked and unknown attempts with their exact provenance rather than implying consistency or an interaction change", () => {
    for (const kind of ["blocked", "unknown"] as const) {
      const inconclusive = second({ fact: { kind } });
      for (const history of [[first, inconclusive], [inconclusive, first]]) {
        for (const candidate of [incoming, { ...incoming, fact: observed({ interactionFingerprint: digest("e") }) }]) {
          const actual = check(candidate, history);
          expect(actual).toMatchObject({
            disposition: "limited_observation", relatedEvidenceIds: ["proof1", "proof2"],
            relatedObservationRefs: [
              { producerId: first.producerId, eventId: first.eventId, evidenceId: first.evidenceId },
              { producerId: inconclusive.producerId, eventId: inconclusive.eventId, evidenceId: inconclusive.evidenceId }
            ], authority: "observation_only", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none"
          });
          for (const completeness of ["complete_retained_context", "partial_retained_context"] as const) {
            expect(reconcileRuntimeObservationWithHistory("project-a", candidate, {
              exactEvent: null, exactEvidenceDigest: null, contextRows: history, contextCompleteness: completeness
            })).toEqual({ ...actual, historyBasis: completeness,
              disposition: completeness === "complete_retained_context" ? "limited_observation" : "history_incomplete" });
          }
        }
      }
    }
  });
  it("preserves directly observed conflicts and does not let unrelated blocked attempts suppress matching evidence", () => {
    for (const kind of ["blocked", "unknown"] as const) {
      const inconclusive = second({ fact: { kind } });
      expect(check({ ...incoming, fact: observed({ effectFingerprint: digest("e") }) }, [first, inconclusive]))
        .toMatchObject({ disposition: "identity_or_effect_conflict", relatedEvidenceIds: ["proof1"] });
      for (const patch of [{ buildRevision: "other-build" }, { actorContextId: "other-actor" }, { stateContextId: "other-state" }]) {
        expect(check(incoming, [first, { ...inconclusive, scope: { ...first.scope, ...patch } }]))
          .toMatchObject({ disposition: "consistent_observation", relatedEvidenceIds: ["proof1"] });
      }
    }
    expect(check(incoming, [first, second({ fact: { kind: "not_observed" } })]))
      .toMatchObject({ disposition: "conflicting_history", relatedEvidenceIds: ["proof1", "proof2"] });
    expect(check(incoming, [first])).toMatchObject({ disposition: "consistent_observation", relatedEvidenceIds: ["proof1"] });
  });
});
