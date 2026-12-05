import { Client } from "pg";
import type { PoolClient } from "pg";
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "crypto";
import type { DatabaseService } from "../database/database.service";
import type { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import type { StorageService } from "../storage/storage.service";
import { AutomationService } from "./automation.service";

const url = process.env.DATABASE_URL ?? "";
const enabled = /\/tesbo_ci(?:\?|$)/.test(url);

(enabled ? describe : describe.skip)("automation retry ordering — real PostgreSQL", () => {
  let db: Client;
  const actor = "11a6df91-7f69-4aa1-b999-568091409401";
  let projectId: string;
  let runId: string;
  let caseId: string;
  let executionId: string;

  beforeAll(async () => {
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query("BEGIN");
    await db.query(
      "INSERT INTO users (id, email, name) VALUES ($1, 'ci-automation-retry@tesbo.invalid', 'Automation CI')",
      [actor]
    );
    const org = await db.query<{ id: string }>(
      "INSERT INTO organizations (name, slug) VALUES ('Retry CI', 'automation-retry-ci') RETURNING id"
    );
    const proj = await db.query<{ id: string }>(
      "INSERT INTO projects (organization_id, key, name) VALUES ($1, 'RTCI', 'Retry CI') RETURNING id",
      [org.rows[0].id]
    );
    projectId = proj.rows[0].id;
    const tc = await db.query<{ id: string }>(
      "INSERT INTO testcases (project_id, external_id, title) VALUES ($1, 'RTCI-TC-1', 'Retry ordering') RETURNING id",
      [projectId]
    );
    caseId = tc.rows[0].id;
    const run = await db.query<{ id: string }>(
      "INSERT INTO cycles (project_id, name, source, status) VALUES ($1, 'Retry ordering', 'automation', 'In Progress') RETURNING id",
      [projectId]
    );
    runId = run.rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1, $2, 'Retry ordering', 1) RETURNING id",
      [runId, caseId]
    );
    const execution = await db.query<{ id: string }>(
      "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id",
      [item.rows[0].id]
    );
    executionId = execution.rows[0].id;
  });

  afterAll(async () => {
    if (db) {
      try { await db.query("ROLLBACK"); } finally { await db.end(); }
    }
  });

  function makeService(afterQuery?: (sql: string) => Promise<void>) {
    const legacy = { requireProjectAccess: async () => ({}), requireCurrentProjectAuthority: async () => ({}) } as unknown as LegacyService;
    const query = async (sql: string, args?: unknown[]) => {
      const result = await db.query(sql, args);
      await afterQuery?.(sql);
      return result;
    };
    const svc = new AutomationService(
      { query, transaction: async <T>(fn: (client: PoolClient) => Promise<T>) => fn({query} as unknown as PoolClient)
      } as unknown as DatabaseService,
      legacy,
      {} as PlanLimitsService,
      {} as StorageService
    );
    jest.spyOn(svc as unknown as { attachCases: (...args: unknown[]) => Promise<{ attached: number; unknown: string[] }> }, "attachCases")
      .mockResolvedValue({ attached: 0, unknown: [] });
    return svc;
  }

  it("refuses late failed retry and preserves persisted newer Passed row", async () => {
    const svc = makeService();
    await svc.recordResult(actor, { kind: "human_session" }, projectId, runId, { caseId: "RTCI-TC-1", status: "pass", retryCount: 2, durationMs: 123 });
    await expect(svc.recordResult(actor, { kind: "human_session" }, projectId, runId, { caseId: "RTCI-TC-1", status: "fail", retryCount: 1 }))
      .rejects.toBeInstanceOf(ConflictException);
    await svc.recordResult(actor, { kind: "human_session" }, projectId, runId, { caseId: "RTCI-TC-1", status: "pass", retryCount: 2, durationMs: 123 });
    const r = await db.query<{ status: string; retry_count: number; duration_ms: number }>(
      "SELECT status, retry_count, duration_ms FROM executions WHERE id = $1",
      [executionId]
    );
    expect(r.rows[0]).toMatchObject({ status: "Passed", retry_count: 2, duration_ms: 123 });
  });
  it("preserves the retry watermark after manual Untested reset", async () => {
    await db.query(
      "UPDATE executions SET status = 'Untested' WHERE id = $1",
      [executionId]
    );
    await expect(makeService().recordResult(actor, { kind: "human_session" }, projectId, runId, {
      caseId: "RTCI-TC-1", status: "fail", retryCount: 1
    })).rejects.toBeInstanceOf(ConflictException);
    const row = await db.query<{ status: string; retry_count: number }>(
      "SELECT status, retry_count FROM executions WHERE id = $1", [executionId]
    );
    expect(row.rows[0]).toMatchObject({ status: "Untested", retry_count: 2 });
  });


  it("reads a coherent native result snapshot even when a retry changes the stored result at the statement boundary", async () => {
    await db.query("SAVEPOINT coherent_read");
    try {
      const freshRun = (await db.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Coherent read','automation','In Progress') RETURNING id",[projectId])).rows[0].id;
      const item = (await db.query<{id:string}>("INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Coherent read',1) RETURNING id",[freshRun,caseId])).rows[0].id;
      const freshExecution = (await db.query<{id:string}>("INSERT INTO executions (cycle_item_id,status,retry_count) VALUES ($1,'Failed',0) RETURNING id",[item])).rows[0].id;
      let transitions=0;
      const svc = makeService(async sql => {
        if (!sql.includes("COUNT(*)::int AS total")) return;
        expect(transitions++).toBe(0);
        const changed = await db.query("UPDATE executions SET status='Passed', retry_count=1 WHERE id=$1 AND status='Failed' AND retry_count=0 RETURNING id", [freshExecution]);
        expect(changed.rows).toEqual([{id:freshExecution}]);
      });
      const detail = await svc.getRun(actor, {kind:"human_session"}, projectId, freshRun);
      expect(transitions).toBe(1);
      expect(detail.runId).toBe(freshRun);
      expect(detail.summary).toMatchObject({total:1,failed:1,passed:0});
      expect(detail.results).toHaveLength(1);
      expect(detail.results[0]).toMatchObject({executionId:freshExecution,status:"Failed",retryCount:0});
      const persisted = (await db.query("SELECT status,retry_count FROM executions WHERE id=$1",[freshExecution])).rows;
      expect(persisted).toEqual([{status:"Passed",retry_count:1}]);
      const latest=await makeService().getRun(actor,{kind:"human_session"},projectId,freshRun);
      expect(latest.summary).toMatchObject({total:1,failed:0,passed:1});
      expect(latest.results[0]).toMatchObject({executionId:freshExecution,status:"Passed",retryCount:1});
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT coherent_read");
      await db.query("RELEASE SAVEPOINT coherent_read");
    }
  });

  it("uses the exact current native read token and preserves live empty vs missing or deleted run", async () => {
    await db.query("SAVEPOINT read_authority");
    try {
      const token = (await db.query<{id:string}>(
        "INSERT INTO api_tokens (user_id,project_id,name,token_hash,scopes) VALUES ($1,$2,'Synthetic read', $3,'read') RETURNING id",
        [actor,projectId,createHash("sha256").update(randomUUID()).digest("hex")]
      )).rows[0];
      const principal={kind:"api_token" as const,tokenId:token.id};
      const svc=makeService();
      const readable=await svc.getRun(actor,principal,projectId,runId);
      expect(readable.runId).toBe(runId);
      expect(readable.results).toHaveLength(1);
      await db.query("UPDATE api_tokens SET scopes='write' WHERE id=$1",[token.id]);
      await expect(svc.getRun(actor,principal,projectId,runId)).rejects.toBeInstanceOf(ForbiddenException);
      await db.query("UPDATE api_tokens SET scopes='read' WHERE id=$1",[token.id]);
      expect((await svc.getRun(actor,principal,projectId,runId)).results).toEqual(readable.results);
      await db.query("DELETE FROM api_tokens WHERE id=$1",[token.id]);
      await expect(svc.getRun(actor,principal,projectId,runId)).rejects.toBeInstanceOf(ForbiddenException);
      const empty=(await db.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Empty read','automation','In Progress') RETURNING id",[projectId])).rows[0];
      const human={kind:"human_session" as const};
      const emptyRead=await svc.getRun(actor,human,projectId,empty.id);
      expect(emptyRead).toMatchObject({runId:empty.id,summary:{total:0,passed:0,failed:0,skipped:0,blocked:0,untested:0},results:[]});
      await expect(svc.getRun(actor,human,randomUUID(),runId)).rejects.toBeInstanceOf(NotFoundException);
      await db.query("UPDATE cycles SET deleted_at=now() WHERE id=$1",[runId]);
      expect((await db.query("SELECT id FROM executions WHERE id=$1",[executionId])).rows).toEqual([{id:executionId}]);
      await expect(svc.getRun(actor,human,projectId,runId)).rejects.toBeInstanceOf(NotFoundException);
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT read_authority");
      await db.query("RELEASE SAVEPOINT read_authority");
    }
  });

});
