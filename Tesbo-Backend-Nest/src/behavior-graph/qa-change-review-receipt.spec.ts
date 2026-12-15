import { projectCurrentCacheGraph, type CurrentSourceProjection } from "./current-cache-graph-projection";
import { prepareQaChangeReviewReceipt } from "./qa-change-review-receipt";
import { explainQaConsequenceReceipt, MalformedQaConsequenceReceiptError } from "./qa-consequence-preview";
import { projectImplementationObservations } from "./implementation-observation-graph";

const base: CurrentSourceProjection = {
  projectId: "project-a",
  inventoryStatus: "complete",
  diagnostics: [],
  sourceScopes: [{
    provider: "jira", mappingId: "mapping", connectionId: "connection",
    namespace: "https://example.invalid", remoteProjectId: "QA", disconnected: false
  }],
  requirements: [{
    projectId: "project-a", provider: "jira", rowId: "req-1",
    key: "QA-1", remoteId: "remote-1", summary: "Before", description: null,
    propertiesJsonbText: null
  }],
  cases: [{
    projectId: "project-a", id: "case-1", title: "Draft case",
    description: null, preconditions: null, postconditions: null,
    stepsJsonbText: null, testData: null,
    jiraIssueKey: "QA-1", linearIssueKey: null, notionPageId: null
  }, {
    projectId: "project-a", id: "case-2", title: "Unlinked draft",
    description: null, preconditions: null, postconditions: null,
    stepsJsonbText: null, testData: null,
    jiraIssueKey: null, linearIssueKey: null, notionPageId: null
  }]
};
const capture = (rows: CurrentSourceProjection) => projectCurrentCacheGraph(rows);
const changed = (summary: string): CurrentSourceProjection => ({
  ...base, requirements: base.requirements.map((requirement) => ({ ...requirement, summary }))
});

describe("QA graph change-review receipt", () => {
  it("creates stable source-revision-bound review work without claiming tests ran or coverage", () => {
    const before = capture(base);
    const after = capture(changed("After"));
    const receipt = prepareQaChangeReviewReceipt(before, after)!;
    expect(receipt.id).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt).toEqual(prepareQaChangeReviewReceipt(before, after));
    expect(receipt.status).toBe("needs_qa_triage");
    expect(receipt.changed.modifiedNodeIds).toEqual([JSON.stringify(["cached_requirement", "project-a", "jira", "req-1"])]);
    expect(receipt.changed.addedNodeIds).toEqual([]);
    expect(receipt.changed.modifiedEdgeIds).toEqual([]);
    expect(receipt.candidates).toEqual([{
      caseNodeId: JSON.stringify(["test_case", "project-a", "case-1"]),
      reasons: ["requirement_reference"],
      requirementNodeIds: [JSON.stringify(["cached_requirement", "project-a", "jira", "req-1"])]
    }]);
    expect(receipt.unlinkedCaseNodeIds).toEqual([JSON.stringify(["test_case", "project-a", "case-2"])]);
    expect(receipt.evidence).toEqual({
      basis: "cached_source_reference_only",
      upstreamFreshness: "unverified",
      coverageAssertion: "none",
      executionAssertion: "none",
      verification: "not_performed"
    });
  });

  it("does not generate repetitive work for identical captures, including persistent unlinked cases", () => {
    expect(prepareQaChangeReviewReceipt(capture(base), capture(base))).toBeNull();
    expect(prepareQaChangeReviewReceipt(capture(changed("After")), capture(changed("After")))).toBeNull();
  });

  it("does not suppress requirement changes just because no case links exist", () => {
    const rows = { ...base, cases: base.cases.map((c) => ({ ...c, jiraIssueKey: null })) };
    const before = capture(rows);
    const after = capture({
      ...rows, requirements: rows.requirements.map((r) => ({ ...r, summary: "Changed" }))
    });
    const receipt = prepareQaChangeReviewReceipt(before, after)!;
    expect(receipt).not.toBeNull();
    expect(receipt.candidates).toEqual([]);
    expect(receipt.changed.modifiedNodeIds).toEqual([JSON.stringify(["cached_requirement", "project-a", "jira", "req-1"])]);
    expect(receipt.unlinkedCaseNodeIds).toHaveLength(2);
  });

  it("versions separate source changes and handles reversed comparisons as distinct revisions", () => {
    const before = capture(base);
    const after = capture(changed("After"));
    const third = capture(changed("Third"));
    const ids = [
      prepareQaChangeReviewReceipt(before, after)!.id,
      prepareQaChangeReviewReceipt(after, third)!.id,
      prepareQaChangeReviewReceipt(after, before)!.id
    ];
    expect(new Set(ids).size).toBe(3);
  });

  it("refuses partial caches, disconnected providers, scope changes and foreign projects", () => {
    const before = capture(base);
    expect(() => prepareQaChangeReviewReceipt(before, capture({
      ...base, inventoryStatus: "unknown"
    }))).toThrow("source inventory is not complete");
    expect(() => prepareQaChangeReviewReceipt(before, capture({
      ...base, sourceScopes: [{ ...base.sourceScopes[0], disconnected: true }]
    }))).toThrow("source inventory is not complete");
    expect(() => prepareQaChangeReviewReceipt(before, capture({
      ...base, sourceScopes: [{ ...base.sourceScopes[0], connectionId: "other-connection" }]
    }))).toThrow("source scopes differ");
    expect(() => prepareQaChangeReviewReceipt(before, capture({
      ...base, projectId: "project-b"
    }))).toThrow();
  });

  it("reorders equivalent input rows without changing receipt content or mutating sources", () => {
    const previous = JSON.stringify(base);
    const after = changed("After");
    const reversed = { ...after, cases: [...after.cases].reverse(), requirements: [...after.requirements].reverse() };
    expect(prepareQaChangeReviewReceipt(capture(base), capture(after)))
      .toEqual(prepareQaChangeReviewReceipt(capture(base), capture(reversed)));
    expect(JSON.stringify(base)).toBe(previous);
  });
});

