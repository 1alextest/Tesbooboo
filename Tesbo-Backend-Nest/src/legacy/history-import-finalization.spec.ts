import { BadRequestException, ConflictException } from "@nestjs/common";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";
import type { DatabaseService } from "../database/database.service";

describe("historical imports respect finalized automation runs", () => {
  const user = "11a6df91-7f69-4aa1-b999-568091409401";
  const project = "96b4c52b-66cb-4c41-bf57-86c1e5550888";
  const run = "b528478c-c26a-4a4c-af3b-13cb10e4f1f0";

  const expectNoWrites = (query: jest.Mock) => {
    // Importer reads are direct SELECTs; writes include WITH ... UPDATE executions.
    // Match the leading command, not keywords in a locking clause (FOR UPDATE),
    // identifier, or selected value. Treat WITH as potentially mutating, and fail
    // closed on unknown shapes rather than pretending this is a general SQL parser.
    const commands = query.mock.calls.map(([sql]) => /^\s*([a-z]+)\b/i.exec(sql)?.[1].toUpperCase());
    for (const command of commands) {
      expect(command).toMatch(/^(?:SELECT|WITH|INSERT|UPDATE|DELETE|TRUNCATE|MERGE)$/);
    }
    expect(commands.filter((command) => command !== "SELECT")).toEqual([]);
  };

  it.each([
    "UPDATE cycles SET status = 'Failed' WHERE id = $1",
    "  update cycles\nSET status = 'Failed' WHERE id = $1",
    "INSERT INTO executions (cycle_item_id) VALUES ($1)",
    "INSERT INTO executions (cycle_item_id) VALUES ($1) ON CONFLICT DO NOTHING",
    "DELETE FROM executions WHERE id = $1",
    "WITH input AS (SELECT $1::uuid AS id), target AS (SELECT id FROM input) UPDATE executions SET status = 'Failed' FROM target WHERE executions.id = target.id",
    "WITH changed AS (UPDATE cycles SET status = 'Failed' RETURNING id) SELECT id FROM changed",
    "TRUNCATE TABLE executions",
    "MERGE INTO executions USING imported ON executions.id = imported.id WHEN MATCHED THEN DELETE"
  ])("detects attempted SQL writes: %s", (sql) => {
    const query = jest.fn();
    query(sql);
    expect(() => expectNoWrites(query)).toThrow();
  });

  it.each([
    "SELECT id FROM cycles WHERE id = $1",
    "SELECT status, name, external_id, owner_id, source, closed_at FROM cycles WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
    "\n select id FROM cycles WHERE id = $1 for no key update",
    "SELECT 'UPDATE' AS command FROM cycles"
  ])("allows non-mutating reads: %s", (sql) => {
    const query = jest.fn();
    query(sql);
    expect(() => expectNoWrites(query)).not.toThrow();
  });

  it("does not silently accept unsupported SQL command structures", () => {
    const query = jest.fn();
    query("CALL update_run_history($1)");
    expect(() => expectNoWrites(query)).toThrow();
  });

  const setup = (source: string, closed: boolean, snapshots: Record<string, unknown>[] = []) => {
    const query = jest.fn(async (sql: string, _values?: unknown[]) => {
      if (sql.includes("FROM cycles WHERE id = $1") && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: run, source, closed_at: closed ? new Date() : null }] };
      }
      if (sql.includes("UPDATE cycles SET")) return { rows: [], rowCount: 1 };
      if (sql.includes("AS snapshot_changed")) return { rows: snapshots, rowCount: snapshots.length };
      return { rows: [], rowCount: 0 };
    });
    const transaction = jest.fn(async <T>(fn: (client: { query: typeof query }) => Promise<T>) => fn({ query }));
    const svc = makeLegacy({ query, transaction } as unknown as DatabaseService);
    jest.spyOn(svc as unknown as { requireCycleAccess: (...args: unknown[]) => Promise<string> }, "requireCycleAccess")
      .mockResolvedValue(project);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ caller_role: "owner" } as never);
    jest.spyOn(svc, "requireCurrentProjectAuthority").mockResolvedValue({ caller_role: "owner" } as never);
    jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    return { svc, query, transaction };
  };

  it("rejects a history import after an automated run has closed, with no mutation", async () => {
    const { svc, query, transaction } = setup("automation", true);
    await expect(svc.importRunHistory(user, run, { run: { status: "In Progress" } }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(transaction).toHaveBeenCalledTimes(1);
    expectNoWrites(query);
  });

  it("rejects injecting closedAt through the history import of an open automated run", async () => {
    const { svc, query } = setup("automation", false);
    await expect(svc.importRunHistory(user, run, {
      run: { closedAt: "2026-10-22T12:00:00Z" }
    })).rejects.toBeInstanceOf(ConflictException);
    expectNoWrites(query);
  });

  it("preserves authorized historical import for manual runs", async () => {
    const { svc, query } = setup("manual", true);
    const result = await svc.importRunHistory(user, run, { run: { status: "Completed" } });
    expect(result.runFields).toEqual(["status"]);
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE cycles SET"))).toBe(true);
  });

  const testcaseId = "55555555-5555-4555-8555-555555555555";
  const otherCaseId = "66666666-6666-4666-8666-666666666666";

  const untouched = { status: "Untested", executed_at: null, retry_count: 0, reported_by: "human" };
  const changedSnapshot = (overrides: Record<string, unknown> = {}) => ({
    testcase_id: testcaseId, snapshot_changed: true, run_dispatched: false,
    result: untouched, has_evidence: false, has_bug_link: false, ...overrides
  });

  it.each([
    ["passed result", { result: { ...untouched, status: "Passed" } }],
    ["reset result", { result: { ...untouched, executed_at: "2026-12-01T10:00:00Z" } }],
    ["prior result history", { result: { ...untouched, history: [{ status: "Failed" }] } }],
    ["step observation", { result: { ...untouched, step_results: [{ position: 1, status: "Passed" }] } }],
    ["retry watermark", { result: { ...untouched, retry_count: 1 } }],
    ["automation report", { result: { ...untouched, reported_by: "automation" } }],
    ["recorded zero duration", { result: { ...untouched, duration_ms: 0 } }],
    ["result note", { result: { ...untouched, actual_result: "Observed A" } }],
    ["retained attachment", { has_evidence: true }],
    ["retained defect occurrence", { has_bug_link: true }],
    ["started or dispatched run", { run_dispatched: true }]
  ])("refuses changed snapshots with %s before any import writes", async (_label, overrides) => {
    const { svc, query } = setup("manual", false, [changedSnapshot(overrides as Record<string, unknown>)]);
    await expect(svc.importRunHistory(user, run, {
      refreshSnapshots: true, run: { tags: ["must not persist"] },
      results: [{ testcaseId, status: "Untested", history: null, stepResults: null, executedAt: null }]
    })).rejects.toMatchObject({ status: 409, response: { code: "RUN_SNAPSHOT_IMMUTABLE" } });
    expectNoWrites(query);
    expect(svc.logProjectActivity).not.toHaveBeenCalled();
  });

  it.each([
    { status: "Passed" }, { executedAt: "2026-12-01T10:00:00Z" }, { durationMs: 0 },
    { actualResult: "Imported A" }, { errorMessage: "A failed" }, { reportedBy: "automation" },
    { history: [{ status: "Failed" }] }, { stepResults: [{ position: 1, status: "Passed" }] }
  ])("refuses a changed snapshot alongside an incoming observation %j", async (observation) => {
    const { svc, query } = setup("manual", false, [changedSnapshot()]);
    await expect(svc.importRunHistory(user, run, {
      refreshSnapshots: true, run: { tags: ["must not persist"] }, results: [{ testcaseId, ...observation }]
    })).rejects.toMatchObject({ status: 409, response: { code: "RUN_SNAPSHOT_IMMUTABLE" } });
    expectNoWrites(query);
  });

  it("retains no-op refresh and result-only migration without claiming a new tested definition", async () => {
    const same = setup("manual", false, [changedSnapshot({ snapshot_changed: false, result: { ...untouched, status: "Passed" } })]);
    await expect(same.svc.importRunHistory(user, run, { refreshSnapshots: true })).resolves.toBeDefined();
    const migration = setup("manual", false, [changedSnapshot({ result: { ...untouched, status: "Passed" } })]);
    await expect(migration.svc.importRunHistory(user, run, { results: [{ testcaseId, actualResult: "legacy correction" }] })).resolves.toBeDefined();
    expect(migration.query.mock.calls.some(([sql]) => sql.includes("AS snapshot_changed"))).toBe(false);
  });

  it("keeps an untouched pending run bound to its original definition", async () => {
    const { svc } = setup("manual", false, [changedSnapshot({ result: { ...untouched, history: [], step_results: [] } })]);
    await expect(svc.importRunHistory(user, run, { refreshSnapshots: true })).rejects.toMatchObject({ status: 409, response: { code: "RUN_SNAPSHOT_IMMUTABLE" } });
  });
  const nul = "before\u0000after";
  const invalidText = [
    { label: "results[1].actualResult", result: { actualResult: nul } },
    { label: "results[1].errorMessage", result: { errorMessage: nul } },
    { label: "results[1].errorStack", result: { errorStack: nul } },
    { label: "results[1].stepResults[0].comment", result: { stepResults: [{ position: 1, status: "Failed", comment: nul }] } },
    { label: "results[1].history[0].comment", result: { history: [{ status: "Passed", comment: nul }] } },
    { label: "results[1].history[0].errorStack", result: { history: [{ status: "Passed", errorStack: nul }] } }
  ];

  it.each(invalidText)("rejects U+0000 in $label before any transaction or writes", async ({ label, result }) => {
    const { svc, query, transaction } = setup("manual", false);
    await expect(svc.importRunHistory(user, run, {
      run: { tags: ["Must not persist"], timeSpentMs: 321 },
      results: [{ testcaseId, status: "Passed" }, { testcaseId: otherCaseId, ...result }],
      refreshSnapshots: true
    })).rejects.toMatchObject({ response: { error: `${label} must not contain U+0000` } });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(svc.logProjectActivity).not.toHaveBeenCalled();
  });

  it("rejects U+0000 in run tags before any transaction or writes", async () => {
    const { svc, query, transaction } = setup("manual", false);
    await expect(svc.importRunHistory(user, run, { run: { tags: ["valid", nul] } }))
      .rejects.toMatchObject({ response: { error: "run.tags[1] must not contain U+0000" } });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(svc.logProjectActivity).not.toHaveBeenCalled();
  });

  it("preserves valid Unicode, literal escape text, nulls and the historical text-length boundary", async () => {
    const { svc, query } = setup("manual", true);
    const text = "日本語 café 😀\n\t literal \\u0000";
    const maxText = "x".repeat(1_000_000);
    await svc.importRunHistory(user, run, {
      run: { tags: ["  Smoke 😀  ", "SMOKE 😀"] },
      results: [{
        testcaseId, actualResult: text, errorMessage: null, errorStack: maxText,
        stepResults: [{ position: 1, status: "Passed", comment: text }],
        history: [{ status: "Passed", comment: text, errorStack: null }]
      }]
    });
    const resultWrite = query.mock.calls.find(([sql]) => sql.includes("UPDATE executions e SET"));
    expect(JSON.parse(String(resultWrite?.[1]?.[1]))[0]).toEqual({
      testcaseId, actualResult: text, errorMessage: null, errorStack: maxText,
      stepResults: [{ position: 1, status: "Passed", comment: text }],
      history: [{ status: "Passed", comment: text, errorStack: null }]
    });
    const runWrite = query.mock.calls.find(([sql]) => sql.includes("UPDATE cycles SET"));
    expect(runWrite?.[1]?.[1]).toEqual(["Smoke 😀"]);
    const tooLong = setup("manual", false);
    await expect(tooLong.svc.importRunHistory(user, run, { results: [{ testcaseId, actualResult: `${maxText}x` }] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tooLong.transaction).not.toHaveBeenCalled();
  });
});
