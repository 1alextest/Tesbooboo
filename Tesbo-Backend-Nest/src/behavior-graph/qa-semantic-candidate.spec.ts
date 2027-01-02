import { strict as assert } from "node:assert";
import { reviewSemanticPair, recheckSemanticPair, semanticCandidateDigest, semanticCandidateNominationKey, diagnoseSemanticPairReliance, reviewSemanticClaims, type SemanticBasis, type SemanticCandidate, type SemanticClaim, type SemanticSource, type SemanticSourceView } from "./qa-semantic-candidate";

const basis: SemanticBasis = { projectId: "p", scopeFingerprint: "authorized-view", revision: "capture-1", methodRevision: "method-1" };
const policy: SemanticSource = { id: "policy-1", projectId: "p", version: "v1", kind: "policy", originId: "policy-owner", text: "Reviewers must not approve their own changes." };
const manual: SemanticSource = { id: "manual-1", projectId: "p", version: "v4", kind: "user_manual", originId: "manual-owner", text: "A reviewer approves their own change." };
const view: SemanticSourceView = { basis, inventory: "complete", sources: [policy, manual] };
const claim = (source: SemanticSource, effect: SemanticClaim["effect"]): SemanticClaim => ({
  sourceId: source.id, version: source.version, start: 0, end: source.text.length, quote: source.text,
  actor: "reviewer", action: "approve", target: "own-change", condition: "ordinary-review",
  effect, rationale: "The cited clause concerns the same proposed actor, action, target and condition.",
  counterexample: "An independently authorized emergency exception could make the conditions different."
});
const a = claim(policy, "forbidden"), b = claim(manual, "required");
const review = (v = view, left = a, right = b, expected = basis) => reviewSemanticPair(v, expected, left, right);
const unavailable = (result: ReturnType<typeof reviewSemanticPair>, reason: string) => {
  assert.deepEqual(result, { status: "unavailable", reason });
};

