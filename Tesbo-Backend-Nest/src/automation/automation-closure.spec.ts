import { ConflictException, NotFoundException } from "@nestjs/common";
import { AutomationService } from "./automation.service";
import type { DatabaseService } from "../database/database.service";
import type { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import type { StorageService } from "../storage/storage.service";

describe("automation Run closure boundary", () => {
  const user = "11a6df91-7f69-4aa1-b999-568091409401";
  const project = "96b4c52b-66cb-4c41-bf57-86c1e5550888";
  const run = "b528478c-c26a-4a4c-af3b-13cb10e4f1f0";
  function setup(caseStillLive = true) {
    let closed = false;
    let results = 0;
    const query = jest.fn(async (sql: string, _params: unknown[] = []) => {
      if (sql.includes("FROM actors a")) return { rows: [{ id: user }] };
      if (sql.includes("FROM cycles WHERE id = $1 AND project_id") && !sql.includes("FOR UPDATE"))
        return { rows: [{ id: run, name: "CI", closed_at: closed ? "2026-10-21" : null }] };
      if (sql.includes("FROM cycles WHERE id = $1 AND project_id") && sql.includes("FOR UPDATE"))
        return { rows: [{ id: run, closed_at: closed ? "2026-10-21" : null }] };
      if (sql.includes("FROM testcases") && sql.includes("FOR SHARE"))
        return { rows: caseStillLive ? [{ id: user }] : [] };
      if (sql.includes("FROM testcases")) return { rows: [{ id: user, external_id: "CI-TC-1", title: "Case", status: "Approved", approval_current: true }] };
      if (sql.includes("COUNT(*)::int AS total")) return { rows: [{ total: results, passed: results, failed: 0, skipped: 0, blocked: 0, untested: 0 }] };
      if (sql.includes("UPDATE executions e SET")) { results++; return { rows: [{ id: user, status: "Passed", retry_count: 0 }] }; }
      if (sql.includes("UPDATE cycles SET status = 'Completed'")) closed = true;
      if (sql.includes("SELECT id, name, status, source, triggered_by")) return { rows: [{ id: run, status: "Completed", name: "CI" }] };
      return { rows: [] };
    });
    const transaction = jest.fn(async <T>(fn: (client: { query: typeof query }) => Promise<T>) => fn({ query }));
    const legacy = { requireProjectAccess: jest.fn().mockResolvedValue({}), requireCurrentProjectAuthority: jest.fn().mockResolvedValue({}), logProjectActivity: jest.fn() } as unknown as LegacyService;
    const svc = new AutomationService({ query, transaction } as unknown as DatabaseService, legacy, {} as PlanLimitsService, {} as StorageService);
    jest.spyOn(svc as unknown as { attachCases: (...args: unknown[]) => Promise<{ attached: number; unknown: string[] }> }, "attachCases")
      .mockResolvedValue({ attached: 0, unknown: [] });
    return { svc, query, authority: legacy.requireCurrentProjectAuthority as jest.Mock, getResults: () => results, getClosed: () => closed };
  }

  it("rejects result submission after closure without changing the execution", async () => {
    const { svc, getResults } = setup();
    await svc.closeRun(user, { kind: "human_session" }, project, run, { status: "completed" });
    await expect(svc.recordResult(user, { kind: "human_session" }, project, run, { caseId: "CI-TC-1", status: "pass", retryCount: 0 }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(getResults()).toBe(0);
  });

  it("commits a result before closure and returns idempotent close on replay", async () => {
    const { svc, getResults } = setup();
    await svc.recordResult(user, { kind: "human_session" }, project, run, { caseId: "CI-TC-1", status: "pass", retryCount: 0 });
    expect(getResults()).toBe(1);
    const first = await svc.closeRun(user, { kind: "human_session" }, project, run, { status: "completed", summary: { passed: 1 } });
    expect(first.alreadyClosed).toBe(false);
    const duplicate = await svc.closeRun(user, { kind: "human_session" }, project, run, { status: "completed" });
    expect(duplicate.alreadyClosed).toBe(true);
    expect(getResults()).toBe(1);
  });

  it("rechecks current authority before attaching or recording results", async () => {
    const { svc, query, authority, getResults } = setup();
    authority.mockRejectedValueOnce(new Error("authority lost"));
    await expect(svc.recordResult(user, { kind: "human_session" }, project, run, { caseId: "CI-TC-1", status: "pass", retryCount: 0 }))
      .rejects.toThrow("authority lost");
    expect(authority).toHaveBeenCalledTimes(1);
    const lockCall = query.mock.calls.findIndex(([sql]) => sql.includes("FOR UPDATE") && sql.includes("FROM cycles"));
    expect(lockCall).toBeGreaterThanOrEqual(0);
    expect(query.mock.invocationCallOrder[lockCall]).toBeLessThan(authority.mock.invocationCallOrder[0]);
    expect(getResults()).toBe(0);
    expect((svc as unknown as { attachCases: jest.Mock }).attachCases).not.toHaveBeenCalled();
  });

  it("pins the exact live case after current authority and refuses a lost case before attachment or mutation", async () => {
    const { svc, query, authority, getResults } = setup(false);
    await expect(svc.recordResult(user, { kind: "human_session" }, project, run, { caseId: "CI-TC-1", status: "pass", retryCount: 0 }))
      .rejects.toBeInstanceOf(NotFoundException);
    const index = query.mock.calls.findIndex(([sql]) => sql.includes("FROM testcases") && sql.includes("FOR SHARE"));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(query.mock.calls[index][1]).toEqual([user, project, "CI-TC-1"]);
    expect(query.mock.invocationCallOrder[index]).toBeGreaterThan(authority.mock.invocationCallOrder[0]);
    expect((svc as unknown as { attachCases: jest.Mock }).attachCases).not.toHaveBeenCalled();
    expect(getResults()).toBe(0);
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE cycles SET last_result_at"))).toBe(false);
  });

  it.each([false, true])("rechecks current human authority before close or replay (already closed: %s)", async alreadyClosed => {
    const { svc, query, authority, getClosed } = setup();
    if (alreadyClosed) await svc.closeRun(user, { kind: "human_session" }, project, run, {});
    authority.mockClear();
    query.mockClear();
    authority.mockRejectedValueOnce(new Error("authority lost"));
    await expect(svc.closeRun(user, { kind: "human_session" }, project, run, {})).rejects.toThrow("authority lost");
    expect(getClosed()).toBe(alreadyClosed);
    expect(authority).toHaveBeenCalledTimes(1);
    const lockCall = query.mock.calls.findIndex(([sql]) => sql.includes("FOR UPDATE") && sql.includes("FROM cycles"));
    expect(lockCall).toBeGreaterThanOrEqual(0);
    expect(query.mock.invocationCallOrder[lockCall]).toBeLessThan(authority.mock.invocationCallOrder[0]);
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE cycles SET status = 'Completed'") ||
      sql.includes("SELECT id, name, status, source, triggered_by") || sql.includes("COUNT(*)::int AS total"))).toBe(false);
  });

  it("uses the same locked cycle query in both transaction paths", async () => {
    const { svc, query } = setup();
    await svc.recordResult(user, { kind: "human_session" }, project, run, { caseId: "CI-TC-1", status: "pass", retryCount: 0 });
    await svc.closeRun(user, { kind: "human_session" }, project, run, {});
    expect(query.mock.calls.filter(([sql]) => sql.includes("FOR UPDATE") && sql.includes("FROM cycles"))).toHaveLength(2);
  });
});