it("projects a mixed linked and unnominated requirement change from real comparable cache captures", () => {
  const second = { ...base.requirements[0], rowId: "req-2", key: "QA-2", remoteId: "remote-2", summary: "Second" };
  const rows = { ...base, requirements: [...base.requirements, second] };
  const after = { ...rows, requirements: rows.requirements.map(r => ({ ...r, summary: r.summary + " changed" })) };
  const receipt = prepareQaChangeReviewReceipt(capture(rows), capture(after))!;
  expect(receipt.candidates).toHaveLength(1);
  expect(explainQaConsequenceReceipt(receipt).cachedRequirementReview).toEqual({
    changedRequirementCount: 2,
    withoutNomination: [{ requirementNodeId: JSON.stringify(["cached_requirement", "project-a", "jira", "req-2"]), change: "modified" }]
  });
});

describe("loss of last explicit cached reference in a comparable graph pair", () => {
  const id = JSON.stringify(["cached_requirement", "project-a", "jira", "req-1"]);
  const second = { ...base.requirements[0], rowId: "req-2", key: "QA-2", remoteId: "remote-2" };
  const unlink = { ...base, cases: base.cases.map(c => ({ ...c, jiraIssueKey: null })) };
  it("discovers a link-only loss while retaining the historical nomination", () => {
    const receipt = prepareQaChangeReviewReceipt(capture(base), capture(unlink))!;
    expect(receipt.changed.modifiedNodeIds).toEqual([]);
    expect(receipt.changed.removedEdgeIds).toHaveLength(1);
    expect(receipt.candidates[0].requirementNodeIds).toContain(id);
    const preview = explainQaConsequenceReceipt(receipt);
    expect(preview.cachedRequirementReview).toEqual({ changedRequirementCount: 0, withoutNomination: [] });
    expect(preview.cachedReferenceLossReview).toEqual({
      version: 1, lostLastReferenceCount: 1, leads: [{ requirementNodeId: id, previousReferenceCount: 1 }]
    });
    expect(preview.coverageAssertion).toBe("none");
    expect(preview.executionAssertion).toBe("none");
  });

  it("distinguishes retargeting the last link from retaining another case reference", () => {
    const rows = { ...base, requirements: [...base.requirements, second] };
    const retarget = { ...rows, cases: rows.cases.map((c,i) => i === 0 ? { ...c, jiraIssueKey: "QA-2" } : c) };
    expect(explainQaConsequenceReceipt(prepareQaChangeReviewReceipt(capture(rows), capture(retarget))!).cachedReferenceLossReview)
      .toMatchObject({ lostLastReferenceCount: 1, leads: [{ requirementNodeId: id, previousReferenceCount: 1 }] });
    const two = { ...rows, cases: rows.cases.map(c => ({ ...c, jiraIssueKey: "QA-1" })) };
    const one = { ...two, cases: two.cases.map((c,i) => i === 0 ? { ...c, jiraIssueKey: "QA-2" } : c) };
    expect(explainQaConsequenceReceipt(prepareQaChangeReviewReceipt(capture(two), capture(one))!).cachedReferenceLossReview)
      .toEqual({ version: 1, lostLastReferenceCount: 0, leads: [] });
    const none = { ...two, cases: two.cases.map(c => ({ ...c, jiraIssueKey: null })) };
    expect(explainQaConsequenceReceipt(prepareQaChangeReviewReceipt(capture(two), capture(none))!).cachedReferenceLossReview)
      .toMatchObject({ lostLastReferenceCount: 1, leads: [{ requirementNodeId: id, previousReferenceCount: 2 }] });
  });

  it("does not classify a deleted requirement as a retained requirement losing its last reference", () => {
    const removed = { ...unlink, requirements: [] };
    const preview = explainQaConsequenceReceipt(prepareQaChangeReviewReceipt(capture(base), capture(removed))!);
    expect(preview.cachedReferenceLossReview).toEqual({ version: 1, lostLastReferenceCount: 0, leads: [] });
    expect(preview.changedNodeIds).toContain(id);
    expect(preview.unlinkedOrUnprovenChange).toBe(true);
  });

  it("does not convert absent, foreign, unsupported or inconsistent recorded summaries to zero", () => {
    const receipt = prepareQaChangeReviewReceipt(capture(base), capture(unlink))!;
    const review = receipt.cachedReferenceLossReview!;
    expect(explainQaConsequenceReceipt({ ...receipt, cachedReferenceLossReview: undefined }).cachedReferenceLossReview).toBeNull();
    expect(explainQaConsequenceReceipt({ ...receipt, cachedReferenceLossReview: {
      ...review, leads: [{ requirementNodeId: JSON.stringify(["cached_requirement", "foreign", "jira", "req-1"]), previousReferenceCount: 1 }]
    } }).cachedReferenceLossReview).toBeNull();
    expect(explainQaConsequenceReceipt({ ...receipt, cachedReferenceLossReview: {
      ...review, leads: [{ requirementNodeId: id, previousReferenceCount: 2 }]
    } }).cachedReferenceLossReview).toBeNull();
    expect(explainQaConsequenceReceipt({ ...receipt, source: { ...receipt.source, contractId: "unsupported" } }).cachedReferenceLossReview).toBeNull();
  });

  it.each([
    ["current requirement-to-requirement", "after", id, id],
    ["historical requirement-to-requirement", "before", id, id],
    ["historical case-to-case", "before",
      JSON.stringify(["test_case", "project-a", "case-1"]),
      JSON.stringify(["test_case", "project-a", "case-2"])]
  ])("reports unavailable for a malformed %s reference instead of a definite count", (_label, side, from, to) => {
    const before = capture(base);
    const after = capture(unlink);
    const target = side === "before" ? before : after;
    // Synthetic trust-boundary input: existing nodes, but invalid reference semantics.
    // The source-neutral comparison gate checks endpoint existence, not their types.
    const malformed = { ...target, snapshot: { ...target.snapshot!, edges: [
      ...target.snapshot!.edges,
      { id: "malformed-reference", type: "references_cached_requirement", from, to, version: "1" }
    ] } };
    const receipt = prepareQaChangeReviewReceipt(
      side === "before" ? malformed : before, side === "after" ? malformed : after
    )!;
    expect(receipt).not.toBeNull();
    expect(receipt.cachedReferenceLossReview).toBeNull();
    const preview = explainQaConsequenceReceipt(receipt);
    expect(preview.cachedReferenceLossReview).toBeNull();
    expect(preview.coverageAssertion).toBe("none");
    expect(preview.executionAssertion).toBe("none");
  });

  it("reports total loss separately from a bounded list and retains deterministic order", () => {
    const rows: CurrentSourceProjection = { ...base, requirements: Array.from({ length: 51 }, (_,i) => ({
      ...base.requirements[0], rowId: "r" + i, key: "QA-" + i, remoteId: "remote-" + i
    })), cases: Array.from({ length: 51 }, (_,i) => ({
      ...base.cases[0], id: "c" + i, jiraIssueKey: "QA-" + i
    })) };
    const after = { ...rows, cases: rows.cases.map(c => ({ ...c, jiraIssueKey: null })) };
    const result = explainQaConsequenceReceipt(prepareQaChangeReviewReceipt(capture(rows), capture(after))!).cachedReferenceLossReview!;
    expect(result.lostLastReferenceCount).toBe(51);
    expect(result.leads).toHaveLength(50);
    expect(result.leads.every(lead => lead.previousReferenceCount === 1)).toBe(true);
    const reversed = { ...after, requirements: [...after.requirements].reverse(), cases: [...after.cases].reverse() };
    expect(prepareQaChangeReviewReceipt(capture(rows), capture(reversed))!.cachedReferenceLossReview).toEqual(result);
  });
});