describe("semantic candidate basis and reliance — bounded internal review", () => {
  it("nominates an unlinked policy/manual conflict without granting authority or coverage", () => {
    const before = JSON.stringify(view);
    const result = review();
    assert.equal(result.status, "candidate_only");
    if (result.status !== "candidate_only") throw Error("missing candidate");
    assert.equal(result.kind, "possible_guidance_conflict");
    assert.equal(result.authorityAssertion, "none");
    assert.equal(result.coverageAssertion, "none");
    assert.equal(result.executionAssertion, "none");
    assert.equal(result.sources[0].version, policy.version);
    assert.equal(result.claims[1].quote, manual.text);
    assert.equal("text" in result.sources[0], false);
    assert.equal(JSON.stringify(view), before);
    assert.notEqual(result.claims[0], a);
  });
  it("distinguishes a proposed normative conflict from a behavior discrepancy", () => {
    for (const [kind, expected] of [["requirement", "possible_obligation_conflict"], ["implementation", "possible_behavior_discrepancy"]] as const) {
      const source = { ...manual, kind };
      const result = review({ ...view, sources: [policy, source] });
      assert.equal(result.status, "candidate_only");
      if (result.status === "candidate_only") assert.equal(result.kind, expected);
    }
  });
  it("treats matching proposed effects as possible relationships, not proof of entailment", () => {
    const result = review(view, a, { ...b, effect: "forbidden" });
    assert.equal(result.status, "candidate_only");
    if (result.status === "candidate_only") assert.equal(result.kind, "possible_relationship");
  });
  it("does not mistake an identical quote for the same proposed subject", () => {
    for (const right of [{ ...b, actor: "owner" }, { ...b, action: "submit" }, { ...b, target: "another-change" }]) {
      assert.deepEqual(review(view, a, right), { status: "no_comparable_pair", reason: "different_proposed_subject" });
    }
  });
  it("abstains on different guards and requires counterevidence and a rationale", () => {
    unavailable(review(view, a, { ...b, condition: "emergency" }), "unresolved_conditions");
    unavailable(review(view, a, { ...b, condition: "" }), "invalid_claim");
    unavailable(review(view, a, { ...b, counterexample: "" }), "invalid_claim");
    unavailable(review(view, a, { ...b, rationale: "" }), "invalid_claim");
  });
  it("rejects invented quotes, invalid offsets and stale artifact versions", () => {
    unavailable(review(view, a, { ...b, quote: "fabricated" }), "invalid_claim");
    unavailable(review(view, a, { ...b, end: manual.text.length + 1 }), "invalid_claim");
    unavailable(review(view, a, { ...b, start: -1 }), "invalid_claim");
    unavailable(review(view, a, { ...b, version: "v3" }), "stale_basis");
  });
  it("does not use a restatement or duplicate origin as independent support", () => {
    unavailable(review({ ...view, sources: [policy, { ...manual, originId: policy.originId }] }), "shared_origin");
    unavailable(review(view, a, { ...a, effect: "required" }), "shared_origin");
  });
  it("refuses partial, mixed-project, duplicate and over-budget source inventories", () => {
    unavailable(review({ ...view, inventory: "partial" }), "invalid_basis");
    unavailable(review({ ...view, inventory: "unknown" }), "invalid_basis");
    unavailable(review({ ...view, sources: [policy, { ...manual, projectId: "foreign" }] }), "invalid_basis");
    unavailable(review({ ...view, sources: [policy, manual, manual] }), "invalid_basis");
    unavailable(review({ ...view, sources: Array.from({ length: 51 }, (_, i) => ({ ...policy, id: "r" + i })) }), "invalid_basis");
  });
  it("rechecks both necessary premises and does not disclose prior sources on denial", () => {
    const prior = review();
    const digest = semanticCandidateDigest(prior);
    assert.deepEqual(recheckSemanticPair(view, prior, digest), prior);
    unavailable(recheckSemanticPair({ ...view, sources: [policy] }, prior, digest), "source_unavailable");
    unavailable(recheckSemanticPair({ ...view, sources: [{ ...policy, version: "v2" }, manual] }, prior, digest), "stale_basis");
    unavailable(recheckSemanticPair({ ...view, sources: [{ ...policy, text: "Replaced source." }, manual] }, prior, digest), "invalid_claim");
    unavailable(recheckSemanticPair({ ...view, sources: [policy, { ...manual, originId: "changed-origin" }] }, prior, digest), "stale_basis");
  });
  it("rejects stale capture, method and scope even when the text is unchanged", () => {
    const prior = review();
    for (const changed of [{ ...basis, revision: "capture-2" }, { ...basis, methodRevision: "method-2" }, { ...basis, scopeFingerprint: "different" }]) {
      unavailable(recheckSemanticPair({ ...view, basis: changed }, prior, semanticCandidateDigest(prior)), "stale_basis");
    }
    unavailable(recheckSemanticPair(view, { status: "no_comparable_pair", reason: "different_proposed_subject" }, null), "invalid_claim");
  });
});

describe("whole-source reliance regression", () => {
  it("invalidates a prior candidate when uncited context changes without changing the quoted span", () => {
    const extended = { ...manual, text: manual.text + " This applies to all reviewers." };
    const priorView: SemanticSourceView = { ...view, sources: [policy, extended] };
    const prior = review(priorView);
    assert.equal(prior.status, "candidate_only");
    unavailable(recheckSemanticPair({ ...priorView, sources: [policy, { ...extended, text: manual.text + " This applies only to emergency reviewers." }] }, prior, semanticCandidateDigest(prior)), "stale_basis");
  });
  it("projects only documented basis fields, not arbitrary caller metadata", () => {
    const result = review({ ...view, basis: { ...basis, privateMetadata: "do not expose" } as SemanticBasis });
    assert.equal(result.status, "candidate_only");
    if (result.status === "candidate_only") assert.deepEqual(result.basis, basis);
  });
  it("does not describe opposing manual instructions as observed behavior", () => {
    const result = review({ ...view, sources: [{ ...policy, kind: "user_manual" }, manual] });
    assert.equal(result.status, "candidate_only");
    if (result.status === "candidate_only") assert.equal(result.kind, "possible_interpretation_conflict");
  });
});

