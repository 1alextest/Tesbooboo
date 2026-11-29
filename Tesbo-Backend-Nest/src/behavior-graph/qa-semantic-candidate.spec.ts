import { strict as assert } from "node:assert";
import { reviewSemanticPair, recheckSemanticPair, type SemanticBasis, type SemanticClaim, type SemanticSource, type SemanticSourceView } from "./qa-semantic-candidate";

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
    assert.deepEqual(recheckSemanticPair(view, prior), prior);
    unavailable(recheckSemanticPair({ ...view, sources: [policy] }, prior), "source_unavailable");
    unavailable(recheckSemanticPair({ ...view, sources: [{ ...policy, version: "v2" }, manual] }, prior), "stale_basis");
    unavailable(recheckSemanticPair({ ...view, sources: [{ ...policy, text: "Replaced source." }, manual] }, prior), "invalid_claim");
    unavailable(recheckSemanticPair({ ...view, sources: [policy, { ...manual, originId: "changed-origin" }] }, prior), "stale_basis");
  });
  it("rejects stale capture, method and scope even when the text is unchanged", () => {
    const prior = review();
    for (const changed of [{ ...basis, revision: "capture-2" }, { ...basis, methodRevision: "method-2" }, { ...basis, scopeFingerprint: "different" }]) {
      unavailable(recheckSemanticPair({ ...view, basis: changed }, prior), "stale_basis");
    }
    unavailable(recheckSemanticPair(view, { status: "no_comparable_pair", reason: "different_proposed_subject" }), "invalid_claim");
  });
});
