import { GraphReviewRunLinks } from "./graph-review-run-links";
import { TESTCASE_APPROVAL_CURRENT_SQL } from "../legacy/testcase-edit-revision";

const USER = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000002";
const RUN = "00000000-0000-4000-8000-000000000003";
const CASE = "00000000-0000-4000-8000-000000000004";
const HISTORY = "42";

function setup(eligible = 1, newlyLinked = 1) {
  const query = jest.fn().mockResolvedValue({
    rows: [{ eligible_count: eligible, newly_linked: newlyLinked }]
  });
  const transaction = jest.fn(async (fn: (client: { query: typeof query }) => Promise<unknown>) =>
    fn({ query }));
  const db = { transaction, query } as never;
  const legacy = { requireProjectAccess: jest.fn().mockResolvedValue({ id: PROJECT }),
    requireCurrentProjectAuthority: jest.fn().mockResolvedValue({ id: PROJECT, caller_role: "owner" }) };
  const storage = { verify: jest.fn(), compareStoredDigest: jest.fn() };
  return { svc: new GraphReviewRunLinks(db, legacy as never, storage as never), query, transaction, legacy, storage };
}

describe("committed graph review → native run/case relationships", () => {
  it("records canonical human-selected run/case links only after current authorization and membership", async () => {
    const { svc, query, transaction, legacy } = setup();
    expect(await svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] })).toEqual({
      historyId: HISTORY, runId: RUN, selected: 1, newlyLinked: 1
    });
    expect(legacy.requireProjectAccess).toHaveBeenCalledWith(USER, PROJECT);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(legacy.requireCurrentProjectAuthority).toHaveBeenCalledWith({ query }, PROJECT, USER);
    expect(legacy.requireCurrentProjectAuthority.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[0]);
    expect(query.mock.calls[0]).toEqual([
      expect.stringContaining("ORDER BY id FOR SHARE"), [PROJECT, [CASE]]
    ]);
    const [sql, params] = query.mock.calls[1] as [string, unknown[]];
    for (const condition of [
      "pm.role IN", "organization_members", "FOR SHARE OF p, pm, om",
      "h.review_receipt_json IS NOT NULL", "AND h.review_receipt_json->'projectId'=to_jsonb(a.id::text)", "c.deleted_at IS NULL",
      "ci.deleted_at IS NULL", "testcases.deleted_at IS NULL", TESTCASE_APPROVAL_CURRENT_SQL,
      "jsonb_build_array",
      "ON CONFLICT (project_id, history_id, cycle_id, testcase_id) DO NOTHING"
    ]) expect(sql).toContain(condition);
    expect(params).toEqual([PROJECT, USER, HISTORY, RUN, [CASE]]);
    expect(sql).not.toContain("UPDATE executions");
    expect(sql).not.toContain("INSERT INTO testcases");
  });

  it("refuses withdrawn workspace authority before any link query", async () => {
    const { svc, query, legacy } = setup();
    legacy.requireCurrentProjectAuthority.mockRejectedValueOnce({ status: 403 });
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }))
      .rejects.toMatchObject({ status: 403 });
    expect(query).not.toHaveBeenCalled();
  });

  it("checks the exact write credential in the same transaction before linking", async () => {
    const { svc, query, legacy } = setup();
    const tokenId = "00000000-0000-4000-8000-000000000099";
    query.mockResolvedValueOnce({ rows: [{ scopes: "write", project_membership_id: null, organization_membership_id: null }] });
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }, tokenId))
      .resolves.toMatchObject({ selected: 1, newlyLinked: 1 });
    expect(legacy.requireCurrentProjectAuthority.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[0]);
    expect(query.mock.calls[0][0]).toContain("FOR SHARE OF t");
    expect(query.mock.calls[0][1]).toEqual([tokenId, PROJECT, USER]);
    expect(query.mock.calls[1]).toEqual([
      expect.stringContaining("ORDER BY id FOR SHARE"), [PROJECT, [CASE]]
    ]);
    expect(query.mock.calls[2][0]).toContain("INSERT INTO graph_review_run_case_links");
  });

  it.each([{ rows: [] }, { rows: [{ scopes: "read" }] }])("refuses a stale or narrowed credential before persistence: %p", async ({ rows }) => {
    const { svc, query } = setup();
    query.mockResolvedValueOnce({ rows });
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }, "00000000-0000-4000-8000-000000000099"))
      .rejects.toMatchObject({ status: 403 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).not.toContain("INSERT INTO graph_review_run_case_links");
  });

  it("returns zero newly linked for native idempotent replay", async () => {
    const { svc } = setup(1, 0);
    expect(await svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }))
      .toMatchObject({ selected: 1, newlyLinked: 0 });
  });

  it("rolls back and rejects any partially eligible case selection", async () => {
    const { svc, transaction } = setup(0, 0);
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }))
      .rejects.toMatchObject({ status: 409 });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    {}, [], null, { testcaseIds: [] }, { testcaseIds: [CASE, CASE] },
    { testcaseIds: [CASE, "not-a-uuid"] },
    { testcaseIds: new Array(201).fill(CASE) },
    { testcaseIds: [CASE], status: "Passed" },
    { testcaseIds: [CASE], coverageAssertion: "verified" },
    { testcaseIds: [CASE], evidence: [] }
  ])("rejects malformed or forged QA outcome payloads before any mutation: %p", async (payload) => {
    const { svc, query, transaction } = setup();
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, RUN, payload))
      .rejects.toMatchObject({ status: 400 });
    expect(query).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects invalid history, nonmember and malformed run IDs", async () => {
    const { svc, transaction } = setup();
    await expect(svc.linkForUser(null, PROJECT, HISTORY, RUN, { testcaseIds: [CASE] }))
      .rejects.toMatchObject({ status: 403 });
    await expect(svc.linkForUser(USER, PROJECT, "0 OR TRUE", RUN, { testcaseIds: [CASE] }))
      .rejects.toMatchObject({ status: 404 });
    await expect(svc.linkForUser(USER, PROJECT, HISTORY, "not-a-run", { testcaseIds: [CASE] }))
      .rejects.toMatchObject({ status: 404 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("reads only authorized committed-review links, not inferred outcomes", async () => {
    const { svc, query } = setup();
    query.mockResolvedValueOnce({ rows: [{ allowed: true, links: [{
      runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
      runName: "Human QA review", runStatus: "Planning"
    }] }] });
    const read = await svc.listForUser(USER, PROJECT, HISTORY);
    expect(read.links).toHaveLength(1);
    expect(read.links[0]).toMatchObject({ runId: RUN, caseId: CASE });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([PROJECT, USER, HISTORY, false, null]);
    expect(sql).toContain("JOIN allowed a ON a.id=l.project_id");
    expect(sql).toContain("h.review_receipt_json IS NOT NULL");
    expect(sql).toContain("LEFT JOIN cycle_items ci");
    expect(sql).toContain("LEFT JOIN executions e");
    expect(sql).toContain("att.entity_type='execution'");
    expect(sql).toContain("att.deleted_at IS NULL");
    expect(sql).toContain("e.executed_at >= l.linked_at");
    expect(sql).toContain("att.created_at >= l.linked_at");
    expect(sql).toContain("c.deleted_at IS NULL AND tc.id IS NOT NULL");
    expect(sql).toContain("'caseStillInRun', ci.id IS NOT NULL");
    expect(JSON.stringify(read)).not.toContain("verified");
  });

  it("exposes only real native execution metadata, not inferred approval or checked file bytes", async () => {
    const { svc, query } = setup();
    query.mockResolvedValueOnce({ rows: [{ allowed: true, links: [{
      runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
      runName: "Human verification", runStatus: "In Progress", caseStillInRun: true,
      execution: { id: "00000000-0000-4000-8000-000000000005", status: "Failed",
        executedAt: "2026-11-15T01:00:00Z", executedAfterHandoff: true,
        actualResultRecorded: true, defectKey: "BUG-17",
        evidenceFileCount: 2, evidenceAddedAfterHandoffCount: 1 }
    }] }] });
    const result = await svc.listForUser(USER, PROJECT, HISTORY);
    expect(result.links[0]).toMatchObject({
      caseStillInRun: true,
      execution: { status: "Failed", evidenceFileCount: 2,
        evidenceAddedAfterHandoffCount: 1, executedAfterHandoff: true,
        defectKey: "BUG-17" }
    });
    expect(JSON.stringify(result)).not.toContain("approved");
    expect(JSON.stringify(result)).not.toContain("verified");
  });

  it("does not read storage or claim byte checks unless verification is requested", async () => {
    const { svc, query, storage } = setup();
    query.mockResolvedValueOnce({ rows: [{ allowed: true, links: [{
      runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
      runName: "Human QA review", runStatus: "Planning", caseStillInRun: true,
      execution: { id: "00000000-0000-4000-8000-000000000005", status: "Failed",
        executedAt: null, executedAfterHandoff: false, actualResultRecorded: false,
        defectKey: null, evidenceFileCount: 1, evidenceAddedAfterHandoffCount: 0 }
    }] }] });
    const result = await svc.listForUser(USER, PROJECT, HISTORY);
    expect(result.links[0].execution?.evidenceBytes).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
    expect(storage.verify).not.toHaveBeenCalled();
    expect(storage.compareStoredDigest).not.toHaveBeenCalled();
  });

  function evidenceRead(count = 3) {
    const executionId = "00000000-0000-4000-8000-000000000005";
    return { allowed: true, authority_basis: ["project-membership", "organization-membership"],
      review_receipt: null, links: [{ runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
        runName: "QA review", runStatus: "Completed", caseStillInRun: true,
        execution: { id: executionId, status: "Failed", evidenceFileCount: count } }],
      evidence: Array.from({ length: count }, (_, i) => ({
        id: String(i), entity_id: executionId, storage_path: "evidence/" + i,
        file_size: i === 2 ? null : "10", created_at: "2026-11-15T00:00:00Z",
        automation_admission_sha256: null as string | null
      })) };
  }

  it("reports readable, missing and size-mismatched evidence only for an unchanged authorized selection", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead();
    query.mockResolvedValueOnce({ rows: [structuredClone(row)] }).mockResolvedValueOnce({ rows: [structuredClone(row)] });
    storage.verify.mockResolvedValueOnce({ available: true, bytes: 10, byteMismatch: false })
      .mockResolvedValueOnce({ available: true, bytes: 5, byteMismatch: true })
      .mockResolvedValueOnce({ available: false, bytes: null, byteMismatch: false });
    const tokenId = "00000000-0000-4000-8000-000000000099";
    const result = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true, apiTokenId: tokenId });
    expect(result.links[0].execution?.evidenceBytes).toMatchObject({
      checked: 3, available: 2, unavailable: 1, byteMismatch: 1, truncated: false,
      admissionIntegrity: { matched: 0, mismatched: 0, unavailable: 0, notRecorded: 3, notCheckedBudget: 0, invalidBasis: 0 }
    });
    expect(storage.compareStoredDigest).not.toHaveBeenCalled();
    expect(storage.verify).toHaveBeenNthCalledWith(1, "evidence/0", 10);
    expect(storage.verify).toHaveBeenNthCalledWith(3, "evidence/2", null);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]).toEqual(query.mock.calls[1]);
    expect(query.mock.calls[0][1]).toEqual([PROJECT, USER, HISTORY, true, tokenId]);
    expect(query.mock.calls[0][0]).toContain("LIMIT 101");
    // Evidence verification does not establish a nomination assessment without a retained receipt.
    expect(result.summary).toBeNull();
    expect(JSON.stringify(result)).not.toContain("evidence/0");
    expect(JSON.stringify(result)).not.toContain("verified");
  });


  function admitted(row: Pick<ReturnType<typeof evidenceRead>, "evidence">, i: number, size = "10") {
    const evidence = row.evidence[i];
    evidence.automation_admission_sha256 = "a".repeat(64);
    evidence.file_size = size;
    evidence.storage_path = "executions/" + PROJECT + "/" + evidence.entity_id +
      "/00000000-0000-4000-8000-" + String(i).padStart(12, "0") + ".txt";
    return evidence;
  }

  it("reports digest comparisons independently of size, including historical and invalid bases", async () => {
    const { svc, query, storage } = setup();
    const row = { ...evidenceRead(6), review_receipt: { projectId: PROJECT, candidates: [{
      caseNodeId: JSON.stringify(["test_case", PROJECT, CASE])
    }] } };
    admitted(row, 0); admitted(row, 1); admitted(row, 2);
    admitted(row, 4).storage_path = "executions/foreign-project/" + row.evidence[4].entity_id + "/object.txt";
    admitted(row, 5, "0");
    query.mockImplementation(async () => ({ rows: [structuredClone(row)] }));
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    storage.compareStoredDigest.mockResolvedValueOnce("matched").mockResolvedValueOnce("mismatched").mockResolvedValueOnce("unavailable");
    const result = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true });
    expect(result.links[0].execution?.evidenceBytes).toMatchObject({
      checked: 6, available: 5, unavailable: 1, byteMismatch: 0,
      admissionIntegrity: { matched: 1, mismatched: 1, unavailable: 1, notRecorded: 1, notCheckedBudget: 0, invalidBasis: 2 }
    });
    expect(storage.verify).toHaveBeenCalledTimes(5);
    expect(storage.verify.mock.calls.map(call => call[0])).not.toContain(row.evidence[4].storage_path);
    expect(storage.compareStoredDigest).toHaveBeenCalledTimes(3);
    expect(storage.compareStoredDigest).toHaveBeenNthCalledWith(1, row.evidence[0].storage_path, 10, "a".repeat(64), expect.anything());
    expect(query.mock.calls[0][0]).toContain("att.automation_admission_sha256");
    expect(JSON.stringify(result)).not.toContain("a".repeat(64));
    expect(JSON.stringify(result)).not.toContain(row.evidence[0].storage_path);
    expect(result.summary).toMatchObject({ nominatedCaseCount: 1, selectedCaseCount: 1,
      coverageAssertion: "none", approvalAssertion: "none" });
  });

  it("preserves size checks but caps digest bytes and read count without treating budget omissions as matches", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead(20);
    admitted(row, 0, String(32 * 1024 * 1024 + 1));
    admitted(row, 1, String(25 * 1024 * 1024));
    admitted(row, 2, String(8 * 1024 * 1024));
    for (let i = 3; i < 20; i++) admitted(row, i, "1");
    query.mockImplementation(async () => ({ rows: [structuredClone(row)] }));
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    storage.compareStoredDigest.mockResolvedValue("matched");
    const result = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true });
    expect(storage.verify).toHaveBeenCalledTimes(20);
    expect(storage.compareStoredDigest).toHaveBeenCalledTimes(16);
    expect(result.links[0].execution?.evidenceBytes?.admissionIntegrity).toEqual({
      matched: 16, mismatched: 0, unavailable: 0, notRecorded: 0, notCheckedBudget: 4, invalidBasis: 0
    });
  });

  it.each(["size-check", "first-digest"] as const)(
    "dispatches no further evidence content reads when authority is withdrawn during %s", async (phase) => {
      const { svc, query, storage } = setup();
      const row = evidenceRead(2);
      admitted(row, 0); admitted(row, 1);
      let withdrawn = false;
      query.mockImplementation(async () => {
        const current = structuredClone(row);
        if (withdrawn) current.allowed = false;
        return { rows: [current] };
      });
      storage.verify.mockImplementation(async () => {
        if (phase === "size-check") withdrawn = true;
        return { available: true, bytes: 10, byteMismatch: false };
      });
      storage.compareStoredDigest.mockImplementation(async () => {
        if (phase === "first-digest") withdrawn = true;
        return "matched";
      });
      await expect(svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true }))
        .rejects.toMatchObject({ status: 404 });
      expect(storage.compareStoredDigest).toHaveBeenCalledTimes(phase === "size-check" ? 0 : 1);
      if (phase === "first-digest") {
        expect(storage.compareStoredDigest).toHaveBeenCalledWith(row.evidence[0].storage_path, 10,
          "a".repeat(64), expect.anything());
      }
      expect(row.links[0].execution).not.toHaveProperty("evidenceBytes");
    });

  it("does not dispatch a storage availability or digest probe to a foreign admitted object key", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead(2);
    admitted(row, 0); admitted(row, 1);
    row.evidence[1].storage_path = "executions/00000000-0000-4000-8000-000000000099/" +
      row.evidence[1].entity_id + "/00000000-0000-4000-8000-000000000001.txt";
    query.mockImplementation(async () => ({ rows: [structuredClone(row)] }));
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    storage.compareStoredDigest.mockResolvedValue("matched");
    const result = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true });
    expect(storage.verify.mock.calls.map(call => call[0])).toEqual([row.evidence[0].storage_path]);
    expect(storage.compareStoredDigest).toHaveBeenCalledTimes(1);
    expect(storage.compareStoredDigest).toHaveBeenCalledWith(row.evidence[0].storage_path, 10,
      "a".repeat(64), expect.anything());
    expect(result.links[0].execution?.evidenceBytes?.admissionIntegrity)
      .toMatchObject({ matched: 1, invalidBasis: 1 });
  });

  it("does not probe contradictory execution namespaces even without an admission digest", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead(5);
    for (let i = 0; i < 4; i++) admitted(row, i).automation_admission_sha256 = null;
    row.evidence[1].storage_path = row.evidence[1].storage_path.replace(PROJECT, RUN);
    row.evidence[2].storage_path = row.evidence[2].storage_path.replace(row.evidence[2].entity_id, CASE);
    row.evidence[3].storage_path = "executions/unknown";
    query.mockImplementation(async () => ({ rows: [structuredClone(row)] }));
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    const result = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true });
    expect(storage.verify.mock.calls.map(call => call[0])).toEqual([
      row.evidence[0].storage_path, row.evidence[4].storage_path
    ]);
    expect(storage.compareStoredDigest).not.toHaveBeenCalled();
    expect(result.links[0].execution?.evidenceBytes).toMatchObject({
      checked: 5, available: 2, unavailable: 3,
      admissionIntegrity: { matched: 0, notRecorded: 5, invalidBasis: 0 }
    });
  });

  it("withholds digest results when the exact native basis changes during the content read", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead(1);
    admitted(row, 0);
    const previous = structuredClone(row), current = structuredClone(row);
    current.evidence[0].automation_admission_sha256 = "b".repeat(64);
    query.mockResolvedValueOnce({ rows: [previous] })
      .mockResolvedValueOnce({ rows: [structuredClone(row)] })
      .mockResolvedValueOnce({ rows: [current] });
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    storage.compareStoredDigest.mockResolvedValue("matched");
    await expect(svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true }))
      .rejects.toMatchObject({status:409,response:{code:"EVIDENCE_BASIS_CHANGED"}});
    expect(storage.compareStoredDigest).toHaveBeenCalledTimes(1);
    expect(previous.links[0].execution).not.toHaveProperty("evidenceBytes");
  });

  it.each(["revoked", "membership-replaced", "attachment-replaced", "run-changed"])(
    "refuses %s evidence basis after storage I/O", async (change) => {
      const { svc, query, storage } = setup();
      // Both DB responses must use the same realm: Node's strict deep equality
      // distinguishes Jest-realm prototypes from native structuredClone prototypes.
      const row = structuredClone(evidenceRead(1)), current = structuredClone(row);
      if (change === "revoked") current.allowed = false;
      if (change === "membership-replaced") current.authority_basis[0] = "replacement";
      if (change === "attachment-replaced") current.evidence[0].storage_path = "different";
      if (change === "run-changed") current.links[0].runStatus = "Planning";
      query.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [current] });
      storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
      const authorityChanged = change === "revoked" || change === "membership-replaced";
      await expect(svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true })).rejects.toMatchObject(
        authorityChanged
          ? { status: 404, response: { error: "Committed change review not found" } }
          : { status: 409, response: { code: "EVIDENCE_BASIS_CHANGED" } }
      );
      expect(storage.verify).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(2);
      expect(row.links[0].execution).not.toHaveProperty("evidenceBytes");
      expect(current.links[0].execution).not.toHaveProperty("evidenceBytes");
    });

  it("checks at most 100 attachments and preserves the truncation sentinel", async () => {
    const { svc, query, storage } = setup();
    const row = evidenceRead(101);
    query.mockResolvedValueOnce({ rows: [structuredClone(row)] }).mockResolvedValueOnce({ rows: [structuredClone(row)] });
    storage.verify.mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
    const read = await svc.listForUser(USER, PROJECT, HISTORY, { verifyEvidenceBytes: true });
    expect(storage.verify).toHaveBeenCalledTimes(100);
    expect(read.links[0].execution?.evidenceBytes).toMatchObject({ checked: 100, truncated: true });
  });

  it("derives gap counts only after project-scoped committed receipt authorization", async () => {
    const { svc, query } = setup();
    query.mockResolvedValueOnce({ rows: [{
      allowed: true,
      review_receipt: { projectId: PROJECT, candidates: [{
        caseNodeId: JSON.stringify(["test_case", PROJECT, CASE])
      }], changed: { modifiedNodeIds: ["implementation:file"] } },
      links: [{
        runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
        runName: "QA run", runStatus: "Planning", caseStillInRun: true,
        execution: null
      }]
    }] });
    const response = await svc.listForUser(USER, PROJECT, HISTORY);
    expect(response.summary).toMatchObject({
      nominatedCaseCount: 1, selectedCaseCount: 1,
      withoutSubsequentResultCount: 1, withSubsequentResultCount: 0,
      coverageAssertion: "none", approvalAssertion: "none"
    });
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("AS review_receipt");
    expect(sql).toContain("JOIN allowed a ON a.id=h.project_id");
  });

  it("retains authorized native handoffs without claiming a gap assessment on contradictory receipt scope", async () => {
    const { svc, query } = setup();
    const link = { runId: RUN, caseId: CASE, linkedAt: "2026-11-15T00:00:00Z",
      runName: "QA history", runStatus: "Planning", caseStillInRun: true, execution: null };
    query.mockResolvedValueOnce({ rows: [{ allowed: true, links: [link],
      review_receipt: { projectId: "foreign-project", candidates: [{ caseNodeId: JSON.stringify(["test_case", PROJECT, CASE]) }] }
    }] });
    expect(await svc.listForUser(USER, PROJECT, HISTORY)).toEqual({ links: [link], summary: null });
  });

  it("never leaks foreign or uncommitted receipt associations to a caller", async () => {
    const { svc, query } = setup();
    query.mockResolvedValueOnce({ rows: [{ allowed: false, links: [] }] });
    await expect(svc.listForUser(USER, PROJECT, HISTORY))
      .rejects.toMatchObject({ status: 404 });
  });
});