describe("bounded direct semantic discovery", () => {
  it("refuses unsupported fresh hypothesis fields in pair and batch review without partial candidates", () => {
    const baseline = review();
    assert.equal(baseline.status, "candidate_only");
    const batch = reviewSemanticClaims(view, basis, [a, b]);
    assert.equal(batch.status, "evaluated");
    for (const patch of [
      { polarity: "negated" }, { counterevidence: ["contradictory source"] },
      { authority: "approved" }, { typedRule: { modality: "defeasible" } },
      { confidence: 0.1 }, { unknownField: undefined }
    ]) {
      const extended = { ...b, ...patch };
      unavailable(review(view, a, extended), "invalid_claim");
      unavailable(review(view, extended, a), "invalid_claim");
      assert.deepEqual(reviewSemanticClaims(view, basis, [extended]), { status: "unavailable", reason: "invalid_claim" });
      assert.deepEqual(reviewSemanticClaims(view, basis, [a, b, { ...extended, condition: "emergency" }]),
        { status: "unavailable", reason: "invalid_claim" });
    }
    const { counterexample, ...rest } = b;
    const reordered = { counterexample, ...rest };
    assert.deepEqual(review(view, a, reordered), baseline);
    assert.deepEqual(reviewSemanticClaims(view, basis, [a, b]), batch);
    assert.deepEqual(review({ ...view, basis: { ...basis, privateMetadata: "ignored" } as SemanticBasis }), baseline);
  });
  it("enumerates every supplied pair and preserves unresolved and noncomparable counts", () => {
    const extra: SemanticSource = { ...manual, id: "manual-2", originId: "other-manual" };
    const unrelated: SemanticSource = { ...manual, id: "other", originId: "other-origin" };
    const result = reviewSemanticClaims({ ...view, sources: [policy, manual, extra, unrelated] }, basis,
      [a, b, { ...claim(extra, "required"), condition: "emergency" }, { ...claim(unrelated, "required"), actor: "owner" }]);
    assert.equal(result.status, "evaluated");
    if (result.status !== "evaluated") throw Error("missing review");
    assert.equal(result.pairsEvaluated, 6);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.unresolvedPairs.conditions, 2);
    assert.equal(result.nonComparablePairs, 3);
    assert.equal(result.unresolvedPairs.sharedOrigin, 0);
    assert.deepEqual(result.pairDispositions, [
      { leftClaimIndex: 0, rightClaimIndex: 1, status: "candidate_only", candidateIndex: 0 },
      { leftClaimIndex: 0, rightClaimIndex: 2, status: "unavailable", reason: "unresolved_conditions" },
      { leftClaimIndex: 0, rightClaimIndex: 3, status: "no_comparable_pair", reason: "different_proposed_subject" },
      { leftClaimIndex: 1, rightClaimIndex: 2, status: "unavailable", reason: "unresolved_conditions" },
      { leftClaimIndex: 1, rightClaimIndex: 3, status: "no_comparable_pair", reason: "different_proposed_subject" },
      { leftClaimIndex: 2, rightClaimIndex: 3, status: "no_comparable_pair", reason: "different_proposed_subject" }
    ]);
    const reversed = reviewSemanticClaims({ ...view, sources: [policy, manual, extra, unrelated] }, basis,
      [{ ...claim(unrelated, "required"), actor: "owner" }, { ...claim(extra, "required"), condition: "emergency" }, b, a]);
    if (reversed.status !== "evaluated") throw Error("missing reordered review");
    assert.deepEqual(reversed.pairDispositions.filter(pair => pair.status === "candidate_only"),
      [{ leftClaimIndex: 2, rightClaimIndex: 3, status: "candidate_only", candidateIndex: 0 }]);
    assert.deepEqual(reversed.candidates[0].claims, [b, a]);
    assert.equal(result.coverageAssertion, "none");
    assert.equal(result.authorityAssertion, "none");
  });
  it("retains a shared-origin pair as unresolved, not independent corroboration", () => {
    const result = reviewSemanticClaims({ ...view, sources: [policy, { ...manual, originId: policy.originId }] }, basis, [a, b]);
    assert.equal(result.status, "evaluated");
    if (result.status === "evaluated") {
      assert.equal(result.candidates.length, 0);
      assert.equal(result.unresolvedPairs.sharedOrigin, 1);
      assert.deepEqual(result.pairDispositions,
        [{ leftClaimIndex: 0, rightClaimIndex: 1, status: "unavailable", reason: "shared_origin" }]);
    }
  });
  it("fails closed for duplicate, invalid, stale and oversized claim inventories without returning earlier candidates", () => {
    const invalid = [
      { claims: [a, b, { ...a, rationale: "different rationale" }], reason: "invalid_claim_inventory" },
      { claims: [a, b, { ...b, quote: "invented" }], reason: "invalid_claim" },
      { claims: [a, { ...b, version: "stale" }], reason: "stale_basis" },
      { claims: Array.from({ length: 33 }, (_, i) => ({ ...a, target: "target-" + i })), reason: "invalid_claim_inventory" }
    ];
    for (const { claims, reason } of invalid) assert.deepEqual(reviewSemanticClaims(view, basis, claims), { status: "unavailable", reason });
  });
  it("counts zero supplied pairs without implying zero project conflicts", () => {
    const result = reviewSemanticClaims(view, basis, []);
    assert.equal(result.status, "evaluated");
    if (result.status === "evaluated") {
      assert.equal(result.pairsEvaluated, 0);
      assert.equal(result.claimCount, 0);
      assert.deepEqual(result.pairDispositions, []);
      assert.equal(result.coverageAssertion, "none");
    }
  });
  it("retains all 496 unique dispositions at the bounded 32-claim limit", () => {
    const claims = Array.from({ length: 32 }, (_, i) => ({ ...a, target: "target-" + i }));
    const result = reviewSemanticClaims(view, basis, claims);
    if (result.status !== "evaluated") throw Error("missing bounded batch");
    assert.equal(result.pairsEvaluated, 496);
    assert.equal(result.pairDispositions.length, 496);
    assert.equal(new Set(result.pairDispositions.map(p => p.leftClaimIndex + ":" + p.rightClaimIndex)).size, 496);
    assert.ok(result.pairDispositions.every(p => p.leftClaimIndex < p.rightClaimIndex &&
      p.rightClaimIndex < claims.length && p.status === "unavailable" && p.reason === "shared_origin"));
    assert.equal(result.unresolvedPairs.sharedOrigin, 496);
    assert.equal(result.candidates.length, 0);
  });
  it("separates proposed testcase expectations from implementation behavior", () => {
    const result = review({ ...view, sources: [policy, { ...manual, kind: "test_case" }] });
    if (result.status !== "candidate_only") throw Error("missing candidate");
    assert.equal(result.kind, "possible_test_expectation_conflict");
  });
  it("bounds full source text and refuses malformed historical candidate metadata", () => {
    unavailable(review({ ...view, sources: [policy, { ...manual, text: "x".repeat(100_001) }] }), "invalid_basis");
    const large = Array.from({ length: 6 }, (_, i) => ({ ...policy, id: "long-" + i, text: "x".repeat(100_000) }));
    unavailable(review({ ...view, sources: large }), "invalid_basis");
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    unavailable(recheckSemanticPair(view, { ...prior, authorityAssertion: "approved" } as never, semanticCandidateDigest(prior)), "invalid_claim");
    unavailable(recheckSemanticPair(view, { ...prior, sources: [] } as never, semanticCandidateDigest(prior)), "invalid_claim");
  });
});