describe("combined implementation capture reference discovery", () => {
  const requirementNodeId = JSON.stringify(["cached_requirement", "project-a", "jira", "req-1"]);
  const combined = (rows: CurrentSourceProjection, content: string) => ({
    ...projectImplementationObservations(capture(rows), {
      projectId: rows.projectId, repositoryId: "fixture/repository", refName: "development",
      commitSha: content.repeat(40), inventoryStatus: "complete",
      files: [{ path: "src/feature.ts", contentSha256: content.repeat(64) }], concepts: []
    }),
    sourceByteEvidence: "verified_pinned_git" as const
  });
  const after = { ...base, cases: base.cases.map(c => ({ ...c, jiraIssueKey: null })) };

  it("retains the link-only finding alongside an actual implementation-file delta", () => {
    const receipt = prepareQaChangeReviewReceipt(combined(base, "a"), combined(after, "b"))!;
    expect(receipt.changed.modifiedNodeIds).toEqual([JSON.stringify(["implementation_file", "project-a", "fixture/repository", "src/feature.ts"])]);
    expect(receipt.changed.removedEdgeIds).toHaveLength(1);
    const result = explainQaConsequenceReceipt(receipt);
    expect(result.cachedRequirementReview).toEqual({ changedRequirementCount: 0, withoutNomination: [] });
    expect(result.cachedReferenceLossReview).toEqual({ version: 1, lostLastReferenceCount: 1,
      leads: [{ requirementNodeId, previousReferenceCount: 1 }] });
    expect(result.sourceDeclarationReview?.changedFileCount).toBe(1);
    expect(result.sourceDeclarationReview?.filesWithoutDeclarationCount).toBe(1);
    expect(result.coverageAssertion).toBe("none");
    expect(result.executionAssertion).toBe("none");
    expect(result.sourceFreshness).toBe("unverified");
  });

  it("reviews changed cached requirements alongside source changes without counting source files as requirements", () => {
    const unlinkedRequirement = { ...base.requirements[0], rowId: "r-other", key: "QA-9", remoteId: "r9" };
    const before = { ...base, requirements: [...base.requirements, unlinkedRequirement] };
    const changed = { ...before, requirements: before.requirements.map(r => ({ ...r, summary: r.summary + " revised" })) };
    const receipt = prepareQaChangeReviewReceipt(combined(before, "a"), combined(changed, "b"))!;
    const result = explainQaConsequenceReceipt(receipt);
    expect(result.cachedRequirementReview).toEqual({
      changedRequirementCount: 2,
      withoutNomination: [{ requirementNodeId: JSON.stringify(["cached_requirement", "project-a", "jira", "r-other"]), change: "modified" }]
    });
    expect(result.sourceDeclarationReview?.changedFileCount).toBe(1);
    expect(result.cachedReferenceLossReview).toEqual({ version: 1, lostLastReferenceCount: 0, leads: [] });
    expect(result.coverageAssertion).toBe("none");
    for (const id of [
      JSON.stringify(["implementation_file", "foreign", "fixture/repository", "src/feature.ts"]),
      JSON.stringify(["implementation_file", "project-a", "fixture/repository", "../invalid"]),
      JSON.stringify(["unknown", "project-a", "other"])
    ]) {
      const invalid = { ...receipt, changed: {
        ...receipt.changed, modifiedNodeIds: [...receipt.changed.modifiedNodeIds, id]
      } };
      const original = JSON.stringify(invalid);
      expect(() => explainQaConsequenceReceipt(invalid)).toThrow(MalformedQaConsequenceReceiptError);
      expect(JSON.stringify(invalid)).toBe(original);
    }
  });

  it("keeps a source-only edit distinct and refuses foreign or unsupported receipt corroboration", () => {
    const sourceOnly = prepareQaChangeReviewReceipt(combined(base, "a"), combined(base, "b"))!;
    expect(explainQaConsequenceReceipt(sourceOnly).cachedReferenceLossReview)
      .toEqual({ version: 1, lostLastReferenceCount: 0, leads: [] });
    const loss = prepareQaChangeReviewReceipt(combined(base, "a"), combined(after, "b"))!;
    for (const changed of [
      { ...loss, candidates: [{ ...loss.candidates[0], caseNodeId: JSON.stringify(["test_case", "foreign", "case-1"]) }] },
      { ...loss, candidates: [{ ...loss.candidates[0], requirementNodeIds: [requirementNodeId, JSON.stringify(["cached_requirement", "foreign", "jira", "r"])] }] }
    ]) {
      const original = JSON.stringify(changed);
      expect(() => explainQaConsequenceReceipt(changed)).toThrow(MalformedQaConsequenceReceiptError);
      expect(JSON.stringify(changed)).toBe(original);
    }
    for (const changed of [
      { ...loss, evidence: { ...loss.evidence, basis: "cached_source_reference_only" as const } },
      { ...loss, cachedReferenceLossReview: undefined }
    ]) expect(explainQaConsequenceReceipt(changed).cachedReferenceLossReview).toBeNull();
  });
});
