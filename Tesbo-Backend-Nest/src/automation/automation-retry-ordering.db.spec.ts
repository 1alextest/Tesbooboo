import { Client, Pool } from "pg";
import type { PoolClient } from "pg";
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "crypto";
import { DatabaseService } from "../database/database.service";
import { ApiTokenService } from "../auth/api-token.service";
import { makeLegacy } from "../legacy/test-helpers/legacy-service.fixture";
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

  it("keeps committed cross-session retry observations coherent and fences a read token changed while waiting", async () => {
    // The original suite's fixture is uncommitted. Use a separate committed synthetic
    // subject so an independent writer and the real authority owner can observe it.
    const uid = randomUUID();
    const suffix = uid.slice(0, 6);
    const setup = new Client({ connectionString: url, statement_timeout: 5000, lock_timeout: 4000 });
    const pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 2000, statement_timeout: 5000, lock_timeout: 4000 });
    const database = new DatabaseService(pool);
    const tokens = new ApiTokenService(database);
    const legacy = makeLegacy(database, { apiTokens: tokens });
    const service = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
    let org: string | undefined, project: string | undefined, testcase: string | undefined;
    let run: string | undefined, item: string | undefined, execution: string | undefined;
    const issued: string[] = [];
    await setup.connect();
    try {
      await setup.query("INSERT INTO users (id,email,name) VALUES ($1,$2,'Read snapshot CI')", [uid, `read-snapshot-${uid}@tesbo.invalid`]);
      org = (await setup.query<{id:string}>("INSERT INTO organizations (name,slug) VALUES ('Read snapshot CI',$1) RETURNING id", [`read-snapshot-${uid}`])).rows[0].id;
      project = (await setup.query<{id:string}>("INSERT INTO projects (organization_id,key,name) VALUES ($1,$2,'Read snapshot CI') RETURNING id", [org,`RDS${suffix.toUpperCase()}`])).rows[0].id;
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [org,uid]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [project,uid]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [org,uid]);
      testcase = (await setup.query<{id:string}>("INSERT INTO testcases (project_id,external_id,title) VALUES ($1,$2,'Read snapshot case') RETURNING id", [project,`RDS${suffix}-TC-1`])).rows[0].id;
      run = (await setup.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Read snapshot run','automation','In Progress') RETURNING id", [project])).rows[0].id;
      item = (await setup.query<{id:string}>("INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Read snapshot case',1) RETURNING id", [run,testcase])).rows[0].id;
      execution = (await setup.query<{id:string}>("INSERT INTO executions (cycle_item_id,status,retry_count) VALUES ($1,'Failed',0) RETURNING id", [item])).rows[0].id;
      const original = await tokens.issueToken(uid, project, "Snapshot read original", ["read"]);
      issued.push(original.id);
      const successor = await tokens.issueToken(uid, project, "Snapshot read successor", ["read"]);
      issued.push(successor.id);
      const principal = (tokenId: string) => ({kind:"api_token" as const,tokenId});
      const writerPid = (await setup.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const before = await service.getRun(uid,principal(original.id),project,run);
      expect(before).toMatchObject({runId:run,summary:{total:1,failed:1,passed:0}});
      expect(before.results).toHaveLength(1);
      expect(before.results[0]).toMatchObject({executionId:execution,status:"Failed",retryCount:0});

      let crossings = 0;
      // Arm the seam before invocation. The real native SELECT finishes on the
      // reader transaction; the independent writer commits before it can return.
      const gated = {
        query: database.query.bind(database),
        transaction: <T>(fn: (client: PoolClient) => Promise<T>) => database.transaction(async reader => {
          const readerPid = (await reader.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          expect(readerPid).not.toBe(writerPid);
          const query = async (sql: string, args?: unknown[]) => {
            const result = await reader.query(sql,args);
            if (sql.includes("COUNT(*)::int AS total")) {
              expect(crossings++).toBe(0);
              const changed = await setup.query("UPDATE executions SET status='Passed',retry_count=1 WHERE id=$1 AND status='Failed' AND retry_count=0 RETURNING id", [execution]);
              expect(changed.rows).toEqual([{id:execution}]);
              expect((await setup.query("SELECT status,retry_count FROM executions WHERE id=$1",[execution])).rows).toEqual([{status:"Passed",retry_count:1}]);
            }
            return result;
          };
          return fn({query} as unknown as PoolClient);
        })
      } as unknown as DatabaseService;
      const gatedService = new AutomationService(gated,legacy,{} as PlanLimitsService,{} as StorageService);
      const captured = await gatedService.getRun(uid,principal(original.id),project,run);
      expect(crossings).toBe(1);
      expect(captured).toEqual(before);
      const latest = await service.getRun(uid,principal(successor.id),project,run);
      expect(latest.summary).toMatchObject({total:1,failed:0,passed:1});
      expect(latest.results).toHaveLength(1);
      expect(latest.results[0]).toMatchObject({executionId:execution,status:"Passed",retryCount:1});

      // Two independently issued credentials, distinct adverse mutations, the
      // same exact held read phase, and a permitted unchanged successor.
      const revoked = await tokens.issueToken(uid,project,"Snapshot read revoked",["read"]);
      issued.push(revoked.id);
      for (const control of [
        {id:original.id,sql:"UPDATE api_tokens SET scopes='write' WHERE id=$1 RETURNING id"},
        {id:revoked.id,sql:"DELETE FROM api_tokens WHERE id=$1 RETURNING id"}
      ]) {
        const holder = await pool.connect();
        let held = false;
        let pending: Promise<unknown> | undefined;
        try {
          await holder.query("BEGIN");
          held = true;
          expect((await holder.query("SELECT id FROM api_tokens WHERE id=$1 AND scopes='read' FOR UPDATE",[control.id])).rows).toEqual([{id:control.id}]);
          const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const attempt = service.getRun(uid,principal(control.id),project,run);
          pending = attempt;
          void attempt.catch(() => undefined);
          const deadline = Date.now()+2500;
          let observed = false;
          while (Date.now()<deadline) {
            const waiting = await setup.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT t.scopes, t.project_membership_id%'", [blocker]);
            if (waiting.rowCount===1) { observed=true; break; }
            await new Promise(resolve=>setTimeout(resolve,20));
          }
          expect(observed).toBe(true);
          expect((await holder.query(control.sql,[control.id])).rows).toEqual([{id:control.id}]);
          await holder.query("COMMIT");
          held = false;
          await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
          expect(await service.getRun(uid,principal(successor.id),project,run)).toEqual(latest);
        } finally {
          try { if (held) await holder.query("ROLLBACK"); } finally { holder.release(); }
          await pending?.catch(()=>undefined);
        }
      }
      expect((await setup.query("SELECT status,retry_count FROM executions WHERE id=$1",[execution])).rows).toEqual([{status:"Passed",retry_count:1}]);
    } finally {
      try {
        if (project) for (const id of issued) await tokens.revokeToken(project,id);
        if (execution) await setup.query("DELETE FROM executions WHERE id=$1",[execution]);
        if (item) await setup.query("DELETE FROM cycle_items WHERE id=$1",[item]);
        if (run) await setup.query("DELETE FROM cycles WHERE id=$1",[run]);
        if (testcase) await setup.query("DELETE FROM testcases WHERE id=$1",[testcase]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[uid]);
        if (project) {
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[project,uid]);
          await setup.query("DELETE FROM projects WHERE id=$1",[project]);
        }
        if (org) {
          await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,uid]);
          await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
        }
        await setup.query("DELETE FROM users WHERE id=$1",[uid]);
      } finally {
        try { await setup.end(); } finally { await pool.end(); }
      }
    }
  }, 30000);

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