describe("within-source normative contradiction discovery", () => {
  const first = "Reviewers must submit the report.";
  const second = "Reviewers must not submit the report.";
  const source: SemanticSource = { ...policy, text: first + "\n" + second };
  const local: SemanticSourceView = { ...view, sources: [source] };
  const left: SemanticClaim = { ...claim(source, "required"), action: "submit", target: "report",
    start: 0, end: first.length, quote: first };
  const right: SemanticClaim = { ...left, effect: "forbidden", start: first.length + 1,
    end: source.text.length, quote: second };

  it("nominates opposing disjoint normative clauses without independent support or authority", () => {
    for (const kind of ["policy", "requirement"] as const) {
      const v = { ...local, sources: [{ ...source, kind }] };
      for (const [a, b] of [[left, right], [right, left]]) {
        const result = review(v, a, b);
        if (result.status !== "candidate_only") throw Error("missing internal conflict candidate");
        assert.equal(result.kind, "possible_internal_obligation_conflict");
        assert.equal(result.sources[0].id, result.sources[1].id);
        assert.equal(result.authorityAssertion, "none");
        assert.equal(result.executionAssertion, "none");
        assert.equal(result.coverageAssertion, "none");
        assert.equal(result.evidenceRelationship, "same_source");
        assert.deepEqual(recheckSemanticPair(v, result, semanticCandidateDigest(result)), result);
      }
    }
  });

  it("retains shared-origin abstention for repeated effects, overlapping spans and nonnormative sources", () => {
    unavailable(review(local, left, { ...right, effect: "required" }), "shared_origin");
    unavailable(review(local, left, { ...left, effect: "forbidden" }), "shared_origin");
    const overlapping = { ...right, start: 1, quote: source.text.slice(1) };
    unavailable(review(local, left, overlapping), "shared_origin");
    unavailable(review({ ...local, sources: [{ ...source, kind: "user_manual" }] }, left, right), "shared_origin");
  });

  it("does not infer subject or condition equivalence for internal clauses", () => {
    assert.deepEqual(review(local, left, { ...right, target: "invoice" }),
      { status: "no_comparable_pair", reason: "different_proposed_subject" });
    unavailable(review(local, left, { ...right, condition: "emergency" }), "unresolved_conditions");
  });

  it("counts an internal candidate separately from unresolved origin pairs in a bounded batch", () => {
    const repeated: SemanticClaim = { ...right, effect: "required" };
    const result = reviewSemanticClaims(local, basis, [left, right, repeated]);
    if (result.status !== "evaluated") throw Error("missing batch");
    assert.equal(result.pairsEvaluated, 3);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].kind, "possible_internal_obligation_conflict");
    assert.equal(result.unresolvedPairs.sharedOrigin, 2);
    assert.equal(result.nonComparablePairs, 0);
    assert.equal(result.coverageAssertion, "none");
  });
});

describe("independently bound historical interpretation identity", () => {
  it("rejects coordinated historical interpretation changes despite identical quotes, source and classification", () => {
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    const digest = semanticCandidateDigest(prior);
    assert.match(digest!, /^[a-f0-9]{64}$/);
    assert.deepEqual(recheckSemanticPair(view, prior, digest), prior);
    for (const changes of [
      { actor: "administrator" }, { condition: "emergency" }, { target: "different-change" },
      { rationale: "Changed interpretation" }, { counterexample: "Changed alternative" }
    ]) {
      const changed = { ...prior, claims: prior.claims.map(c => ({ ...c, ...changes })) as unknown as typeof prior.claims };
      assert.notEqual(semanticCandidateDigest(changed), digest);
      unavailable(recheckSemanticPair(view, changed, digest), "receipt_unverified");
    }
    unavailable(recheckSemanticPair(view, prior, undefined), "receipt_unverified");
    unavailable(recheckSemanticPair(view, prior, "0".repeat(64)), "receipt_unverified");
    unavailable(recheckSemanticPair(view, { ...prior, evidenceRelationship: "same_source" }, digest), "receipt_unverified");
  });
  it("binds method revision, source ordering and evidence lineage, not object property insertion order", () => {
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    const digest = semanticCandidateDigest(prior);
    const reordered = { ...prior, basis: { methodRevision: basis.methodRevision, revision: basis.revision,
      scopeFingerprint: basis.scopeFingerprint, projectId: basis.projectId } };
    assert.equal(semanticCandidateDigest(reordered), digest);
    assert.notEqual(semanticCandidateDigest({ ...prior, basis: { ...basis, methodRevision: "other" } }), digest);
    assert.notEqual(semanticCandidateDigest({ ...prior, sources: [prior.sources[1], prior.sources[0]] }), digest);
    assert.equal(prior.evidenceRelationship, "distinct_origins_unverified");
  });
});

describe("historical candidate tuple validation", () => {
  it("rejects sparse or missing claims before constructing a receipt digest", () => {
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    const trusted = semanticCandidateDigest(prior);
    assert.match(trusted!, /^[a-f0-9]{64}$/);
    const missingFirst = new Array<SemanticClaim>(2);
    missingFirst[1] = prior.claims[1];
    const missingSecond = new Array<SemanticClaim>(2);
    missingSecond[0] = prior.claims[0];
    for (const claims of [new Array<SemanticClaim>(2), missingFirst, missingSecond, [prior.claims[0], undefined]]) {
      const malformed: SemanticCandidate = { ...prior, claims: claims as unknown as SemanticCandidate["claims"] };
      assert.equal(semanticCandidateDigest(malformed), null);
      unavailable(recheckSemanticPair(view, malformed, trusted), "invalid_claim");
    }
    assert.deepEqual(recheckSemanticPair(view, prior, trusted), prior);
  });
});

describe("retained candidate receipt field completeness", () => {
  // Independently calculated from the original v2 fixture's canonical
  // UTF-16LE serialization; do not derive trusted identity from mutations.
  const trusted = "9a8f4025b4ce4118601075d9f6c55fc31282ce6658de5f8dbfc9d898674d87f4";
  const mutations: [string, (prior: SemanticCandidate) => unknown][] = [
    ["candidate counterevidence", prior => ({ ...prior, counterevidence: ["conflicting source"] })],
    ["candidate typed rule", prior => ({ ...prior, typedRule: { modality: "defeasible" } })],
    ["basis scope override", prior => ({ ...prior, basis: { ...prior.basis, scopeOverride: "other" } })],
    ["source authority", prior => ({ ...prior, sources: [{ ...prior.sources[0], authority: "approved" }, prior.sources[1]] })],
    ["claim polarity", prior => ({ ...prior, claims: [{ ...prior.claims[0], polarity: "negated" }, prior.claims[1]] })],
    ["claim confidence", prior => ({ ...prior, claims: [prior.claims[0], { ...prior.claims[1], confidence: 0.1 }] })]
  ];
  it("preserves the original digest, reordered keys and intentional fresh projection", () => {
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    assert.equal(semanticCandidateDigest(prior), trusted);
    assert.equal(semanticCandidateDigest({ ...prior, basis: {
      methodRevision: basis.methodRevision, revision: basis.revision,
      scopeFingerprint: basis.scopeFingerprint, projectId: basis.projectId
    } }), trusted);
    assert.deepEqual(review({ ...view, basis: { ...basis, privateMetadata: "ignored" } as SemanticBasis }), prior);
    assert.deepEqual(recheckSemanticPair(view, prior, trusted), prior);
  });
  it.each(mutations)("refuses unsupported retained %s without silently projecting it away", (_name, mutate) => {
    const prior = review();
    if (prior.status !== "candidate_only") throw Error("missing candidate");
    assert.equal(semanticCandidateDigest(prior), trusted);
    const changed = mutate(prior) as SemanticCandidate;
    // Evaluate every dependent read before the combined assertion.
    assert.deepEqual({
      digest: semanticCandidateDigest(changed),
      nomination: semanticCandidateNominationKey(changed),
      recheck: recheckSemanticPair(view, changed, trusted),
      diagnosis: diagnoseSemanticPairReliance(view, changed, trusted)
    }, {
      digest: null, nomination: null,
      recheck: { status: "unavailable", reason: "invalid_claim" },
      diagnosis: { state: "unavailable", reason: "receipt_unverified" }
    });
  });
});
