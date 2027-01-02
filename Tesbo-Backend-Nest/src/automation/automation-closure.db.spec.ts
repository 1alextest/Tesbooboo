import { Client, Pool } from "pg";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { AutomationService, type AutomationEvidencePrincipal } from "./automation.service";
import { ApiTokenService } from "../auth/api-token.service";
import { DatabaseService } from "../database/database.service";
import { makeLegacy } from "../legacy/test-helpers/legacy-service.fixture";
import type { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import { StorageService } from "../storage/storage.service";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const url = process.env.DATABASE_URL ?? "";
const enabled = /\/tesbo_ci(?:\?|$)/.test(url);

(enabled ? describe : describe.skip)("automation Run closure — migrated PostgreSQL", () => {
  let setup: Client;
  let pool: Pool;
  let svc: AutomationService;
  let projectId: string;
  let runId: string;
  let executionId: string;
  let orgId: string;
  let caseId: string;
  // This suite exercises real append-only audit writes. Never share an identity
  // with neighboring suites whose cleanup depends on deleting their own actor.
  const userId = randomUUID();

  beforeAll(async () => {
    setup = new Client({ connectionString: url });
    pool = new Pool({ connectionString: url, max: 4 });
    await setup.connect();
    await setup.query("INSERT INTO users (id, email, name) VALUES ($1, $2, 'Automation closure')", [userId, `ci-run-closure-${userId}@tesbo.invalid`]);
    const org = await setup.query<{ id: string }>("INSERT INTO organizations (name, slug) VALUES ('Closure CI', $1) RETURNING id", [`close-ci-${userId}`]);
    orgId = org.rows[0].id;
    const project = await setup.query<{ id: string }>("INSERT INTO projects (organization_id, key, name) VALUES ($1, 'CLCI', 'Closure CI') RETURNING id", [orgId]);
    projectId = project.rows[0].id;
    const testcase = await setup.query<{ id: string }>("INSERT INTO testcases (project_id, external_id, title) VALUES ($1, 'CLCI-TC-1', 'Closure case') RETURNING id", [projectId]);
    caseId = testcase.rows[0].id;
    const run = await setup.query<{ id: string }>("INSERT INTO cycles (project_id, name, source, status) VALUES ($1, 'Closure CI run', 'automation', 'In Progress') RETURNING id", [projectId]);
    runId = run.rows[0].id;
    const item = await setup.query<{ id: string }>(
      "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1, $2, 'Closure case', 1) RETURNING id", [runId, caseId]
    );
    const execution = await setup.query<{ id: string }>("INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id", [item.rows[0].id]);
    executionId = execution.rows[0].id;
    const legacy = { requireProjectAccess: async () => ({}), requireCurrentProjectAuthority: async () => ({}), logProjectActivity: async () => undefined } as unknown as LegacyService;
    svc = new AutomationService(new DatabaseService(pool), legacy, {} as PlanLimitsService, {} as StorageService);
  });

  afterAll(async () => {
    if (setup) {
      try {
        if (runId) {
          await setup.query("DELETE FROM executions WHERE id = $1", [executionId]);
          await setup.query("DELETE FROM cycle_items WHERE cycle_id = $1", [runId]);
          await setup.query("DELETE FROM cycles WHERE id = $1", [runId]);
        }
        if (caseId) await setup.query("DELETE FROM testcases WHERE id = $1", [caseId]);
        // V15/V61/V69 use ON DELETE SET NULL on audit references; V62
        // correctly rejects that implicit UPDATE. Retain only the synthetic
        // parents when audit evidence exists, until disposable tesbo_ci teardown.
        // Do not mutate audit history or weaken the production trigger.
        const audit = await setup.query(
          "SELECT id FROM audit_logs WHERE project_id = $1 OR organization_id = $2 OR actor_id = $3 LIMIT 1",
          [projectId ?? null, orgId ?? null, userId]
        );
        if (!audit.rowCount) {
          if (projectId) await setup.query("DELETE FROM projects WHERE id = $1", [projectId]);
          if (orgId) await setup.query("DELETE FROM organizations WHERE id = $1", [orgId]);
          await setup.query("DELETE FROM users WHERE id = $1", [userId]);
        }
      } finally {
        await setup.end();
        await pool.end();
      }
    }
  });

  // Membership cleanup now rechecks real, current authority inside its write
  // transaction. Give only the two affected concurrency fixtures that authority;
  // never stub the transaction fence to make the lock-order tests pass.
  async function seedCleanupAuthority(target: string) {
    await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [orgId,userId,target]);
    await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
    await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
    const rows = await setup.query(
      "SELECT pm.role AS project_role,om.role AS workspace_role,u.active_organization_id FROM project_members pm JOIN organization_members om ON om.organization_id=$1 AND om.user_id=pm.user_id JOIN users u ON u.id=pm.user_id WHERE pm.project_id=$2 AND pm.user_id=$3",
      [orgId,projectId,userId]);
    expect(rows.rows).toEqual([{project_role:"owner",workspace_role:"owner",active_organization_id:orgId}]);
  }

  async function clearCleanupAuthority(target: string) {
    await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId,userId]);
    await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=ANY($2::uuid[])", [orgId,[userId,target]]);
    await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1 AND active_organization_id=$2", [userId,orgId]);
  }

  it("refuses the exact result credential revoked during a native run lock wait, but accepts its live successor", async () => {
    const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 4000, lock_timeout: 3500 });
    const database = new DatabaseService(scenarioPool);
    const tokens = new ApiTokenService(database);
    const legacy = makeLegacy(database, { apiTokens: tokens });
    const resultSvc = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
    const issued: string[] = [];
    let fixtureRun: string | undefined;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    let holder: PoolClient | undefined;
    let held = false;
    let pending: Promise<unknown> | undefined;
    try {
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
      fixtureRun = (await setup.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Result authority fixture','automation','In Progress') RETURNING id", [projectId])).rows[0].id;
      fixtureItem = (await setup.query<{id:string}>("INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Closure case',1) RETURNING id", [fixtureRun,caseId])).rows[0].id;
      fixtureExecution = (await setup.query<{id:string}>("INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id", [fixtureItem])).rows[0].id;
      const read = async () => (await setup.query(
        "SELECT to_jsonb(e) AS execution, to_jsonb(ci) AS item, to_jsonb(c) AS run FROM cycles c JOIN cycle_items ci ON ci.cycle_id=c.id LEFT JOIN executions e ON e.cycle_item_id=ci.id WHERE c.id=$1 ORDER BY ci.id,e.id", [fixtureRun]
      )).rows;
      const before = await read();
      expect(before).toHaveLength(1);
      expect(before[0].execution).toMatchObject({id:fixtureExecution,status:"Untested"});
      const old = await tokens.issueToken(userId, projectId, "Synthetic result authority", ["read","write"]);
      issued.push(old.id);
      const fresh = await tokens.issueToken(userId, projectId, "Synthetic result successor", ["read","write"]);
      issued.push(fresh.id);
      expect(fresh.id).not.toBe(old.id);
      expect(await tokens.authenticate(old.token)).toMatchObject({tokenId:old.id,userId,projectId});
      expect(await tokens.authenticate(fresh.token)).toMatchObject({tokenId:fresh.id,userId,projectId});
      holder = await scenarioPool.connect();
      await holder.query("BEGIN");
      held = true;
      await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE",[fixtureRun]);
      const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const body = {caseId:"CLCI-TC-1",status:"fail",retryCount:0};
      const attempt = resultSvc.recordResult(userId,{kind:"api_token",tokenId:old.id},projectId,fixtureRun,body);
      pending = attempt;
      void attempt.catch(() => undefined);
      const deadline = Date.now()+2000;
      let observed = false;
      while (Date.now()<deadline) {
        const waiting = await scenarioPool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id, closed_at, retest_source_cycle_id FROM cycles%'",[blocker]);
        if (waiting.rowCount===1) { observed=true; break; }
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(observed).toBe(true);
      expect(await tokens.revokeToken(projectId,old.id)).toBe(true);
      expect(await tokens.authenticate(old.token)).toBeNull();
      await holder.query("COMMIT");
      held = false;
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      expect(await read()).toEqual(before);
      const accepted = await resultSvc.recordResult(userId,{kind:"api_token",tokenId:fresh.id},projectId,fixtureRun,body);
      expect(accepted).toMatchObject({executionId:fixtureExecution,status:"Failed",retryCount:0});
      const after = await read();
      expect(after).toHaveLength(1);
      expect(after[0].execution).toMatchObject({id:fixtureExecution,status:"Failed"});
      expect(after[0].item.id).toBe(fixtureItem);
      await expect(resultSvc.recordResult(userId,{kind:"api_token",tokenId:old.id},projectId,fixtureRun,body)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await read()).toEqual(after);
    } finally {
      if (holder) {
        try { if (held) await holder.query("ROLLBACK"); } finally { holder.release(); }
      }
      await pending?.catch(()=>undefined);
      try {
        for (const id of issued) await tokens.revokeToken(projectId,id);
        if (fixtureExecution) await setup.query("DELETE FROM executions WHERE id=$1",[fixtureExecution]);
        if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[fixtureItem]);
        if (fixtureRun) await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
        await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
        await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
      } finally { await scenarioPool.end(); }
    }
  }, 20000);

  it.each([false, true])("refuses the exact close credential revoked during a native run lock wait (already closed: %s)", async alreadyClosed => {
    const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 4000, lock_timeout: 3500 });
    const database = new DatabaseService(scenarioPool);
    const tokens = new ApiTokenService(database);
    const legacy = makeLegacy(database, { apiTokens: tokens });
    const resultSvc = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
    const issued: string[] = [];
    let fixtureRun: string | undefined;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    let holder: PoolClient | undefined;
    let held = false;
    let pending: Promise<unknown> | undefined;
    try {
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
      fixtureRun = (await setup.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Close authority fixture','automation','In Progress') RETURNING id", [projectId])).rows[0].id;
      fixtureItem = (await setup.query<{id:string}>("INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Closure case',1) RETURNING id", [fixtureRun,caseId])).rows[0].id;
      fixtureExecution = (await setup.query<{id:string}>("INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id", [fixtureItem])).rows[0].id;
      const read = async () => (await setup.query(
        "SELECT to_jsonb(e) AS execution, to_jsonb(ci) AS item, to_jsonb(c) AS run FROM cycles c JOIN cycle_items ci ON ci.cycle_id=c.id LEFT JOIN executions e ON e.cycle_item_id=ci.id WHERE c.id=$1 ORDER BY ci.id,e.id", [fixtureRun]
      )).rows;
      const old = await tokens.issueToken(userId, projectId, "Synthetic close authority", ["read","write"]);
      issued.push(old.id);
      const fresh = await tokens.issueToken(userId, projectId, "Synthetic close successor", ["read","write"]);
      issued.push(fresh.id);
      expect(fresh.id).not.toBe(old.id);
      expect(await tokens.authenticate(old.token)).toMatchObject({tokenId:old.id,userId,projectId});
      expect(await tokens.authenticate(fresh.token)).toMatchObject({tokenId:fresh.id,userId,projectId});
      const readCloseAudit = async () => (await setup.query(
        "SELECT id, project_id, organization_id, entity_id, action FROM audit_logs WHERE project_id=$1 AND entity_id=$2 AND action='automation_run_closed' ORDER BY id",
        [projectId, fixtureRun]
      )).rows;
      expect(await readCloseAudit()).toEqual([]);
      if (alreadyClosed) {
        const initial = await resultSvc.closeRun(userId,{kind:"api_token",tokenId:fresh.id},projectId,fixtureRun,{});
        expect(initial.alreadyClosed).toBe(false);
      }
      const before = await read();
      expect(before).toHaveLength(1);
      expect(before[0].execution).toMatchObject({id:fixtureExecution,status:"Untested"});
      expect(Boolean(before[0].run.closed_at)).toBe(alreadyClosed);
      const auditBefore = await readCloseAudit();
      expect(auditBefore).toHaveLength(alreadyClosed ? 1 : 0);
      holder = await scenarioPool.connect();
      await holder.query("BEGIN");
      held = true;
      await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE",[fixtureRun]);
      const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const body = {status:"completed"};
      const attempt = resultSvc.closeRun(userId,{kind:"api_token",tokenId:old.id},projectId,fixtureRun,body);
      pending = attempt;
      void attempt.catch(() => undefined);
      const deadline = Date.now()+2000;
      let observed = false;
      while (Date.now()<deadline) {
        const waiting = await scenarioPool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id, closed_at, retest_source_cycle_id FROM cycles%'",[blocker]);
        if (waiting.rowCount===1) { observed=true; break; }
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(observed).toBe(true);
      expect(await tokens.revokeToken(projectId,old.id)).toBe(true);
      expect(await tokens.authenticate(old.token)).toBeNull();
      await holder.query("COMMIT");
      held = false;
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      expect(await read()).toEqual(before);
      expect(await readCloseAudit()).toEqual(auditBefore);
      const accepted = await resultSvc.closeRun(userId,{kind:"api_token",tokenId:fresh.id},projectId,fixtureRun,body);
      expect(accepted).toMatchObject({runId:fixtureRun,alreadyClosed,closeStatus:"completed",summary:{total:1,untested:1}});
      const after = await read();
      expect(after).toHaveLength(1);
      expect(after[0].execution).toEqual(before[0].execution);
      expect(after[0].item).toEqual(before[0].item);
      expect(after[0].run.closed_at).not.toBeNull();
      if (alreadyClosed) expect(after).toEqual(before);
      await expect(resultSvc.closeRun(userId,{kind:"api_token",tokenId:old.id},projectId,fixtureRun,body)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await resultSvc.closeRun(userId,{kind:"api_token",tokenId:fresh.id},projectId,fixtureRun,body)).toEqual({...accepted,alreadyClosed:true});
      expect(await read()).toEqual(after);
      const auditAfter = await readCloseAudit();
      expect(auditAfter).toHaveLength(1);
      expect(auditAfter[0]).toMatchObject({project_id:projectId,organization_id:orgId,entity_id:fixtureRun,action:"automation_run_closed"});
      if (alreadyClosed) expect(auditAfter).toEqual(auditBefore);
    } finally {
      if (holder) {
        try { if (held) await holder.query("ROLLBACK"); } finally { holder.release(); }
      }
      await pending?.catch(()=>undefined);
      try {
        for (const id of issued) await tokens.revokeToken(projectId,id);
        if (fixtureExecution) await setup.query("DELETE FROM executions WHERE id=$1",[fixtureExecution]);
        if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[fixtureItem]);
        if (fixtureRun) await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
        await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
        await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
      } finally { await scenarioPool.end(); }
    }
  }, 20000);


  it.each(["fresh create", "case resolution", "open replay", "closed replay"] as const)(
    "preserves current native credential authority across admission waits: %s", async scenario => {
      const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 5000, lock_timeout: 4500 });
      const database = new DatabaseService(scenarioPool);
      const tokens = new ApiTokenService(database);
      const service = new AutomationService(database, makeLegacy(database, { apiTokens: tokens }), {} as PlanLimitsService, {} as StorageService);
      const issued: string[] = [];
      const externalId = "admission-" + randomUUID();
      const name = "Synthetic " + externalId;
      const replay = scenario === "open replay" || scenario === "closed replay";
      const readOnly = scenario === "case resolution";
      let holder: PoolClient | undefined;
      let held = false;
      let pending: Promise<unknown> | undefined;
      try {
        await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
        let fixtureRun: string | undefined;
        if (replay) {
          fixtureRun = (await setup.query<{id:string}>(
            "INSERT INTO cycles (project_id,name,source,status,external_id,closed_at) VALUES ($1,$2,'automation',$3,$4,CASE WHEN $3::varchar='Completed' THEN now() ELSE NULL END) RETURNING id",
            [projectId,name,scenario === "closed replay" ? "Completed" : "In Progress",externalId])).rows[0].id;
        }
        const inspect = async () => ({
          runs:(await setup.query("SELECT to_jsonb(c) AS run FROM cycles c WHERE project_id=$1 AND external_id=$2 ORDER BY id",[projectId,externalId])).rows,
          items:(await setup.query("SELECT ci.id,e.id AS execution_id FROM cycle_items ci JOIN cycles c ON c.id=ci.cycle_id LEFT JOIN executions e ON e.cycle_item_id=ci.id WHERE c.project_id=$1 AND c.external_id=$2 ORDER BY ci.id,e.id",[projectId,externalId])).rows,
          audit:(await setup.query("SELECT id,entity_id,project_id,organization_id FROM audit_logs WHERE project_id=$1 AND action='automation_run_created' AND entity_name=$2 ORDER BY id",[projectId,name])).rows
        });
        const before = await inspect();
        expect(before.runs).toHaveLength(replay ? 1 : 0);
        expect(before.items).toEqual([]);
        expect(before.audit).toEqual([]);
        const old = await tokens.issueToken(userId,projectId,"Synthetic admission old",readOnly ? ["read"] : ["write"]);
        issued.push(old.id);
        const fresh = await tokens.issueToken(userId,projectId,"Synthetic admission fresh",readOnly ? ["read"] : ["write"]);
        issued.push(fresh.id);
        const wrong = await tokens.issueToken(userId,projectId,"Synthetic admission wrong scope",readOnly ? ["write"] : ["read"]);
        issued.push(wrong.id);
        expect(await tokens.authenticate(old.token)).toMatchObject({tokenId:old.id,userId,projectId});
        expect(await tokens.authenticate(fresh.token)).toMatchObject({tokenId:fresh.id,userId,projectId});
        const invoke = (tokenId:string) => readOnly
          ? service.resolveCaseIds(userId,{kind:"api_token",tokenId},projectId,{caseIds:["CLCI-TC-1","UNKNOWN-CASE"]})
          : service.createRun(userId,{kind:"api_token",tokenId},projectId,{name,externalId});
        await expect(invoke(wrong.id)).rejects.toBeInstanceOf(ForbiddenException);
        expect(await inspect()).toEqual(before);
        holder = await scenarioPool.connect();
        await holder.query("BEGIN");
        held = true;
        if (replay) await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE",[fixtureRun]);
        else await holder.query("SELECT id FROM api_tokens WHERE id=$1 FOR UPDATE",[old.id]);
        const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const attempt = invoke(old.id);
        pending = attempt;
        void attempt.catch(()=>undefined);
        const deadline=Date.now()+2500;
        let observed=false;
        const queryPattern = replay ? "%SELECT id, closed_at, retest_source_cycle_id FROM cycles%" : "%SELECT t.scopes, t.project_membership_id, t.organization_membership_id FROM api_tokens t%";
        while(Date.now()<deadline) {
          const wait=await scenarioPool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE $2",[blocker,queryPattern]);
          if(wait.rowCount===1){observed=true;break;}
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        expect(observed).toBe(true);
        if(replay) expect(await tokens.revokeToken(projectId,old.id)).toBe(true);
        else expect(await tokens.revokeToken(projectId,old.id,holder)).toBe(true);
        await holder.query("COMMIT");
        held=false;
        expect(await tokens.authenticate(old.token)).toBeNull();
        await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
        expect(await inspect()).toEqual(before);
        const accepted=await invoke(fresh.id);
        if(readOnly){
          expect(accepted).toMatchObject({requested:2,known:[{caseId:"CLCI-TC-1",title:"Closure case"}],unknown:["UNKNOWN-CASE"]});
          expect(await inspect()).toEqual(before);
        }else if(replay){
          expect(accepted).toMatchObject({runId:fixtureRun,reused:true,casesAttached:0});
          expect(await inspect()).toEqual(before);
        }else{
          expect(accepted).toMatchObject({reused:false,casesAttached:0,externalId});
          const after=await inspect();
          expect(after.runs).toHaveLength(1);
          expect(after.items).toEqual([]);
          expect(after.audit).toHaveLength(1);
          expect(after.audit[0]).toMatchObject({entity_id:after.runs[0].run.id,project_id:projectId,organization_id:orgId});
          await expect(invoke(fresh.id)).resolves.toMatchObject({runId:after.runs[0].run.id,reused:true});
          expect(await inspect()).toEqual(after);
        }
      }finally{
        if(holder){try{if(held)await holder.query("ROLLBACK");}finally{holder.release();}}
        await pending?.catch(()=>undefined);
        try{
          for(const id of issued) await tokens.revokeToken(projectId,id);
          await setup.query("DELETE FROM cycles WHERE project_id=$1 AND external_id=$2",[projectId,externalId]);
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
          await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
          await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
        }finally{await scenarioPool.end();}
      }
    },25000);

  it.each(["live", "revoked"] as const)(
    "rechecks the losing shard after a real native unique-conflict rollback: %s", async disposition => {
      const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 5000, lock_timeout: 4500 });
      const database = new DatabaseService(scenarioPool);
      const tokens = new ApiTokenService(database);
      const winnerService = new AutomationService(database, makeLegacy(database, { apiTokens: tokens }), {} as PlanLimitsService, {} as StorageService);
      const externalId = "admission-race-" + randomUUID();
      const winnerName = "Winner " + externalId, loserName = "Loser " + externalId;
      const issued: string[] = [];
      const reads: string[][] = [];
      const failures: Array<{code?:string;constraint?:string}> = [];
      let signalInitial!: () => void, signalRecovery!: () => void;
      let resumeInitial!: () => void, resumeRecovery!: () => void;
      const initial = new Promise<void>(resolve => { signalInitial = resolve; });
      const recovery = new Promise<void>(resolve => { signalRecovery = resolve; });
      const initialRelease = new Promise<void>(resolve => { resumeInitial = resolve; });
      const recoveryRelease = new Promise<void>(resolve => { resumeRecovery = resolve; });
      // Gate only this losing request, after real native query results. Do not
      // manufacture the duplicate-key failure or replace the production transaction.
      class GatedDatabase extends DatabaseService {
        override async query<T extends QueryResultRow = QueryResultRow>(sql: string, values: unknown[] = []): Promise<QueryResult<T>> {
          const result = await super.query<T>(sql, values);
          if (sql === "SELECT id FROM cycles WHERE project_id = $1 AND external_id = $2 AND deleted_at IS NULL" &&
              values[0] === projectId && values[1] === externalId) {
            reads.push(result.rows.map(row => String(row.id)));
            if (reads.length === 1) { signalInitial(); await initialRelease; }
            else if (reads.length === 2) { signalRecovery(); await recoveryRelease; }
            else throw new Error("Unexpected additional externalId lookup");
          }
          return result;
        }
        override async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
          try { return await super.transaction(fn); }
          catch (error) {
            if (error && typeof error === "object") {
              const native = error as {code?:string;constraint?:string};
              failures.push({code:native.code,constraint:native.constraint});
            }
            throw error;
          }
        }
      }
      const loserDatabase = new GatedDatabase(scenarioPool);
      const loserService = new AutomationService(loserDatabase, makeLegacy(loserDatabase, { apiTokens: tokens }), {} as PlanLimitsService, {} as StorageService);
      const inspect = async () => ({
        runs:(await setup.query("SELECT to_jsonb(c) AS run FROM cycles c WHERE project_id=$1 AND external_id=$2 ORDER BY id",[projectId,externalId])).rows,
        items:(await setup.query("SELECT ci.id,e.id AS execution_id FROM cycle_items ci JOIN cycles c ON c.id=ci.cycle_id LEFT JOIN executions e ON e.cycle_item_id=ci.id WHERE c.project_id=$1 AND c.external_id=$2 ORDER BY ci.id,e.id",[projectId,externalId])).rows,
        audit:(await setup.query("SELECT id,entity_id,entity_name,project_id,organization_id FROM audit_logs WHERE project_id=$1 AND action='automation_run_created' AND entity_name IN ($2,$3) ORDER BY id",[projectId,winnerName,loserName])).rows
      });
      let pending: ReturnType<AutomationService["createRun"]> | undefined;
      try {
        await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
        const losing = await tokens.issueToken(userId,projectId,"Synthetic losing shard",["write"]);
        issued.push(losing.id);
        const winning = await tokens.issueToken(userId,projectId,"Synthetic winning shard",["write"]);
        issued.push(winning.id);
        expect(losing.id).not.toBe(winning.id);
        expect(await tokens.authenticate(losing.token)).toMatchObject({tokenId:losing.id,userId,projectId});
        expect(await tokens.authenticate(winning.token)).toMatchObject({tokenId:winning.id,userId,projectId});
        expect(await inspect()).toEqual({runs:[],items:[],audit:[]});

        pending = loserService.createRun(userId,{kind:"api_token",tokenId:losing.id},projectId,{name:loserName,externalId});
        void pending.catch(()=>undefined);
        await Promise.race([initial,pending.then(()=>{throw new Error("Losing shard did not reach initial lookup");})]);
        expect(reads).toEqual([[]]);
        const winner = await winnerService.createRun(userId,{kind:"api_token",tokenId:winning.id},projectId,{name:winnerName,externalId});
        expect(winner).toMatchObject({reused:false,externalId,casesAttached:0});
        const before = await inspect();
        expect(before.runs).toHaveLength(1);
        expect(before.runs[0].run).toMatchObject({id:winner.runId,name:winnerName});
        expect(before.items).toEqual([]);
        expect(before.audit).toHaveLength(1);
        expect(before.audit[0]).toMatchObject({entity_id:winner.runId,entity_name:winnerName,project_id:projectId,organization_id:orgId});

        resumeInitial();
        await Promise.race([recovery,pending.then(()=>{throw new Error("Losing shard did not reach conflict recovery");})]);
        expect(reads).toEqual([[],[winner.runId]]);
        expect(failures).toEqual([{code:"23505",constraint:"idx_cycles_project_external_id"}]);
        expect(await inspect()).toEqual(before);
        if (disposition === "revoked") {
          expect(await tokens.revokeToken(projectId,losing.id)).toBe(true);
          expect(await tokens.authenticate(losing.token)).toBeNull();
        }
        resumeRecovery();
        if (disposition === "revoked") await expect(pending).rejects.toBeInstanceOf(ForbiddenException);
        else await expect(pending).resolves.toMatchObject({runId:winner.runId,reused:true,casesAttached:0});
        expect(await inspect()).toEqual(before);
        await expect(winnerService.createRun(userId,{kind:"api_token",tokenId:winning.id},projectId,{name:winnerName,externalId}))
          .resolves.toMatchObject({runId:winner.runId,reused:true});
        expect(await inspect()).toEqual(before);
      } finally {
        resumeInitial(); resumeRecovery();
        await pending?.catch(()=>undefined);
        try {
          for (const id of issued) await tokens.revokeToken(projectId,id);
          await setup.query("DELETE FROM cycles WHERE project_id=$1 AND external_id=$2",[projectId,externalId]);
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
          await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
          await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
        } finally { await scenarioPool.end(); }
      }
    },25000);

  it.each(["deleted", "label replaced", "title edited"] as const)("revalidates the exact live case after the native run lock wait: %s", async (change) => {
    const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000, statement_timeout: 5000, lock_timeout: 4500 });
    const database = new DatabaseService(scenarioPool);
    const legacy = makeLegacy(database);
    const resultSvc = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
    let fixtureCase: string | undefined;
    let replacementCase: string | undefined;
    let fixtureRun: string | undefined;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    let holder: PoolClient | undefined;
    let held = false;
    let pending: Promise<unknown> | undefined;
    try {
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
      fixtureCase = (await setup.query<{id:string}>(
        "INSERT INTO testcases (project_id,external_id,title) VALUES ($1,'CLCI-TC-DELETE','Case identity fixture') RETURNING id",[projectId]
      )).rows[0].id;
      fixtureRun = (await setup.query<{id:string}>(
        "INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Case identity lock fixture','automation','In Progress') RETURNING id",[projectId]
      )).rows[0].id;
      fixtureItem = (await setup.query<{id:string}>(
        "INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Case identity fixture',1) RETURNING id",[fixtureRun,fixtureCase]
      )).rows[0].id;
      fixtureExecution = (await setup.query<{id:string}>(
        "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id",[fixtureItem]
      )).rows[0].id;
      const read = async () => (await setup.query(
        "SELECT to_jsonb(e) AS execution,to_jsonb(ci) AS item,to_jsonb(c) AS run FROM cycles c JOIN cycle_items ci ON ci.cycle_id=c.id JOIN executions e ON e.cycle_item_id=ci.id WHERE c.id=$1 ORDER BY ci.id,e.id",[fixtureRun]
      )).rows;
      const body = {caseId:"CLCI-TC-DELETE",status:"fail",retryCount:0};
      const baseline = await resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,body);
      expect(baseline).toMatchObject({executionId:fixtureExecution,status:"Failed",retryCount:0});
      const before = await read();
      expect(before).toHaveLength(1);
      expect(before[0].execution).toMatchObject({id:fixtureExecution,status:"Failed",retry_count:0,deleted_at:null});
      expect(before[0].item).toMatchObject({id:fixtureItem,testcase_id:fixtureCase,deleted_at:null});

      holder = await scenarioPool.connect();
      await holder.query("BEGIN");
      held = true;
      await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE",[fixtureRun]);
      const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const attempt = resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,{...body,status:"pass",retryCount:1});
      pending = attempt;
      void attempt.catch(()=>undefined);
      const deadline = Date.now()+2500;
      let observed = false;
      while (Date.now()<deadline) {
        const waiting = await scenarioPool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id, closed_at, retest_source_cycle_id FROM cycles%'",[blocker]);
        if (waiting.rowCount===1) { observed=true; break; }
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(observed).toBe(true);
      // Change the native case state from the independent setup client while
      // the earlier result is blocked. Distinguish loss of the selected identity
      // from an ordinary definition edit that preserves it.
      if (change === "deleted") {
        expect((await setup.query(
          "UPDATE testcases SET deleted_at=now(),deleted_by=$2,updated_by=$2,updated_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id",[fixtureCase,userId]
        )).rows).toEqual([{id:fixtureCase}]);
        expect((await setup.query("SELECT deleted_at FROM testcases WHERE id=$1",[fixtureCase])).rows[0].deleted_at).not.toBeNull();
      } else if (change === "label replaced") {
        expect((await setup.query(
          "UPDATE testcases SET external_id='CLCI-TC-RENAMED',updated_by=$2,updated_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id",[fixtureCase,userId]
        )).rows).toEqual([{id:fixtureCase}]);
        replacementCase = (await setup.query<{id:string}>(
          "INSERT INTO testcases (project_id,external_id,title) VALUES ($1,'CLCI-TC-DELETE','Different replacement case') RETURNING id",[projectId]
        )).rows[0].id;
        expect(replacementCase).not.toBe(fixtureCase);
        expect((await setup.query(
          "SELECT id,external_id FROM testcases WHERE project_id=$1 AND deleted_at IS NULL AND external_id IN ('CLCI-TC-DELETE','CLCI-TC-RENAMED') ORDER BY external_id",[projectId]
        )).rows).toEqual([{id:replacementCase,external_id:"CLCI-TC-DELETE"},{id:fixtureCase,external_id:"CLCI-TC-RENAMED"}]);
      } else {
        expect((await setup.query(
          "UPDATE testcases SET title='Edited live title',updated_by=$2,updated_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id,external_id,title",[fixtureCase,userId]
        )).rows).toEqual([{id:fixtureCase,external_id:"CLCI-TC-DELETE",title:"Edited live title"}]);
      }
      expect(await read()).toEqual(before);
      await holder.query("COMMIT");
      held = false;
      const retryBody = {...body,status:"pass",retryCount:1};
      if (change === "title edited") {
        await expect(attempt).resolves.toMatchObject({executionId:fixtureExecution,status:"Passed",retryCount:1});
      } else {
        await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
        expect(await read()).toEqual(before);
        if (change === "deleted") {
          await expect(resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,retryBody)).rejects.toBeInstanceOf(NotFoundException);
          expect(await read()).toEqual(before);
        } else {
          // The replacement is a different, unapproved case, not the existing
          // historical association. A fresh lookup may find it but cannot add it.
          await expect(resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,retryBody)).rejects.toBeInstanceOf(ConflictException);
          expect(await read()).toEqual(before);
          await expect(resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,{...retryBody,caseId:"CLCI-TC-RENAMED"}))
            .resolves.toMatchObject({executionId:fixtureExecution,status:"Passed",retryCount:1});
        }
      }
      if (change !== "deleted") {
        const after = await read();
        expect(after).toHaveLength(1);
        expect(after[0].execution).toMatchObject({id:fixtureExecution,status:"Passed",retry_count:1,deleted_at:null});
        expect(after[0].item).toEqual(before[0].item);
        const replay = {...retryBody,caseId:change === "label replaced" ? "CLCI-TC-RENAMED" : body.caseId.toLowerCase()};
        await expect(resultSvc.recordResult(userId,{kind:"human_session"},projectId,fixtureRun,replay))
          .resolves.toMatchObject({executionId:fixtureExecution,status:"Passed",retryCount:1});
        expect(await read()).toEqual(after);
      }
    } finally {
      if (holder) {
        try { if (held) await holder.query("ROLLBACK"); } finally { holder.release(); }
      }
      await pending?.catch(()=>undefined);
      try {
        if (fixtureExecution) await setup.query("DELETE FROM executions WHERE id=$1",[fixtureExecution]);
        if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[fixtureItem]);
        if (fixtureRun) await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
        if (replacementCase) await setup.query("DELETE FROM testcases WHERE id=$1",[replacementCase]);
        if (fixtureCase) await setup.query("DELETE FROM testcases WHERE id=$1",[fixtureCase]);
        await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
        await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
      } finally { await scenarioPool.end(); }
    }
  }, 20000);

  it.each([
    { history: "ordinary removal", population: "single pass" },
    { history: "inconsistent retained execution", population: "single pass" },
    { history: "inconsistent retained execution", population: "empty" },
    { history: "inconsistent retained execution", population: "mixed statuses" },
  ] as const)(
    "reconciles current results after native item removal: $history / $population", async ({history,population}) => {
      const database = new DatabaseService(pool);
      const legacy = makeLegacy(database);
      const resultSvc = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
      let fixtureRun: string | undefined;
      const fixtureCaseIds: string[] = [];
      try {
        await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
        fixtureRun = (await setup.query<{id:string}>(
          "INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Historical association fixture','automation','In Progress') RETURNING id",[projectId]
        )).rows[0].id;
        const addFixtureAssociation = async (title: string, position: number, testcaseId = caseId) => {
          const item = (await setup.query<{id:string}>(
            "INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,$3,$4) RETURNING id",[fixtureRun,testcaseId,title,position]
          )).rows[0].id;
          const execution = (await setup.query<{id:string}>(
            "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id",[item]
          )).rows[0].id;
          return {item,execution};
        };
        const readRows = async () => (await setup.query(
          "SELECT to_jsonb(ci) AS item,to_jsonb(e) AS execution FROM cycle_items ci JOIN executions e ON e.cycle_item_id=ci.id WHERE ci.cycle_id=$1 ORDER BY ci.position,ci.id",[fixtureRun]
        )).rows;
        const readRun = async () => (await setup.query("SELECT to_jsonb(c) AS run FROM cycles c WHERE id=$1",[fixtureRun])).rows[0].run;
        const principal = {kind:"human_session"} as const;
        const original = await addFixtureAssociation("Original historical snapshot",1);
        const failed = {caseId:"CLCI-TC-1",status:"fail",retryCount:0,errorMessage:"Original failure"};
        await expect(resultSvc.recordResult(userId,principal,projectId,fixtureRun,failed))
          .resolves.toMatchObject({executionId:original.execution,status:"Failed",retryCount:0});
        await legacy.removeCycleTestCase(fixtureRun,userId,caseId);
        const removed = await readRows();
        expect(removed).toHaveLength(1);
        expect(removed[0].item).toMatchObject({id:original.item,testcase_id:caseId});
        expect(removed[0].item.deleted_at).not.toBeNull();
        expect(removed[0].execution).toMatchObject({id:original.execution,status:"Failed",retry_count:0,error_message:"Original failure"});
        expect(removed[0].execution.deleted_at).not.toBeNull();
        if (history === "inconsistent retained execution") {
          // Deliberate synthetic corruption, not a claim that the removal API
          // can produce this state: leave an active execution under a deleted item.
          expect((await setup.query(
            "UPDATE executions SET deleted_at=NULL,deleted_by=NULL WHERE id=$1 RETURNING id",[original.execution]
          )).rows).toEqual([{id:original.execution}]);
        }
        const historicalRows = await readRows();
        expect(historicalRows).toHaveLength(1);
        expect(historicalRows[0].item).toEqual(removed[0].item);
        expect(historicalRows[0].execution).toMatchObject({id:original.execution,status:"Failed"});
        expect(historicalRows[0].execution.deleted_at === null).toBe(history === "inconsistent retained execution");

        type Summary = {total:number; passed:number; failed:number; skipped:number; blocked:number; untested:number};
        const assertCurrent = async (summary: Summary, expectedResults: Array<{executionId:string;status:string;retryCount:number}>) => {
          const persisted = await readRows();
          const openRead = await resultSvc.getRun(userId,principal,projectId,fixtureRun!);
          expect(openRead.summary).toEqual(summary);
          expect(openRead.results.map(r => ({executionId:r.executionId,status:r.status,retryCount:r.retryCount}))).toEqual(expectedResults);
          const close = await resultSvc.closeRun(userId,principal,projectId,fixtureRun!,{status:"completed",summary});
          expect(close).toMatchObject({alreadyClosed:false,mismatch:null,summary});
          const closedRead = await resultSvc.getRun(userId,principal,projectId,fixtureRun!);
          expect(closedRead.summary).toEqual(summary);
          expect(closedRead.results).toEqual(openRead.results);
          const closedReplay = await resultSvc.closeRun(userId,principal,projectId,fixtureRun!,{status:"completed"});
          expect(closedReplay).toMatchObject({alreadyClosed:true,mismatch:null,summary});
          expect(await readRows()).toEqual(persisted);
        };
        const emptySummary = {total:0,passed:0,failed:0,skipped:0,blocked:0,untested:0};
        const emptyRead = await resultSvc.getRun(userId,principal,projectId,fixtureRun);
        expect(emptyRead.summary).toEqual(emptySummary);
        expect(emptyRead.results).toEqual([]);
        expect(await readRows()).toEqual(historicalRows);
        if (population === "empty") {
          await assertCurrent(emptySummary,[]);
          return;
        }

        // Seed the re-added association independently to isolate result ingestion
        // from the separate Approved-only add policy (covered by its native suite).
        const current = await addFixtureAssociation("Current snapshot",2);
        const before = await readRows();
        const beforeRun = await readRun();
        expect(before).toHaveLength(2);
        expect(before[0].item).toEqual(removed[0].item);
        expect(before[0].execution).toMatchObject({id:original.execution,status:"Failed",retry_count:0,error_message:"Original failure"});
        expect(before[0].execution.deleted_at === null).toBe(history === "inconsistent retained execution");
        expect(before[1].item).toMatchObject({id:current.item,testcase_id:caseId,deleted_at:null});
        expect(before[1].execution).toMatchObject({id:current.execution,status:"Untested",retry_count:0,deleted_at:null});
        const passing = {caseId:"CLCI-TC-1",status:"pass",retryCount:1};
        const accepted = await resultSvc.recordResult(userId,principal,projectId,fixtureRun,passing);
        const after = await readRows();
        const afterRun = await readRun();
        expect(after).toHaveLength(2);
        expect(after[0]).toEqual(before[0]);
        expect(after[1].item).toEqual(before[1].item);
        expect(after[1].execution).toMatchObject({id:current.execution,status:"Passed",retry_count:1});
        expect(accepted).toMatchObject({executionId:current.execution,status:"Passed",retryCount:1});
        expect(afterRun).toEqual({...beforeRun,last_result_at:afterRun.last_result_at,updated_at:afterRun.updated_at});
        expect(afterRun.last_result_at).not.toBeNull();
        await expect(resultSvc.recordResult(userId,principal,projectId,fixtureRun,passing))
          .resolves.toMatchObject({executionId:current.execution,status:"Passed",retryCount:1});
        expect(await readRows()).toEqual(after);
        expect(await readRun()).toEqual(afterRun);

        // Both consumers must use the live association population as recordResult.
        // Add distinct native cases for mixed-status accounting; the direct status
        // seeds isolate projection/closure, not the result-ingestion contract.
        const expectedResults = [{executionId:current.execution,status:"Passed",retryCount:1}];
        let expectedSummary = {total:1,passed:1,failed:0,skipped:0,blocked:0,untested:0};
        if (population === "mixed statuses") {
          const statuses = ["Failed","Skipped","Blocked","Untested","Retest"] as const;
          for (const [index,status] of statuses.entries()) {
            const externalId = `CLCI-MIX-${randomUUID().slice(0,8)}`;
            const extraCase = (await setup.query<{id:string}>(
              "INSERT INTO testcases (project_id,external_id,title) VALUES ($1,$2,$3) RETURNING id",
              [projectId,externalId,`Mixed ${status}`]
            )).rows[0].id;
            fixtureCaseIds.push(extraCase);
            const added = await addFixtureAssociation(`Mixed ${status}`,index+3,extraCase);
            expect((await setup.query(
              "UPDATE executions SET status=$2 WHERE id=$1 RETURNING id,status",[added.execution,status]
            )).rows).toEqual([{id:added.execution,status}]);
            expectedResults.push({executionId:added.execution,status,retryCount:0});
          }
          const mixedRows = await readRows();
          expect(mixedRows).toHaveLength(7);
          expect(mixedRows.slice(0,2)).toEqual(after);
          expect(mixedRows.slice(2).map(row => ({executionId:row.execution.id,status:row.execution.status,retryCount:row.execution.retry_count})))
            .toEqual(expectedResults.slice(1));
          expect(mixedRows.slice(2).every(row => row.item.deleted_at === null && row.execution.deleted_at === null)).toBe(true);
          expectedSummary = {total:6,passed:1,failed:1,skipped:1,blocked:1,untested:2};
        }
        await assertCurrent(expectedSummary,expectedResults);
      } finally {
        if (fixtureRun) {
          await setup.query("DELETE FROM executions WHERE cycle_item_id IN (SELECT id FROM cycle_items WHERE cycle_id=$1)",[fixtureRun]);
          await setup.query("DELETE FROM cycle_items WHERE cycle_id=$1",[fixtureRun]);
          await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
        }
        for (const id of fixtureCaseIds) await setup.query("DELETE FROM testcases WHERE id=$1",[id]);
        await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
        await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
      }
    }, 20000
  );

  it("seals committed execution results and returns the same summary on repeated close", async () => {
    const result = await svc.recordResult(userId, { kind: "human_session" }, projectId, runId, { caseId: "CLCI-TC-1", status: "pass", retryCount: 0, durationMs: 5 });
    expect(result.status).toBe("Passed");
    const closed = await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed", summary: { passed: 1, total: 1 } });
    expect(closed.alreadyClosed).toBe(false);
    expect(closed.mismatch).toBeNull();
    await expect(svc.recordResult(userId, { kind: "human_session" }, projectId, runId, { caseId: "CLCI-TC-1", status: "fail", retryCount: 1 }))
      .rejects.toBeInstanceOf(ConflictException);
    const duplicate = await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed" });
    expect(duplicate.alreadyClosed).toBe(true);
    const stored = await setup.query<{ status: string; retry_count: number }>("SELECT status, retry_count FROM executions WHERE id = $1", [executionId]);
    expect(stored.rows[0]).toMatchObject({ status: "Passed", retry_count: 0 });
  });
  it("serializes close behind a locked result transaction, then rejects later results", async () => {
    await setup.query(
      "UPDATE cycles SET closed_at = NULL, close_status = NULL, status = 'In Progress', ended_at = NULL WHERE id = $1",
      [runId]
    );
    await setup.query("BEGIN");
    await setup.query("SELECT id FROM cycles WHERE id = $1 FOR UPDATE", [runId]);
    let resolved = false;
    const closePromise = svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed" })
      .finally(() => { resolved = true; });
    try {
      // Bounded PostgreSQL lock wait: close cannot commit while another
      // transaction owns the cycle row. This uses a real independent pool client.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(resolved).toBe(false);
    } finally {
      await setup.query("COMMIT");
    }
    const closed = await closePromise;
    expect(closed.alreadyClosed).toBe(false);
    await expect(
      svc.recordResult(userId, { kind: "human_session" }, projectId, runId, { caseId: "CLCI-TC-1", status: "fail", retryCount: 1 })
    ).rejects.toBeInstanceOf(ConflictException);
    const persisted = await setup.query<{ status: string; closed_at: Date | null }>(
      "SELECT status, closed_at FROM cycles WHERE id = $1", [runId]
    );
    expect(persisted.rows[0].status).toBe("Completed");
    expect(persisted.rows[0].closed_at).not.toBeNull();
  });

  it("replays a closed run with no attachments and rejects new case attachment on PostgreSQL", async () => {
    await setup.query("UPDATE cycles SET external_id = 'closure-replay-ci', closed_at = now(), status = 'Completed' WHERE id = $1", [runId]);
    const repeated = await svc.createRun(userId, { kind: "human_session" }, projectId, {
      name: "Replayed closure",
      externalId: "closure-replay-ci"
    });
    expect(repeated.reused).toBe(true);
    expect(repeated.casesAttached).toBe(0);

    const second = await setup.query<{ id: string }>(
      "INSERT INTO testcases (project_id, external_id, title) VALUES ($1, 'CLCI-TC-2', 'Later case') RETURNING id",
      [projectId]
    );
    try {
      await expect(svc.createRun(userId, { kind: "human_session" }, projectId, {
        name: "Replayed closure",
        externalId: "closure-replay-ci",
        caseIds: ["CLCI-TC-2"]
      })).rejects.toBeInstanceOf(ConflictException);
      const membership = await setup.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM cycle_items WHERE cycle_id = $1 AND deleted_at IS NULL",
        [runId]
      );
      expect(Number(membership.rows[0].count)).toBe(1);
    } finally {
      await setup.query("DELETE FROM testcases WHERE id = $1", [second.rows[0].id]);
    }
  });

  it("requires a recorded result before staging evidence and at native attachment commit", async () => {
    const fixtureRun = (await setup.query<{ id: string }>(
      "INSERT INTO cycles (project_id, name, source, status) VALUES ($1, 'Evidence result prerequisite', 'automation', 'In Progress') RETURNING id", [projectId]
    )).rows[0].id;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    try {
      fixtureItem = (await setup.query<{ id: string }>(
        "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1, $2, 'Closure case', 1) RETURNING id",
        [fixtureRun, caseId]
      )).rows[0].id;
      fixtureExecution = (await setup.query<{ id: string }>(
        "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id", [fixtureItem]
      )).rows[0].id;
      const read = async () => (await setup.query("SELECT status, executed_at FROM executions WHERE id=$1", [fixtureExecution])).rows[0];
      const attachments = async () => (await setup.query(
        "SELECT id, storage_path FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2 ORDER BY id", [projectId, fixtureExecution]
      )).rows;
      const staged: string[] = [], removed: string[] = [];
      let withdrawResult = false;
      const storage = {
        put: async (key: string) => { staged.push(key); },
        assertStoredBytes: async () => {
          if (withdrawResult) {
            // A synthetic independent DB client removes the prerequisite during storage verification.
            await setup.query("UPDATE executions SET status='Untested', executed_at=NULL, reported_by='human' WHERE id=$1", [fixtureExecution]);
          }
        },
        delete: async (key: string) => { removed.push(key); }
      } as unknown as StorageService;
      const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
      const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
      const upload = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
      const submit = () => upload.uploadEvidence(userId, { kind: "human_session" }, projectId, fixtureRun, "CLCI-TC-1", "screenshot", [{
        buffer: Buffer.from("proof"), originalname: "result.png", mimetype: "image/png", size: 5
      }]);
      expect(await read()).toMatchObject({ status: "Untested", executed_at: null });
      expect(await attachments()).toEqual([]);
      await expect(submit()).rejects.toBeInstanceOf(NotFoundException);
      expect(staged).toEqual([]);
      expect(removed).toEqual([]);
      expect(await attachments()).toEqual([]);
      expect(await read()).toMatchObject({ status: "Untested", executed_at: null });

      const result = await svc.recordResult(userId, { kind: "human_session" }, projectId, fixtureRun,
        { caseId: "CLCI-TC-1", status: "fail", retryCount: 0 });
      expect(result.executionId).toBe(fixtureExecution);
      expect(await read()).toMatchObject({ status: "Failed", executed_at: expect.any(Date) });
      const accepted = await submit();
      expect(accepted.total).toBe(1);
      const retained = await attachments();
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({ id: accepted.list[0].id, storage_path: staged[0] });
      withdrawResult = true;
      await expect(submit()).rejects.toBeInstanceOf(NotFoundException);
      expect(await read()).toMatchObject({ status: "Untested", executed_at: null });
      expect(staged).toHaveLength(2);
      expect(removed).toEqual([staged[1]]);
      expect(await attachments()).toEqual(retained);
    } finally {
      if (fixtureExecution) {
        await setup.query("DELETE FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2", [projectId, fixtureExecution]);
        await setup.query("DELETE FROM executions WHERE id=$1", [fixtureExecution]);
      }
      if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1", [fixtureItem]);
      await setup.query("DELETE FROM cycles WHERE id=$1", [fixtureRun]);
    }
  });

  it("commits evidence metadata on an open run using the existing attachment table", async () => {
    await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
    const staged: string[] = [];
    const removed: string[] = [];
    const storage = {
      put: async (key: string) => { staged.push(key); },
      assertStoredBytes: async () => undefined,
      delete: async (key: string) => { removed.push(key); }
    } as unknown as StorageService;
    const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
    const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
    const uploadService = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
    try {
      const response = await uploadService.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [{
        buffer: Buffer.from("test-png-bytes"), originalname: "run-evidence.png", mimetype: "image/png", size: 14
      }]);
      expect(response.total).toBe(1);
      expect(staged).toHaveLength(1);
      expect(removed).toHaveLength(0);
      const persisted = await setup.query<{ storage_path: string; evidence_kind: string }>(
        "SELECT storage_path, evidence_kind FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2",
        [projectId, executionId]
      );
      expect(persisted.rows).toMatchObject([{ storage_path: staged[0], evidence_kind: "screenshot" }]);
    } finally {
      await setup.query("DELETE FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2", [projectId, executionId]);
    }
  });

  it("does not commit attachment metadata when stored bytes differ after upload", async () => {
    await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
    const staged: string[] = [];
    const removed: string[] = [];
    const storage = {
      put: async (key: string) => { staged.push(key); },
      assertStoredBytes: async () => { throw new Error("Stored evidence byte verification failed"); },
      delete: async (key: string) => { removed.push(key); }
    } as unknown as StorageService;
    const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
    const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
    const uploadService = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
    await expect(uploadService.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [{
      buffer: Buffer.from("test-png-bytes"), originalname: "mismatched-evidence.png", mimetype: "image/png", size: 14
    }])).rejects.toThrow("Stored evidence byte verification failed");
    expect(staged).toHaveLength(1);
    expect(removed).toEqual(staged);
    const persisted = await setup.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2",
      [projectId, executionId]
    );
    expect(Number(persisted.rows[0].count)).toBe(0);
  });

  it("composes actual local byte verification with native attachment commit and whole-batch compensation", async () => {
    await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tesbo-attachment-integrity-"));
    const storage = new StorageService({ storageDriver: "local", uploadDir: dir } as never);
    const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
    const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
    const upload = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
    const actualPut = storage.put.bind(storage);
    const original = Buffer.from("original-bytes");
    const replaced = Buffer.from("replaced-bytes");
    const other = Buffer.from("another--bytes");
    const files = (buffer: Buffer) => ({ buffer, originalname: "same-name.png", mimetype: "image/png", size: buffer.length });
    const allRows = async () => (await setup.query<{ id: string; storage_path: string; file_size: number; evidence_kind: string }>(
      "SELECT id, storage_path, file_size, evidence_kind FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2 ORDER BY id",
      [projectId, executionId]
    )).rows;
    const keys: string[] = [];
    const sizeChecks: Array<{ available: boolean; bytes: number | null; byteMismatch: boolean }> = [];
    let corruptSecond = false;
    const stage = jest.spyOn(storage, "put").mockImplementation(async (key, body, type) => {
      keys.push(key);
      // Only the injected storage write differs. The actual read verifier, delete,
      // automation owner, transaction and PostgreSQL remain the production code.
      const corrupt = corruptSecond && keys.length === 4;
      await actualPut(key, corrupt ? replaced : body, type);
      if (corrupt) sizeChecks.push(await storage.verify(key, body.length));
    });
    try {
      expect(original.length).toBe(replaced.length);
      expect(original.equals(replaced)).toBe(false);
      expect(await allRows()).toEqual([]);
      const accepted = await upload.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [
        files(original), files(other)
      ]);
      expect(accepted.total).toBe(2);
      expect(accepted.list).toHaveLength(2);
      expect(keys).toHaveLength(2);
      const before = await allRows();
      expect(before).toHaveLength(2);
      expect(new Set(before.map(row => row.id))).toEqual(new Set(accepted.list.map(row => row.id)));
      expect(new Set(before.map(row => row.storage_path))).toEqual(new Set(keys));
      expect(before.every(row => row.evidence_kind === "screenshot")).toBe(true);
      expect(await fs.promises.readFile(path.join(dir, keys[0]))).toEqual(original);
      expect(await fs.promises.readFile(path.join(dir, keys[1]))).toEqual(other);

      corruptSecond = true;
      await expect(upload.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [
        files(other), files(original)
      ])).rejects.toThrow("Stored evidence byte verification failed");
      expect(keys).toHaveLength(4);
      expect(new Set(keys).size).toBe(4);
      // The old size-only contract would accept the corrupted object's length.
      expect(sizeChecks).toEqual([{ available: true, bytes: original.length, byteMismatch: false }]);
      expect(await allRows()).toEqual(before);
      // Compensate the valid first file of the failed batch as well as the corrupt second.
      expect(await storage.exists(keys[2])).toBe(false);
      expect(await storage.exists(keys[3])).toBe(false);
      expect(await fs.promises.readFile(path.join(dir, keys[0]))).toEqual(original);
      expect(await fs.promises.readFile(path.join(dir, keys[1]))).toEqual(other);
    } finally {
      stage.mockRestore();
      try {
        await setup.query("DELETE FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2", [projectId, executionId]);
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("does not project foreign-project attachment or live case metadata through an authorized automation run read", async () => {
    const database = new DatabaseService(pool);
    const tokens = new ApiTokenService(database);
    const reader = new AutomationService(database, makeLegacy(database, { apiTokens: tokens }), {} as PlanLimitsService, {} as StorageService);
    let fixtureRun: string | undefined;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    let foreignOrg: string | undefined;
    let foreignProject: string | undefined;
    let foreignCase: string | undefined;
    let foreignItem: string | undefined;
    let foreignExecution: string | undefined;
    let readToken: string | undefined;
    const inserted: string[] = [];
    try {
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
      fixtureRun = (await setup.query<{id:string}>("INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Evidence scope fixture','automation','In Progress') RETURNING id",[projectId])).rows[0].id;
      fixtureItem = (await setup.query<{id:string}>("INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Closure case',1) RETURNING id",[fixtureRun,caseId])).rows[0].id;
      fixtureExecution = (await setup.query<{id:string}>("INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id",[fixtureItem])).rows[0].id;
      foreignOrg = (await setup.query<{id:string}>("INSERT INTO organizations (name,slug) VALUES ('Foreign evidence fixture',$1) RETURNING id",[`foreign-evidence-${Date.now()}`])).rows[0].id;
      foreignProject = (await setup.query<{id:string}>("INSERT INTO projects (organization_id,key,name) VALUES ($1,'FECI','Foreign evidence fixture') RETURNING id",[foreignOrg])).rows[0].id;
      expect(foreignProject).not.toBe(projectId);
      const token = await tokens.issueToken(userId, projectId, "Synthetic evidence scope reader", ["read"]);
      readToken = token.id;
      expect(await tokens.authenticate(token.token)).toMatchObject({tokenId:token.id,userId,projectId});
      const result = async (principal: AutomationEvidencePrincipal) => {
        const detail = await reader.getRun(userId,principal,projectId,fixtureRun!);
        expect(detail.results).toHaveLength(1);
        expect(detail.results[0]).toMatchObject({executionId:fixtureExecution,caseId:"CLCI-TC-1"});
        return detail.results[0].evidence;
      };
      const human: AutomationEvidencePrincipal = {kind:"human_session"};
      const credential: AutomationEvidencePrincipal = {kind:"api_token",tokenId:token.id};
      expect(await result(human)).toEqual([]);
      expect(await result(credential)).toEqual([]);
      // Synthetic metadata only: model a preexisting inconsistent polymorphic
      // link, not an upload API exploit. No object is created or downloaded.
      const insert = async (scope:string, entity:string, suffix:string) => {
        const row = (await setup.query<{id:string}>(`INSERT INTO attachments(project_id,entity_type,entity_id,file_name,content_type,file_size,storage_path,uploaded_by,evidence_kind)
          VALUES ($1,'execution',$2,$3,'image/png',4,$4,$5,'screenshot') RETURNING id`,
          [scope,entity,`${suffix}.png`,`synthetic-evidence-scope/${fixtureRun}/${suffix}`,userId])).rows[0];
        inserted.push(row.id);
        return row.id;
      };
      const local = await insert(projectId,fixtureExecution,"local");
      const unrelated = await insert(projectId,executionId,"unrelated");
      const deleted = await insert(projectId,fixtureExecution,"deleted");
      await setup.query("UPDATE attachments SET deleted_at=now() WHERE id=$1",[deleted]);
      expect(await result(human)).toEqual([expect.objectContaining({id:local,fileName:"local.png"})]);
      expect(await result(credential)).toEqual([expect.objectContaining({id:local,fileName:"local.png"})]);
      const foreign = await insert(foreignProject,fixtureExecution,"foreign");
      const retained = async () => (await setup.query("SELECT id,project_id,entity_id,deleted_at FROM attachments WHERE id=ANY($1::uuid[]) ORDER BY id",[inserted])).rows;
      const before = await retained();
      expect(before).toHaveLength(4);
      expect(before).toEqual(expect.arrayContaining([
        expect.objectContaining({id:foreign,project_id:foreignProject,entity_id:fixtureExecution,deleted_at:null}),
        expect.objectContaining({id:unrelated,project_id:projectId,entity_id:executionId}),
        expect.objectContaining({id:deleted,deleted_at:expect.any(Date)})
      ]));
      // Count the entire returned population before selecting identities.
      for (const principal of [human,credential]) {
        const evidence = await result(principal);
        expect(evidence).toHaveLength(1);
        expect(evidence[0]).toMatchObject({id:local,fileName:"local.png"});
      }
      expect(await retained()).toEqual(before);

      // A second inconsistent historical association must not expose the live
      // foreign case's identifier or title. Preserve the existing missing-case
      // LEFT JOIN projection and the original native result/attachment rows.
      foreignCase = (await setup.query<{id:string}>(
        "INSERT INTO testcases (project_id,external_id,title) VALUES ($1,'FECI-TC-1','Private foreign live case') RETURNING id",
        [foreignProject])).rows[0].id;
      foreignItem = (await setup.query<{id:string}>(
        "INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'',2) RETURNING id",
        [fixtureRun,foreignCase])).rows[0].id;
      foreignExecution = (await setup.query<{id:string}>(
        "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id",[foreignItem])).rows[0].id;
      const readForeignAssociation = async () => (await setup.query(
        "SELECT ci.id,ci.cycle_id,ci.testcase_id,ci.snapshot_title,t.project_id,t.external_id,t.title,e.id AS execution_id FROM cycle_items ci JOIN testcases t ON t.id=ci.testcase_id JOIN executions e ON e.cycle_item_id=ci.id WHERE ci.id=$1",
        [foreignItem])).rows[0];
      const foreignAssociation = await readForeignAssociation();
      expect(foreignAssociation).toMatchObject({id:foreignItem,cycle_id:fixtureRun,testcase_id:foreignCase,
        project_id:foreignProject,external_id:"FECI-TC-1",title:"Private foreign live case",snapshot_title:"",execution_id:foreignExecution});
      for (const principal of [human,credential]) {
        const detail = await reader.getRun(userId,principal,projectId,fixtureRun!);
        expect(detail.results).toHaveLength(2);
        expect(detail.results).toEqual(expect.arrayContaining([
          expect.objectContaining({executionId:fixtureExecution,caseId:"CLCI-TC-1",title:"Closure case",
            evidence:[expect.objectContaining({id:local,fileName:"local.png"})]}),
          expect.objectContaining({executionId:foreignExecution,caseId:null,title:"Untitled test case",evidence:[]})
        ]));
      }
      expect(await readForeignAssociation()).toEqual(foreignAssociation);
      expect(await retained()).toEqual(before);
    } finally {
      if (readToken) await tokens.revokeToken(projectId,readToken);
      if (inserted.length) await setup.query("DELETE FROM attachments WHERE id=ANY($1::uuid[])",[inserted]);
      if (foreignExecution) await setup.query("DELETE FROM executions WHERE id=$1",[foreignExecution]);
      if (foreignItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[foreignItem]);
      if (foreignCase) await setup.query("DELETE FROM testcases WHERE id=$1",[foreignCase]);
      if (fixtureExecution) await setup.query("DELETE FROM executions WHERE id=$1",[fixtureExecution]);
      if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[fixtureItem]);
      if (fixtureRun) await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
      if (foreignProject) await setup.query("DELETE FROM projects WHERE id=$1",[foreignProject]);
      if (foreignOrg) await setup.query("DELETE FROM organizations WHERE id=$1",[foreignOrg]);
      await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
      await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
      await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
    }
  });

  // Characterize the current execution-level custody contract, not a policy
  // that late evidence must attach to a later attempt. A future attempt-bound
  // admission must qualify this same interleaving with its own exact identity.
  it.each(["human_session", "api_token"] as const)("characterizes execution-level evidence custody across an intervening native retry (%s)", async (kind) => {
    const fixtureRun = (await setup.query<{ id: string }>(
      "INSERT INTO cycles (project_id,name,source,status) VALUES ($1,'Retry evidence attribution CI','automation','In Progress') RETURNING id",
      [projectId]
    )).rows[0].id;
    let fixtureItem: string | undefined;
    let fixtureExecution: string | undefined;
    let dir: string | undefined;
    let restoreVerification: (() => void) | undefined;
    const database = new DatabaseService(pool);
    const tokens = new ApiTokenService(database);
    const legacy = makeLegacy(database, { apiTokens: tokens });
    const resultWriter = new AutomationService(database, legacy, {} as PlanLimitsService, {} as StorageService);
    const issued: string[] = [];
    try {
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
      const principalFor = async (label:string): Promise<AutomationEvidencePrincipal> => {
        if (kind === "human_session") return {kind:"human_session"};
        const token = await tokens.issueToken(userId,projectId,label,["read","write"]);
        issued.push(token.id);
        expect(await tokens.authenticate(token.token)).toMatchObject({tokenId:token.id,userId,projectId});
        return {kind:"api_token",tokenId:token.id};
      };
      const credentialA = await principalFor("Synthetic attempt A");
      const credentialB = await principalFor("Synthetic attempt B");
      if (kind === "api_token") expect(credentialA).not.toEqual(credentialB);
      const admissionBasis = async (credential:AutomationEvidencePrincipal) => {
        const issuance = credential.kind === "api_token" ? (await setup.query(
          "SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",[credential.tokenId]
        )).rows[0] : null;
        if (credential.kind === "api_token") {
          expect(issuance).toMatchObject({project_membership_id:expect.any(String),organization_membership_id:expect.any(String)});
        }
        return {automation_admission_principal_kind:credential.kind,automation_admission_user_id:userId,
          automation_admission_token_id:credential.kind === "api_token" ? credential.tokenId : null,
          automation_admission_token_project_membership_id:issuance?.project_membership_id ?? null,
          automation_admission_token_organization_membership_id:issuance?.organization_membership_id ?? null};
      };
      const basisA = await admissionBasis(credentialA), basisB = await admissionBasis(credentialB);
      fixtureItem = (await setup.query<{ id: string }>(
        "INSERT INTO cycle_items (cycle_id,testcase_id,snapshot_title,position) VALUES ($1,$2,'Closure case',1) RETURNING id",
        [fixtureRun,caseId]
      )).rows[0].id;
      fixtureExecution = (await setup.query<{ id: string }>(
        "INSERT INTO executions (cycle_item_id) VALUES ($1) RETURNING id", [fixtureItem]
      )).rows[0].id;
      const readResult = async () => (await setup.query(
        "SELECT id,status,retry_count,executed_at FROM executions WHERE id=$1", [fixtureExecution]
      )).rows[0];
      const readAttachments = async () => (await setup.query(
        "SELECT id,entity_id,storage_path,automation_admission_sha256,automation_admission_principal_kind,automation_admission_user_id,automation_admission_token_id,automation_admission_token_project_membership_id,automation_admission_token_organization_membership_id FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2 ORDER BY id",
        [projectId,fixtureExecution]
      )).rows;
      const bytesA = Buffer.from("synthetic attempt A failed");
      const bytesB = Buffer.from("synthetic attempt B passed");
      const shaA = createHash("sha256").update(bytesA).digest("hex");
      const shaB = createHash("sha256").update(bytesB).digest("hex");
      expect(shaA).not.toBe(shaB);
      expect(await readResult()).toMatchObject({id:fixtureExecution,status:"Untested",executed_at:null});
      expect(await readAttachments()).toEqual([]);
      const a = await resultWriter.recordResult(userId,credentialA,projectId,fixtureRun,
        {caseId:"CLCI-TC-1",status:"fail",retryCount:0});
      expect(a).toMatchObject({executionId:fixtureExecution,status:"Failed",retryCount:0});
      const failed = await readResult();
      expect(failed).toMatchObject({id:fixtureExecution,status:"Failed",retry_count:0,executed_at:expect.any(Date)});

      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(),"tesbo-retry-evidence-attribution-"));
      const localDir = dir;
      const storage = new StorageService({storageDriver:"local",uploadDir:localDir} as never);
      const limits = {checkStorageAvailable:async()=>({allowed:true})} as unknown as PlanLimitsService;
      const upload = new AutomationService(database,legacy,limits,storage);
      const actualVerify = storage.assertStoredBytes.bind(storage);
      let keyA: string | undefined;
      let passed: Awaited<ReturnType<typeof readResult>> | undefined;
      // Arm the request-bound hook before upload. Verify the actual local bytes,
      // hold that exact phase before metadata admission, then use the real result
      // writer on a separate database transaction. No inferred timing or sleeps.
      const verification = jest.spyOn(storage,"assertStoredBytes").mockImplementation(async (key,body)=>{
        await actualVerify(key,body);
        if (keyA !== undefined) return;
        keyA = key;
        expect(body).toEqual(bytesA);
        expect(await fs.promises.readFile(path.join(localDir,key))).toEqual(bytesA);
        expect(await readResult()).toEqual(failed);
        expect(await readAttachments()).toEqual([]);
        const b = await resultWriter.recordResult(userId,credentialB,projectId,fixtureRun,
          {caseId:"CLCI-TC-1",status:"pass",retryCount:1});
        expect(b).toMatchObject({executionId:fixtureExecution,status:"Passed",retryCount:1});
        passed = await readResult();
        expect(passed).toMatchObject({id:fixtureExecution,status:"Passed",retry_count:1,executed_at:expect.any(Date)});
        expect(await readAttachments()).toEqual([]);
        // Returning releases A's verification phase; its attachment has not committed.
      });
      restoreVerification = () => verification.mockRestore();
      const submit = (buffer:Buffer,credential:AutomationEvidencePrincipal) => upload.uploadEvidence(userId,credential,projectId,fixtureRun,
        "CLCI-TC-1","screenshot",[{buffer,originalname:"same-label.png",mimetype:"image/png",size:buffer.length}]);
      const late = await submit(bytesA,credentialA);
      expect(keyA).toBeDefined();
      expect(passed).toBeDefined();
      expect(late.total).toBe(1);
      expect(await readResult()).toEqual(passed);
      const first = await readAttachments();
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({id:late.list[0].id,entity_id:fixtureExecution,storage_path:keyA,
        automation_admission_sha256:shaA,...basisA});

      const current = await submit(bytesB,credentialB);
      expect(current.total).toBe(1);
      const retained = await readAttachments();
      expect(retained).toHaveLength(2);
      expect(new Set(retained.map(row=>row.id))).toEqual(new Set([late.list[0].id,current.list[0].id]));
      expect(retained.every(row=>row.entity_id===fixtureExecution)).toBe(true);
      expect(retained.find(row=>row.id===late.list[0].id)).toEqual(first[0]);
      const successor = retained.find(row=>row.id===current.list[0].id)!;
      expect(successor).toMatchObject({automation_admission_sha256:shaB,...basisB});
      expect(successor.storage_path).not.toBe(keyA);
      expect(await fs.promises.readFile(path.join(localDir,first[0].storage_path))).toEqual(bytesA);
      expect(await fs.promises.readFile(path.join(localDir,successor.storage_path))).toEqual(bytesB);
      expect(await readResult()).toEqual(passed);
      // Transport idempotency is not an authenticated attempt receipt. A second
      // currently authorized credential can replay an identical result without
      // becoming its original reporter or creating a new observation.
      const replayState = async () => (await setup.query(
        "SELECT to_jsonb(e) AS result, c.last_result_at::text AS last_result_at, c.updated_at::text AS run_updated_at FROM executions e JOIN cycle_items ci ON ci.id=e.cycle_item_id JOIN cycles c ON c.id=ci.cycle_id WHERE e.id=$1 AND c.id=$2",
        [fixtureExecution,fixtureRun]
      )).rows[0];
      const beforeReplay = await replayState();
      expect(beforeReplay).toMatchObject({result:{id:fixtureExecution,status:"Passed",retry_count:1},last_result_at:expect.any(String)});
      const retry = {caseId:"CLCI-TC-1",status:"pass",retryCount:1};
      const originalReplay = await resultWriter.recordResult(userId,credentialB,projectId,fixtureRun,retry);
      expect(originalReplay).toMatchObject({executionId:fixtureExecution,status:"Passed",retryCount:1});
      expect(await replayState()).toEqual(beforeReplay);
      const otherReplay = await resultWriter.recordResult(userId,credentialA,projectId,fixtureRun,retry);
      expect(otherReplay).toEqual(originalReplay);
      expect(await replayState()).toEqual(beforeReplay);
      await expect(resultWriter.recordResult(userId,credentialA,projectId,fixtureRun,{...retry,status:"fail"}))
        .rejects.toBeInstanceOf(ConflictException);
      await expect(resultWriter.recordResult(userId,credentialA,projectId,fixtureRun,{...retry,status:"fail",retryCount:0}))
        .rejects.toBeInstanceOf(ConflictException);
      expect(await replayState()).toEqual(beforeReplay);
      expect(await readAttachments()).toEqual(retained);
      // Both exact byte admissions share the mutable execution identity. Neither
      // admission digest is an independent witness of the current retry's effect.
    } finally {
      restoreVerification?.();
      try {
        if (fixtureExecution) {
          await setup.query("DELETE FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2",[projectId,fixtureExecution]);
          await setup.query("DELETE FROM executions WHERE id=$1",[fixtureExecution]);
        }
        if (fixtureItem) await setup.query("DELETE FROM cycle_items WHERE id=$1",[fixtureItem]);
        await setup.query("DELETE FROM cycles WHERE id=$1",[fixtureRun]);
        for (const id of issued) await tokens.revokeToken(projectId,id);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[userId]);
        await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,userId]);
        await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2",[orgId,userId]);
      } finally {
        if (dir) await fs.promises.rm(dir,{recursive:true,force:true});
      }
    }
  });

  it("removes staged evidence if the run closes before its metadata transaction", async () => {
    await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
    const staged: string[] = [];
    const removed: string[] = [];
    const storage = {
      put: async (key: string) => {
        staged.push(key);
        // Simulate a separate request finalizing the run while bytes upload.
        await setup.query("UPDATE cycles SET status = 'Completed', closed_at = now(), ended_at = now() WHERE id = $1", [runId]);
      },
      assertStoredBytes: async () => undefined,
      delete: async (key: string) => { removed.push(key); }
    } as unknown as StorageService;
    const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
    const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
    const uploadService = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
    await expect(uploadService.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [{
      buffer: Buffer.from("test-png-bytes"), originalname: "late-evidence.png", mimetype: "image/png", size: 14
    }])).rejects.toBeInstanceOf(ConflictException);
    expect(staged).toHaveLength(1);
    expect(removed).toEqual(staged);
    const persisted = await setup.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2",
      [projectId, executionId]
    );
    expect(Number(persisted.rows[0].count)).toBe(0);
  });

  it.each(["case deleted during upload", "item deleted before upload", "item deleted during upload"])(
    "refuses a stale native evidence target: %s", async (scenario) => {
      await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tesbo-evidence-target-"));
      const storage = new StorageService({ storageDriver: "local", uploadDir: dir } as never);
      const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
      const legacy = { requireProjectAccess: async () => ({ organization_id: orgId }),
        requireCurrentProjectAuthority: async () => ({ organization_id: orgId }) } as unknown as LegacyService;
      const upload = new AutomationService(new DatabaseService(pool), legacy, limits, storage);
      const actualPut = storage.put.bind(storage);
      const keys: string[] = [];
      const original = Buffer.from("historical-bytes");
      const incoming = Buffer.from("incoming-bytes");
      const file = (buffer: Buffer) => ({ buffer, originalname: "evidence.png", mimetype: "image/png", size: buffer.length });
      const allRows = async () => (await setup.query(
        "SELECT id, storage_path, file_size FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2 ORDER BY id",
        [projectId, executionId]
      )).rows;
      const markDeleted = async () => {
        if (scenario === "case deleted during upload") {
          await setup.query("UPDATE testcases SET deleted_at = now() WHERE id = $1", [caseId]);
        } else {
          await setup.query("UPDATE cycle_items SET deleted_at = now() WHERE id = (SELECT cycle_item_id FROM executions WHERE id = $1)", [executionId]);
        }
      };
      let armed = false;
      const stage = jest.spyOn(storage, "put").mockImplementation(async (key, body, type) => {
        keys.push(key);
        await actualPut(key, body, type);
        // Independent connection commits the lifecycle change after preflight.
        if (armed && keys.length === 2) await markDeleted();
      });
      try {
        const accepted = await upload.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [file(original)]);
        expect(accepted.total).toBe(1);
        const before = await allRows();
        expect(before).toHaveLength(1);
        expect(keys).toHaveLength(1);
        if (scenario === "item deleted before upload") await markDeleted();
        else armed = true;
        await expect(upload.uploadEvidence(userId, { kind: "human_session" }, projectId, runId, "CLCI-TC-1", "screenshot", [
          file(incoming), file(incoming)
        ])).rejects.toBeInstanceOf(NotFoundException);
        expect(keys).toHaveLength(scenario === "item deleted before upload" ? 1 : 3);
        expect(await allRows()).toEqual(before);
        expect(await fs.promises.readFile(path.join(dir, keys[0]))).toEqual(original);
        for (const key of keys.slice(1)) expect(await storage.exists(key)).toBe(false);
      } finally {
        stage.mockRestore();
        try {
          await setup.query("UPDATE testcases SET deleted_at = NULL WHERE id = $1", [caseId]);
          await setup.query("UPDATE cycle_items SET deleted_at = NULL WHERE id = (SELECT cycle_item_id FROM executions WHERE id = $1)", [executionId]);
          await setup.query("DELETE FROM attachments WHERE project_id = $1 AND entity_type = 'execution' AND entity_id = $2", [projectId, executionId]);
        } finally {
          await fs.promises.rm(dir, { recursive: true, force: true });
        }
      }
    }
  );

  it.each(["revoked before staging", "revoked during final upload", "revoked between files",
    "reinstated membership", "human membership removed", "revoked while waiting for run lock",
    "admission holds credential lock before revocation", "metadata commit acknowledgement lost",
    "metadata rolled back after insert", "legacy unbound token"] as const)(
    "requires exact current caller authority for evidence: %s", async scenario => {
      await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL WHERE id = $1", [runId]);
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tesbo-evidence-authority-"));
      // Bound the disposable scenario connections, not the shared application pool.
      // A failed synchronization must settle before the next parameterized fixture starts.
      const scenarioPool = new Pool({ connectionString: url, max: 5,
        connectionTimeoutMillis: 2000, statement_timeout: 4000, lock_timeout: 3500 });
      let holdCommit = false;
      let loseCommitAck = false;
      let rollbackAfterInsert = false;
      const uncertainCommit = Object.assign(new Error("injected lost metadata COMMIT acknowledgement"), { commitUncertain: true });
      const knownRollback = new Error("injected failure before metadata COMMIT");
      let releaseCommit!: () => void;
      const commitGate = new Promise<void>(resolve => { releaseCommit = resolve; });
      let admittedPid: number | undefined;
      // Keep the real production transaction/SQL; pause only between its successful callback and COMMIT.
      class EvidenceDatabase extends DatabaseService {
        override async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
          const committed = await super.transaction(async client => {
            const result = await fn(client);
            if (rollbackAfterInsert && Array.isArray(result) && result[0]?.evidence_kind === "screenshot") {
              rollbackAfterInsert = false;
              throw knownRollback;
            }
            if (holdCommit && Array.isArray(result) && result[0]?.evidence_kind === "screenshot") {
              holdCommit = false;
              admittedPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
              await commitGate;
            }
            return result;
          });
          // Fault injection AFTER a real successful COMMIT: do not simulate persistence.
          if (loseCommitAck && Array.isArray(committed) && committed[0]?.evidence_kind === "screenshot") {
            loseCommitAck = false;
            throw uncertainCommit;
          }
          return committed;
        }
      }
      const database = new EvidenceDatabase(scenarioPool);
      let pending: Promise<unknown> | undefined;
      let revocation: Promise<boolean> | undefined;
      let revoker: PoolClient | undefined;
      let holder: PoolClient | undefined;
      let runLocked = false;
      const waitUntil = async (condition: () => Promise<boolean>, description: string) => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (await condition()) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error("No observed PostgreSQL synchronization: " + description);
      };
      const tokens = new ApiTokenService(database);
      const legacy = makeLegacy(database, { apiTokens: tokens });
      const storage = new StorageService({ storageDriver: "local", uploadDir: dir } as never);
      const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
      const upload = new AutomationService(database, legacy, limits, storage);
      const keys: string[] = [];
      const issued: string[] = [];
      const prior = Buffer.from("retained-proof"), incoming = Buffer.from("new-proof");
      const file = (buffer: Buffer) => ({ buffer, originalname: "proof.png", mimetype: "image/png", size: buffer.length });
      const allRows = async () => (await setup.query(
        "SELECT id, storage_path, file_size, automation_admission_sha256, automation_admission_principal_kind, automation_admission_user_id, automation_admission_token_id, automation_admission_token_project_membership_id, automation_admission_token_organization_membership_id FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2 ORDER BY id",
        [projectId, executionId]
      )).rows;
      let armed = false;
      let tokenId = "";
      const actualPut = storage.put.bind(storage);
      const stage = jest.spyOn(storage, "put").mockImplementation(async (key, body, type) => {
        keys.push(key);
        await actualPut(key, body, type);
        if (!armed) return;
        armed = false;
        // Independently commit the authority change during object I/O.
        if (scenario === "reinstated membership" || scenario === "human membership removed") {
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, userId]);
          if (scenario === "reinstated membership") {
            await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
          }
        } else {
          expect(await tokens.revokeToken(projectId, tokenId)).toBe(true);
        }
      });
      try {
        await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
        const old = await tokens.issueToken(userId, projectId, "Synthetic evidence authority", ["read","write"]);
        tokenId = old.id;
        issued.push(tokenId);
        if (scenario === "legacy unbound token") {
          await setup.query("UPDATE api_tokens SET project_membership_id=NULL, organization_membership_id=NULL WHERE id=$1", [tokenId]);
        }
        const issuance = (await setup.query("SELECT project_membership_id, organization_membership_id FROM api_tokens WHERE id=$1", [tokenId])).rows[0];
        const authenticated = await tokens.authenticate(old.token);
        expect(authenticated).toMatchObject({tokenId, userId, projectId});
        const credential: AutomationEvidencePrincipal = scenario === "human membership removed"
          ? {kind:"human_session"} : {kind:"api_token",tokenId};
        const accepted = await upload.uploadEvidence(userId, credential, projectId, runId, "CLCI-TC-1", "screenshot", [file(prior)]);
        expect(accepted.total).toBe(1);
        let before = await allRows();
        expect(before).toHaveLength(1);
        expect(before[0]).toMatchObject({
          automation_admission_sha256:createHash("sha256").update(prior).digest("hex"),
          automation_admission_principal_kind:credential.kind,
          automation_admission_user_id:userId,
          automation_admission_token_id:credential.kind==="api_token"?tokenId:null,
          automation_admission_token_project_membership_id:credential.kind==="api_token"?issuance.project_membership_id:null,
          automation_admission_token_organization_membership_id:credential.kind==="api_token"?issuance.organization_membership_id:null
        });
        if (scenario === "revoked before staging") {
          for (const update of [
            "automation_admission_sha256=repeat('f',64)",
            "automation_admission_token_id=NULL",
            "storage_path=storage_path || '-changed'",
            "file_size=file_size+1"
          ]) {
            await expect(setup.query("UPDATE attachments SET "+update+" WHERE id=$1",[before[0].id]))
              .rejects.toMatchObject({code:"23514",constraint:"attachments_automation_admission_immutable"});
          }
          const copySql = `INSERT INTO attachments(project_id,entity_type,entity_id,file_name,content_type,file_size,storage_path,uploaded_by,evidence_kind)
            SELECT project_id,entity_type,entity_id,file_name,content_type,file_size,storage_path || '-legacy',uploaded_by,evidence_kind FROM attachments WHERE id=$1 RETURNING id,automation_admission_sha256`;
          const legacyRow = (await setup.query(copySql,[before[0].id])).rows[0];
          expect(legacyRow.automation_admission_sha256).toBeNull();
          await expect(setup.query("UPDATE attachments SET automation_admission_sha256=repeat('a',64) WHERE id=$1",[legacyRow.id]))
            .rejects.toMatchObject({code:"23514",constraint:"attachments_automation_admission_immutable"});
          await setup.query("DELETE FROM attachments WHERE id=$1",[legacyRow.id]);
          await expect(setup.query(`INSERT INTO attachments(project_id,entity_type,entity_id,file_name,content_type,file_size,storage_path,uploaded_by,evidence_kind,automation_admission_sha256)
            SELECT project_id,entity_type,entity_id,file_name,content_type,file_size,storage_path || '-partial',uploaded_by,evidence_kind,repeat('a',64) FROM attachments WHERE id=$1`,[before[0].id]))
            .rejects.toMatchObject({code:"23514",constraint:"attachments_automation_admission_shape"});
          expect(await allRows()).toEqual(before);
        }
        const submit = () => upload.uploadEvidence(userId, credential, projectId, runId, "CLCI-TC-1", "screenshot",
          scenario === "revoked between files" ? [file(incoming),file(incoming)] : [file(incoming)]);
        if (scenario === "revoked while waiting for run lock") {
          holder = await scenarioPool.connect();
          await holder.query("BEGIN");
          runLocked = true;
          await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE", [runId]);
          const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const attempt = submit();
          pending = attempt;
          void attempt.catch(() => undefined);
          await waitUntil(async () => {
            // An observer inside the blocker transaction can cache pg_stat_activity.
            // Each autocommit pool query obtains a fresh activity snapshot.
            const waiting = await scenarioPool.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id, closed_at, retest_source_cycle_id FROM cycles%'",
              [blocker]);
            return waiting.rowCount === 1;
          }, "staged upload blocked on exact run lock");
          expect(keys).toHaveLength(2);
          expect(await fs.promises.readFile(path.join(dir,keys[1]))).toEqual(incoming);
          expect(await tokens.revokeToken(projectId,tokenId)).toBe(true);
          await holder.query("COMMIT");
          runLocked = false;
          await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
        } else if (scenario === "admission holds credential lock before revocation") {
          holdCommit = true;
          const attempt = submit();
          pending = attempt;
          void attempt.catch(() => undefined);
          await waitUntil(async () => admittedPid !== undefined, "attachment inserted in live transaction");
          expect(keys).toHaveLength(2);
          revoker = await scenarioPool.connect();
          const revokerPid = (await revoker.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          revocation = tokens.revokeToken(projectId,tokenId,revoker);
          void revocation.catch(() => undefined);
          await waitUntil(async () => {
            const waiting = await scenarioPool.query(
              "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND $2=ANY(pg_blocking_pids(pid))",
              [revokerPid,admittedPid]);
            return waiting.rowCount === 1;
          }, "exact revoker blocked by evidence admission");
          expect(await allRows()).toEqual(before);
          releaseCommit();
          expect((await attempt).total).toBe(1);
          expect(await revocation).toBe(true);
          revoker.release();
          revoker = undefined;
          const committed = await allRows();
          expect(committed).toHaveLength(2);
          expect(committed).toEqual(expect.arrayContaining(before));
          expect(await fs.promises.readFile(path.join(dir,keys[1]))).toEqual(incoming);
          before = committed;
          await expect(submit()).rejects.toBeInstanceOf(ForbiddenException);
          expect(keys).toHaveLength(2); // Revocation must stop subsequent staging.
        } else if (scenario === "metadata commit acknowledgement lost") {
          loseCommitAck = true;
          await expect(submit()).rejects.toBe(uncertainCommit);
          const committed = await allRows();
          expect(committed).toHaveLength(2);
          expect(committed).toEqual(expect.arrayContaining(before));
          expect(keys).toHaveLength(2);
          expect(await fs.promises.readFile(path.join(dir,keys[1]))).toEqual(incoming);
          before = committed;
        } else if (scenario === "metadata rolled back after insert") {
          rollbackAfterInsert = true;
          await expect(submit()).rejects.toBe(knownRollback);
          expect(keys).toHaveLength(2);
        } else {
          if (scenario === "revoked before staging") expect(await tokens.revokeToken(projectId, tokenId)).toBe(true);
          else armed = true;
          await expect(submit()).rejects.toBeInstanceOf(ForbiddenException);
          expect(keys).toHaveLength(scenario === "revoked before staging" ? 1 : 2);
        }
        expect(await allRows()).toEqual(before);
        expect(await fs.promises.readFile(path.join(dir,keys[0]))).toEqual(prior);
        if (scenario !== "admission holds credential lock before revocation" && scenario !== "metadata commit acknowledgement lost") {
          for (const key of keys.slice(1)) expect(await storage.exists(key)).toBe(false);
        }
        if (scenario === "human membership removed") {
          await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        }
        const fresh = await tokens.issueToken(userId, projectId, "Synthetic fresh authority", ["read","write"]);
        issued.push(fresh.id);
        expect(await tokens.authenticate(fresh.token)).toMatchObject({tokenId:fresh.id,userId,projectId});
        const neighbor = await upload.uploadEvidence(userId,{kind:"api_token",tokenId:fresh.id},projectId,runId,"CLCI-TC-1","screenshot",[file(incoming)]);
        expect(neighbor.total).toBe(1);
        const retained = await allRows();
        expect(retained).toHaveLength(before.length + 1);
        expect(retained).toEqual(expect.arrayContaining(before));
        const freshIssuance=(await setup.query("SELECT project_membership_id, organization_membership_id FROM api_tokens WHERE id=$1",[fresh.id])).rows[0];
        expect(retained.find(row=>row.id===neighbor.list[0].id)).toMatchObject({
          automation_admission_sha256:createHash("sha256").update(incoming).digest("hex"),
          automation_admission_principal_kind:"api_token",automation_admission_user_id:userId,
          automation_admission_token_id:fresh.id,
          automation_admission_token_project_membership_id:freshIssuance.project_membership_id,
          automation_admission_token_organization_membership_id:freshIssuance.organization_membership_id
        });
        expect(await fs.promises.readFile(path.join(dir,keys[keys.length-1]))).toEqual(incoming);
      } finally {
        // Release both sides even when an assertion fails; do not strand a live transaction.
        releaseCommit();
        if (holder) {
          try { if (runLocked) await holder.query("ROLLBACK"); }
          finally { holder.release(); }
        }
        await pending?.catch(() => undefined);
        await revocation?.catch(() => undefined);
        revoker?.release();
        stage.mockRestore();
        try {
          await setup.query("DELETE FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2", [projectId,executionId]);
          for (const id of issued) await tokens.revokeToken(projectId,id);
          await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [userId]);
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId,userId]);
          await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId,userId]);
        } finally {
          try { await scenarioPool.end(); }
          finally { await fs.promises.rm(dir,{recursive:true,force:true}); }
        }
      }
    },
    // Allow bounded lock/statement deadlines and fixture teardown to finish; no timing-based assertion.
    20000
  );

  it("serializes a manual result write behind run finalization on independent PostgreSQL clients", async () => {
    // Reset the dedicated automation fixture; no shared uncommitted test data.
    await setup.query(
      "UPDATE cycles SET status = 'In Progress', closed_at = NULL, ended_at = NULL WHERE id = $1",
      [runId]
    );
    await setup.query("UPDATE executions SET status = 'Passed' WHERE id = $1", [executionId]);

    const humanService = makeLegacy(new DatabaseService(pool));
    jest.spyOn(humanService, "requireProjectAccess").mockResolvedValue({} as never);
    jest.spyOn(humanService, "logProjectActivity").mockResolvedValue(undefined);
    jest.spyOn(
      humanService as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> },
      "notifyExecutionChange"
    ).mockResolvedValue(undefined);

    // The holder represents an automation close already holding the parent
    // run lock. The human service uses a separate pool connection.
    const holder = await pool.connect();
    let settled = false;
    let request: Promise<void> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM cycles WHERE id = $1 FOR UPDATE", [runId]);
      request = humanService.updateExecution(executionId, userId, { status: "Failed" })
        .then(() => { settled = true; }, (error: unknown) => { settled = true; throw error; });

      // Ensure the manual edit cannot commit until the lock holder ends.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);

      await holder.query(
        "UPDATE cycles SET status = 'Completed', closed_at = now(), ended_at = now() WHERE id = $1",
        [runId]
      );
      await holder.query("COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK");
      if (request) await request.catch(() => undefined);
      throw error;
    } finally {
      holder.release();
    }

    await expect(request).rejects.toBeInstanceOf(ConflictException);
    const persisted = await setup.query<{ status: string }>(
      "SELECT status FROM executions WHERE id = $1", [executionId]
    );
    expect(persisted.rows[0].status).toBe("Passed");
  });
  it.each(["concurrent close", "revoked during quota", "revoked between files",
    "revoked while waiting for run lock"] as const)(
    "qualifies manual evidence admission against native authority and closure: %s", async scenario => {
      await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL, ended_at = NULL WHERE id = $1", [runId]);
      await setup.query("DELETE FROM attachments WHERE entity_type='execution' AND entity_id=$1", [executionId]);
      const scenarioPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 2000,
        statement_timeout: 5000, lock_timeout: 4500 });
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tesbo-manual-evidence-authority-"));
      const database = new DatabaseService(scenarioPool);
      const human = makeLegacy(database);
      const storage = new StorageService({ storageDriver: "local", uploadDir: dir } as never);
      const keys: string[] = [];
      const cleaned: string[] = [];
      const prior = Buffer.from("retained-manual-proof");
      const incoming = Buffer.from("new-manual-proof");
      const file = (buffer: Buffer) => ({ buffer, originalname: "proof.png", mimetype: "image/png", size: buffer.length });
      const rows = async () => (await setup.query(
        "SELECT id, entity_id, storage_path, file_size, uploaded_by FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id=$2 AND deleted_at IS NULL ORDER BY id",
        [projectId, executionId]
      )).rows;
      const revoke = async () => {
        expect((await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId,userId])).rowCount).toBe(1);
        expect((await setup.query("SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId,userId])).rowCount).toBe(0);
      };
      let armed = false;
      const actualPut = storage.put.bind(storage);
      const actualDelete = storage.delete.bind(storage);
      const stage = jest.spyOn(storage, "put").mockImplementation(async (key, body, type) => {
        keys.push(key);
        await actualPut(key, body, type);
        if (armed && scenario === "revoked between files") {
          armed = false;
          await revoke();
        }
      });
      const cleanup = jest.spyOn(storage, "delete").mockImplementation(async key => {
        cleaned.push(key);
        await actualDelete(key);
      });
      Object.assign(human, {
        storage, planLimits: { assertStorageAvailable: async () => {
          if (armed && scenario === "revoked during quota") {
            armed = false;
            await revoke();
          }
        } }
      });
      // Isolate the request-cached entry check; the new native locking
      // authority helper must execute its real SQL on every admission.
      jest.spyOn(human, "requireProjectAccess").mockResolvedValue({} as never);
      const activity = jest.spyOn(human, "logProjectActivity").mockResolvedValue(undefined);
      let holder: PoolClient | undefined;
      let held = false;
      let pending: Promise<unknown> | undefined;
      try {
        await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId,userId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,userId]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [orgId,userId]);
        const authority = await database.transaction(client => human.requireCurrentProjectAuthority(client, projectId, userId));
        expect(authority).toMatchObject({ id: projectId, organization_id: orgId, caller_role: "owner" });
        const baseline = await human.uploadExecutionAttachments(runId, userId, executionId, [file(prior)]);
        expect(baseline.total).toBe(1);
        const before = await rows();
        expect(before).toHaveLength(1);
        expect(before[0]).toMatchObject({ id: baseline.list[0].id, entity_id: executionId, uploaded_by: userId,
          storage_path: keys[0], file_size: String(prior.length) });
        expect(keys).toHaveLength(1);
        expect(await fs.promises.readFile(path.join(dir, keys[0]))).toEqual(prior);
        activity.mockClear();

        const submit = () => human.uploadExecutionAttachments(runId, userId, executionId,
          scenario === "revoked between files" ? [file(incoming), file(incoming)] : [file(incoming)]);
        armed = true;
        if (scenario === "concurrent close" || scenario === "revoked while waiting for run lock") {
          holder = await scenarioPool.connect();
          await holder.query("BEGIN");
          held = true;
          await holder.query("SELECT id FROM cycles WHERE id=$1 FOR UPDATE", [runId]);
          const blocker = (await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const attempt = submit();
          pending = attempt;
          let settled = false;
          void attempt.then(() => { settled = true; }, () => { settled = true; });
          const deadline = Date.now() + 2000;
          let observed = false;
          while (Date.now() < deadline && !settled) {
            const waiting = await scenarioPool.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id, source, closed_at FROM cycles%'",
              [blocker]);
            if (waiting.rowCount === 1) { observed = true; break; }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          if (!observed) throw new Error("Manual upload did not reach its expected PostgreSQL run lock; settled=" + settled);
          expect(keys).toHaveLength(2);
          expect(await fs.promises.readFile(path.join(dir, keys[1]))).toEqual(incoming);
          expect(await rows()).toEqual(before);
          if (scenario === "concurrent close") {
            await holder.query("UPDATE cycles SET status='Completed',closed_at=now(),ended_at=now() WHERE id=$1", [runId]);
          } else {
            await revoke();
          }
          await holder.query("COMMIT");
          held = false;
          await expect(attempt).rejects.toBeInstanceOf(scenario === "concurrent close" ? ConflictException : ForbiddenException);
        } else {
          await expect(submit()).rejects.toBeInstanceOf(ForbiddenException);
        }
        expect(keys).toHaveLength(scenario === "revoked during quota" ? 1 : 2);
        expect(cleaned).toEqual(keys.slice(1));
        for (const key of keys.slice(1)) expect(await storage.exists(key)).toBe(false);
        expect(await rows()).toEqual(before);
        expect(await fs.promises.readFile(path.join(dir, keys[0]))).toEqual(prior);
        expect(activity).not.toHaveBeenCalled();
      } finally {
        if (holder) {
          try { if (held) await holder.query("ROLLBACK"); } finally { holder.release(); }
        }
        await pending?.catch(() => undefined);
        stage.mockRestore();
        cleanup.mockRestore();
        try {
          await setup.query("DELETE FROM attachments WHERE entity_type='execution' AND entity_id=$1", [executionId]);
          await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId,userId]);
          await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId,userId]);
          await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [userId]);
        } finally {
          try { await scenarioPool.end(); }
          finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
        }
      }
    }, 20000
  );

  it("serializes historical import behind automation close and preserves finalized run fields", async () => {
    await setup.query(
      "UPDATE cycles SET status = 'In Progress', closed_at = NULL, close_status = NULL, ended_at = NULL WHERE id = $1",
      [runId]
    );
    const legacy = makeLegacy(new DatabaseService(pool));
    jest.spyOn(legacy as unknown as { requireCycleAccess: (...args: unknown[]) => Promise<string> }, "requireCycleAccess")
      .mockResolvedValue(projectId);
    jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({ caller_role: "owner" } as never);
    jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);

    const closer = await pool.connect();
    let transactionOpen = false;
    let importOutcome: Promise<{ error?: unknown; ok?: boolean }> | undefined;
    try {
      await closer.query("BEGIN");
      transactionOpen = true;
      await closer.query("SELECT id FROM cycles WHERE id = $1 FOR UPDATE", [runId]);
      let settled = false;
      importOutcome = legacy.importRunHistory(userId, runId, { run: { status: "In Progress" } }).then(
        () => { settled = true; return { ok: true }; },
        (error: unknown) => { settled = true; return { error }; }
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);

      await closer.query(
        "UPDATE cycles SET status = 'Completed', closed_at = now(), ended_at = now(), close_status = 'completed' WHERE id = $1",
        [runId]
      );
      await closer.query("COMMIT");
      transactionOpen = false;

      const outcome = await importOutcome;
      expect(outcome.error).toBeInstanceOf(ConflictException);
      expect(outcome.ok).toBeUndefined();
      const persisted = await setup.query<{ status: string; closed_at: Date | null; close_status: string | null }>(
        "SELECT status, closed_at, close_status FROM cycles WHERE id = $1", [runId]
      );
      expect(persisted.rows[0].status).toBe("Completed");
      expect(persisted.rows[0].closed_at).not.toBeNull();
      expect(persisted.rows[0].close_status).toBe("completed");
    } finally {
      if (transactionOpen) await closer.query("ROLLBACK");
      closer.release();
      if (importOutcome) await importOutcome;
    }
  });

  it("accepts an import before closure and rejects it afterward", async () => {
    await setup.query("UPDATE cycles SET status = 'In Progress', closed_at = NULL, close_status = NULL WHERE id = $1", [runId]);
    const legacy = makeLegacy(new DatabaseService(pool));
    jest.spyOn(legacy as unknown as { requireCycleAccess: (...args: unknown[]) => Promise<string> }, "requireCycleAccess").mockResolvedValue(projectId);
    jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({ caller_role: "owner" } as never);
    jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
    const imported = await legacy.importRunHistory(userId, runId, { run: { status: "In Progress" } });
    expect(imported.runFields).toContain("status");
    const closed = await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed" });
    expect(closed.alreadyClosed).toBe(false);
    await expect(legacy.importRunHistory(userId, runId, { run: { status: "In Progress" } })).rejects.toBeInstanceOf(ConflictException);
    const final = await setup.query("SELECT status, closed_at FROM cycles WHERE id = $1", [runId]);
    expect(final.rows[0].status).toBe("Completed");
    expect(final.rows[0].closed_at).not.toBeNull();
  });

  describe("bug associations preserve recorded execution evidence", () => {
    function bugService(db = new DatabaseService(pool), mockAuthorization = true) {
      const legacy = makeLegacy(db);
      if (mockAuthorization) jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({} as never);
      const activity = jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
      const notification = jest.spyOn(legacy as unknown as { notifyExecutionChange: () => Promise<void> }, "notifyExecutionChange")
        .mockResolvedValue(undefined);
      const bugNotification = jest.spyOn(legacy as unknown as { notifyBugChange: () => Promise<void> }, "notifyBugChange").mockResolvedValue(undefined);
      return { legacy, activity, notification, bugNotification };
    }

    const link = () => ({ testcaseId: caseId, cycleId: runId, executionId });
    const executionRow = async () => (await setup.query("SELECT * FROM executions WHERE id = $1", [executionId])).rows[0];
    const executionEvidence = async () => ({
      result: await executionRow(),
      run: (await setup.query("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
      items: (await setup.query("SELECT * FROM cycle_items WHERE cycle_id = $1 ORDER BY id", [runId])).rows
    });

    async function resetRun(status = "Passed", source = "automation", runStatus = "In Progress") {
      await setup.query(
        "UPDATE cycles SET source = $2, status = $3, closed_at = NULL, close_status = NULL, ended_at = NULL WHERE id = $1",
        [runId, source, runStatus]
      );
      await setup.query(
        `UPDATE executions SET status = $2, executed_at = '2026-01-01T00:00:00Z', executed_by = $3,
           reported_by = 'automation', retry_count = 3, actual_result = 'Original observed result', duration_ms = 17,
           error_message = 'Original diagnostic', error_stack = 'Original stack',
           step_results = $4::jsonb, history = $5::jsonb WHERE id = $1`,
        [executionId, status, userId, JSON.stringify([{ position: 1, status, comment: "Original step" }]),
          JSON.stringify([{ status, retryCount: 2, errorMessage: "Earlier attempt" }])]
      );
    }

    async function expectBlockedBy(pid: number) {
      // Observe a real PostgreSQL lock wait, not just an unsettled JavaScript promise.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const waiting = await setup.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))",
          [pid]
        );
        if (waiting.rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`No PostgreSQL waiter observed behind backend ${pid}`);
    }

    afterEach(async () => {
      // This suite owns the dedicated project; never delete shared application fixtures.
      await setup.query("DELETE FROM bug_links WHERE bug_id IN (SELECT id FROM bugs WHERE project_id = $1)", [projectId]);
      await setup.query("DELETE FROM bugs WHERE project_id = $1", [projectId]);
    });

    it.each(["postcommit SQL failure", "lost COMMIT acknowledgement"])("characterizes persisted creation and explicit resubmission after %s without changing sealed results", async (fault) => {
      await resetRun();
      await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed" });
      const before = {
        run: (await setup.query("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
        result: await executionRow(),
        items: (await setup.query("SELECT * FROM cycle_items WHERE cycle_id = $1 ORDER BY id", [runId])).rows
      };
      let inject = true;
      let committed = 0;
      let rolledBack = 0;
      const observed = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
      const query = observed.query.bind(observed);
      observed.query = (async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values);
        if (inject && fault === "postcommit SQL failure" && committed > 0 && /FROM bugs b/.test(sql) && /b\.id = \$1/.test(sql)) {
          inject = false;
          // The legitimate postcommit bug readback fails. Association never opens a second
          // execution-writing transaction, and an autocommit read error cannot undo its commit.
          await query("SELECT 1 / 0");
        }
        return result;
      }) as typeof observed.query;
      observed.on("connect", (client) => {
        const original = client.query.bind(client);
        const execute = original as (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
        client.query = ((sql: string, values?: unknown[], callback?: (error: Error, result: QueryResult) => void) => {
          // pg-pool's ordinary reads use callback form; preserve callback/release semantics.
          if (callback) return original(sql, values ?? [], callback);
          return (async () => {
            const result = await execute(sql, values); // Always execute the real statement first.
            if (sql === "COMMIT") committed++;
            if (sql === "ROLLBACK") rolledBack++;
            if (inject && fault === "lost COMMIT acknowledgement" && sql === "COMMIT") {
              inject = false;
              // Model the caller losing an already-successful COMMIT response; not a real network cut.
              throw new Error("Connection terminated unexpectedly");
            }
            return result;
          })();
        }) as typeof client.query;
      });
      const f = bugService(new DatabaseService(observed));
      const body = { title: `Characterization: ${fault}`, links: [link()] };
      const persisted = async () => ({
        bugs: (await setup.query("SELECT * FROM bugs WHERE project_id = $1 AND title = $2 ORDER BY id", [projectId, body.title])).rows,
        links: (await setup.query("SELECT bl.* FROM bug_links bl JOIN bugs b ON b.id = bl.bug_id WHERE b.project_id = $1 AND b.title = $2 ORDER BY bl.id", [projectId, body.title])).rows
      });
      const sealed = async () => ({
        run: (await setup.query("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
        result: await executionRow(),
        items: (await setup.query("SELECT * FROM cycle_items WHERE cycle_id = $1 ORDER BY id", [runId])).rows
      });
      try {
        const failed = f.legacy.createBug(projectId, userId, body);
        if (fault === "postcommit SQL failure") await expect(failed).rejects.toMatchObject({ code: "22012" });
        else await expect(failed).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(inject).toBe(false);
        expect(committed).toBe(1);
        expect(rolledBack).toBe(fault === "lost COMMIT acknowledgement" ? 1 : 0);
        // A lost COMMIT acknowledgement prompts rollback; a later autocommit read has no
        // active transaction to roll back. Neither can undo the preceding successful commit.
        expect((await persisted()).bugs).toHaveLength(1);
        expect((await persisted()).links).toHaveLength(1);
        expect(await sealed()).toEqual(before);
        expect(f.activity).not.toHaveBeenCalled();

        // Explicit caller resubmission, NOT an SDK/browser automatic replay or approved policy.
        const retry = await f.legacy.createBug(projectId, userId, body);
        const after = await persisted();
        expect(after.bugs).toHaveLength(2);
        expect(new Set(after.bugs.map((bug) => bug.external_id)).size).toBe(2); // ID uniqueness != command deduplication.
        expect(after.links).toHaveLength(2);
        expect(after.bugs.map((bug) => bug.id)).toContain(retry.id);
        expect(await sealed()).toEqual(before);
        expect(observed.idleCount).toBe(observed.totalCount);
      } finally {
        await observed.end();
      }
    });

    it("authorizes bug creation before domain writes using actual migrated membership/workspace queries", async () => {
      await resetRun("Passed", "manual");
      const otherOrg = (await setup.query<{ id: string }>(
        "INSERT INTO organizations (name, slug) VALUES ('Bug auth other workspace', $1) RETURNING id",
        [`bug-auth-other-${Date.now()}`]
      )).rows[0].id;
      const outsider = (await setup.query<{ id: string }>(
        "INSERT INTO users (email, name) VALUES ($1, 'Bug auth nonmember') RETURNING id",
        [`bug-auth-${Date.now()}@tesbo.invalid`]
      )).rows[0].id;
      try {
        await setup.query("INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1,$2,'owner'),($3,$2,'owner'),($1,$4,'qa_engineer')",
          [orgId, userId, otherOrg, outsider]);
        await setup.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1,$2,'owner')", [projectId, userId]);
        await setup.query("UPDATE users SET active_organization_id = $1 WHERE id = ANY($2::uuid[])", [orgId, [userId, outsider]]);
        const persisted = async () => ({
          execution: await executionRow(),
          run: (await setup.query("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
          bugs: (await setup.query("SELECT * FROM bugs WHERE project_id = $1 ORDER BY id", [projectId])).rows,
          links: (await setup.query("SELECT bl.* FROM bug_links bl JOIN bugs b ON b.id = bl.bug_id WHERE b.project_id = $1 ORDER BY bl.id", [projectId])).rows
        });
        const denied = async (actor: string | null | undefined, expected: typeof BadRequestException | typeof NotFoundException, targetProject = projectId) => {
          const before = await persisted();
          const f = bugService(undefined, false); // Do NOT stub authorization in this regression.
          await expect(f.legacy.createBug(targetProject, actor, { title: "Refused bug", links: [link()] })).rejects.toBeInstanceOf(expected);
          expect(await persisted()).toEqual(before);
          expect(f.activity).not.toHaveBeenCalled();
          expect(f.notification).not.toHaveBeenCalled();
        };
        await denied(null, BadRequestException);
        await denied(undefined, BadRequestException);
        await denied(outsider, NotFoundException); // Same workspace, no project membership.
        await denied(userId, NotFoundException, "not-a-project-id");
        await denied(userId, NotFoundException, "00000000-0000-4000-8000-000000000001");

        await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
        await denied(userId, NotFoundException); // Previously valid member, now revoked.
        await setup.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1,$2,'owner')", [projectId, userId]);
        await setup.query("UPDATE users SET active_organization_id = $1 WHERE id = $2", [otherOrg, userId]);
        await denied(userId, NotFoundException); // Real membership, wrong currently active workspace.
        await setup.query("UPDATE users SET active_organization_id = $1 WHERE id = $2", [orgId, userId]);
        await setup.query("UPDATE projects SET archived_at = now() WHERE id = $1", [projectId]);
        await denied(userId, NotFoundException);
        await setup.query("UPDATE projects SET archived_at = NULL WHERE id = $1", [projectId]);

        const f = bugService(undefined, false);
        const before = await executionEvidence();
        const created = await f.legacy.createBug(projectId, userId, { title: "Authorized member bug", links: [link()] });
        expect(created).toMatchObject({ reportedBy: userId });
        expect(created.links).toEqual(expect.arrayContaining([expect.objectContaining(link())]));
        expect(await executionEvidence()).toEqual(before);
        expect(f.activity.mock.calls.filter(call => call[2] === "execution_updated")).toHaveLength(0);
        expect(f.notification).not.toHaveBeenCalled();
      } finally {
        await setup.query("UPDATE projects SET archived_at = NULL WHERE id = $1", [projectId]);
        await setup.query("UPDATE users SET active_organization_id = NULL WHERE id = ANY($1::uuid[])", [[userId, outsider]]);
        await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
        await setup.query("DELETE FROM organization_members WHERE user_id = ANY($1::uuid[]) AND organization_id = ANY($2::uuid[])", [[userId, outsider], [orgId, otherOrg]]);
        await setup.query("DELETE FROM users WHERE id = $1", [outsider]);
        await setup.query("DELETE FROM organizations WHERE id = $1", [otherOrg]);
      }
    });

    describe("atomic bug-link relationship changes", () => {
      type Target = { testcaseId: string; cycleId: string; executionId: string };
      let sibling: Target;
      let foreign: Target;
      let foreignProject: string;
      let createdCases: string[];
      let createdRuns: string[];
      let f: ReturnType<typeof bugService>;

      async function seedTarget(project: string, suffix: string): Promise<Target> {
        const testcaseId = (await setup.query<{ id: string }>(
          "INSERT INTO testcases (project_id, external_id, title) VALUES ($1,$2,$3) RETURNING id", [project, `${suffix}-TC-1`, `Relationship ${suffix}`]
        )).rows[0].id;
        createdCases.push(testcaseId);
        const cycleId = (await setup.query<{ id: string }>(
          "INSERT INTO cycles (project_id, name) VALUES ($1,$2) RETURNING id", [project, `Relationship ${suffix}`]
        )).rows[0].id;
        createdRuns.push(cycleId);
        const item = (await setup.query<{ id: string }>(
          "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title) VALUES ($1,$2,$3) RETURNING id", [cycleId, testcaseId, suffix]
        )).rows[0].id;
        const id = (await setup.query<{ id: string }>("INSERT INTO executions (cycle_item_id, status) VALUES ($1,'Passed') RETURNING id", [item])).rows[0].id;
        return { testcaseId, cycleId, executionId: id };
      }

      beforeEach(async () => {
        createdCases = []; createdRuns = []; foreignProject = "";
        await resetRun();
        foreignProject = (await setup.query<{ id: string }>(
          "INSERT INTO projects (organization_id, key, name) VALUES ($1,'BLFOREIGN','Foreign relationship fixture') RETURNING id", [orgId]
        )).rows[0].id;
        sibling = await seedTarget(projectId, "BLLOCAL");
        foreign = await seedTarget(foreignProject, "BLFOREIGN");
        f = bugService(); // Authorization is covered separately; do not claim this is an HTTP test.
      });

      afterEach(async () => {
        const projects = [projectId, foreignProject].filter(Boolean);
        await setup.query("DELETE FROM bug_links WHERE bug_id IN (SELECT id FROM bugs WHERE project_id = ANY($1::uuid[]))", [projects]);
        await setup.query("DELETE FROM bugs WHERE project_id = ANY($1::uuid[])", [projects]);
        await setup.query("DELETE FROM executions WHERE cycle_item_id IN (SELECT id FROM cycle_items WHERE cycle_id = ANY($1::uuid[]))", [createdRuns]);
        await setup.query("DELETE FROM cycle_items WHERE cycle_id = ANY($1::uuid[])", [createdRuns]);
        await setup.query("DELETE FROM cycles WHERE id = ANY($1::uuid[])", [createdRuns]);
        await setup.query("DELETE FROM testcases WHERE id = ANY($1::uuid[])", [createdCases]);
        if (foreignProject) await setup.query("DELETE FROM projects WHERE id = $1", [foreignProject]);
        await setup.query("UPDATE cycles SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [runId]);
        await setup.query("UPDATE cycle_items SET deleted_at = NULL, deleted_by = NULL WHERE cycle_id = $1", [runId]);
        await setup.query("UPDATE executions SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [executionId]);
        await setup.query("UPDATE testcases SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [caseId]);
      });

      async function state() {
        const projects = [projectId, foreignProject];
        const runs = [runId, ...createdRuns];
        return {
          bugs: (await setup.query("SELECT * FROM bugs WHERE project_id = ANY($1::uuid[]) ORDER BY id", [projects])).rows,
          testcases: (await setup.query("SELECT * FROM testcases WHERE project_id = ANY($1::uuid[]) ORDER BY id", [projects])).rows,
          links: (await setup.query("SELECT bl.* FROM bug_links bl JOIN bugs b ON b.id = bl.bug_id WHERE b.project_id = ANY($1::uuid[]) ORDER BY bl.id", [projects])).rows,
          runs: (await setup.query("SELECT * FROM cycles WHERE id = ANY($1::uuid[]) ORDER BY id", [runs])).rows,
          items: (await setup.query("SELECT * FROM cycle_items WHERE cycle_id = ANY($1::uuid[]) ORDER BY id", [runs])).rows,
          executions: (await setup.query("SELECT e.* FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id WHERE ci.cycle_id = ANY($1::uuid[]) ORDER BY e.id", [runs])).rows
        };
      }

      it.each(["active", "deleted"])("does not resolve %s foreign metadata from preexisting invalid links on detail/list reads", async (status) => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Legacy invalid association read", links: [link()] });
        // Simulate preexisting corruption through scoped fixture SQL, not the now-guarded writer.
        // The fix must not rewrite, soft-delete or silently omit these historical relationship rows.
        for (const target of [foreign, { ...foreign, cycleId: runId }, { ...link(), cycleId: foreign.cycleId }]) {
          await setup.query("INSERT INTO bug_links (bug_id, testcase_id, cycle_id, execution_id) VALUES ($1,$2,$3,$4)",
            [bug.id, target.testcaseId, target.cycleId, target.executionId]);
        }
        if (status === "deleted") {
          await setup.query("UPDATE testcases SET deleted_at = now() WHERE id = $1", [foreign.testcaseId]);
          await setup.query("UPDATE cycles SET deleted_at = now() WHERE id = $1", [foreign.cycleId]);
        }
        const before = await state();
        const reads = [
          await f.legacy.getBug(String(bug.id)),
          ...(await f.legacy.listBugs(projectId)),
          ...(await f.legacy.listBugs(projectId, { testcaseId: caseId, cycleId: runId }))
        ];
        expect(reads).toHaveLength(3);
        for (const saved of reads) {
          expect(saved.links).toHaveLength(4);
          expect(saved.links).toEqual(expect.arrayContaining([expect.objectContaining({ ...link(), testcaseTitle: "Closure case", cycleName: expect.any(String) })]));
          for (const association of saved.links) {
            if (association.testcaseId === foreign.testcaseId) {
              expect(association.testcaseTitle).toBeNull();
              expect(association.testcaseExternalId).toBeNull();
            }
            if (association.cycleId === foreign.cycleId) expect(association.cycleName).toBeNull();
          }
        }
        expect(await state()).toEqual(before);
      });

      function gate() {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => { resolve = done; });
        return {
          resolve,
          wait: async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([promise, new Promise<never>((_done, reject) => {
                timer = setTimeout(() => reject(new Error("Database concurrency gate was not reached/released")), 5_000);
              })]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        };
      }

      function observedDatabase(afterQuery: (sql: string, client: PoolClient) => Promise<void>) {
        return new DatabaseService({
          query: pool.query.bind(pool),
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (sql: string, values?: unknown[]) => {
                const result = await client.query(sql, values);
                if (sql === "BEGIN") await client.query("SET LOCAL statement_timeout = '8s'");
                await afterQuery(sql, client);
                return result;
              },
              release: () => client.release()
            };
          }
        } as unknown as Pool);
      }

      it("commits a link first, then lets deletion preserve its historical association", async () => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Link before deletion" });
        const locked = gate();
        const resume = gate();
        let pid = 0;
        const writer = bugService(observedDatabase(async (sql, client) => {
          if (!sql.includes("SELECT id, deleted_at FROM cycles")) return;
          pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          locked.resolve();
          await resume.wait();
        }));
        const linking = writer.legacy.updateBug(userId, String(bug.id), { title: "Linked before deletion", links: [link()] });
        let deleting: Promise<unknown> | undefined;
        try {
          await Promise.race([locked.wait(), linking]);
          deleting = f.legacy.deleteCycle(runId, userId);
          await expectBlockedBy(pid);
          resume.resolve();
          await linking;
          await deleting;
          const saved = await f.legacy.getBug(String(bug.id));
          expect(saved).toMatchObject({ title: "Linked before deletion", links: [{ ...link(), cycleName: expect.stringContaining("(deleted)") }] });
          expect((await setup.query("SELECT deleted_at FROM cycles WHERE id = $1", [runId])).rows[0].deleted_at).not.toBeNull();
        } finally {
          resume.resolve();
          await Promise.allSettled([linking, ...(deleting ? [deleting] : [])]);
        }
      }, 20_000);

      it("does not deadlock association edits with manual writes and member cleanup", async () => {
        await resetRun("Passed", "manual");
        const member = (await setup.query<{ id: string }>(
          "INSERT INTO users (email, name) VALUES ($1,'Relationship cleanup member') RETURNING id", [`bug-lock-${Date.now()}@tesbo.invalid`]
        )).rows[0].id;
        const cleanupLocked = gate(); const resumeCleanup = gate();
        const manualLocked = gate(); const resumeManual = gate();
        let cleanupPid = 0; let manualPid = 0;
        let cleanup: Promise<unknown> | undefined; let manual: Promise<unknown> | undefined; let linking: Promise<unknown> | undefined;
        try {
          await setup.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1,$2,'qa_engineer')", [projectId, member]);
          await seedCleanupAuthority(member);
          const bug = await f.legacy.createBug(projectId, userId, { title: "Three writers" });
          await setup.query("UPDATE bugs SET assignee_id = $2 WHERE id = $1", [bug.id, member]);
          await setup.query("UPDATE executions SET assignee_id = $2 WHERE id = $1", [executionId, member]);
          const cleaner = bugService(observedDatabase(async (sql, client) => {
            if (!sql.includes("UPDATE executions e SET assignee_id = NULL")) return;
            cleanupPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
            cleanupLocked.resolve();
            await resumeCleanup.wait();
          }), false);
          jest.spyOn(cleaner.legacy as unknown as { notifyUsers: () => Promise<void> }, "notifyUsers").mockResolvedValue(undefined);
          cleanup = cleaner.legacy.removeProjectMember(userId, projectId, member);
          await Promise.race([cleanupLocked.wait(), cleanup]);
          const editor = bugService(observedDatabase(async (sql, client) => {
            if (!/FROM cycles.*FOR UPDATE/s.test(sql)) return;
            manualPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
            manualLocked.resolve();
            await resumeManual.wait();
          }));
          manual = editor.legacy.updateExecution(executionId, userId, { status: "Passed" });
          await Promise.race([manualLocked.wait(), manual]);
          resumeManual.resolve();
          await expectBlockedBy(cleanupPid);
          linking = f.legacy.updateBug(userId, String(bug.id), { title: "Concurrent association saved", links: [link()] });
          await expectBlockedBy(manualPid);
          // If linking held the bug before waiting for the cycle, this is the third edge of
          // cleanup(execution -> bug) -> linking(bug -> cycle) -> manual(cycle -> execution).
          resumeCleanup.resolve();
          await Promise.all([cleanup, manual, linking]);
          expect((await f.legacy.getBug(String(bug.id)))).toMatchObject({ title: "Concurrent association saved", assigneeId: null, links: [expect.objectContaining(link())] });
          expect(await executionRow()).toMatchObject({ status: "Passed", assignee_id: null });
          expect((await setup.query("SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, member])).rowCount).toBe(0);
        } finally {
          resumeCleanup.resolve(); resumeManual.resolve();
          await Promise.allSettled([cleanup, manual, linking].filter((promise): promise is Promise<unknown> => !!promise));
          await setup.query("UPDATE bugs SET assignee_id = NULL WHERE project_id = $1 AND assignee_id = $2", [projectId, member]);
          await setup.query("UPDATE executions SET assignee_id = NULL WHERE id = $1 AND assignee_id = $2", [executionId, member]);
          await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, member]);
          await clearCleanupAuthority(member);
          await setup.query("DELETE FROM users WHERE id = $1", [member]);
        }
      }, 20_000);

      it("does not grant a stale historical exemption after concurrent unlink", async () => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Before historical unlink", links: [link()] });
        await f.legacy.deleteCycle(runId, userId);
        const locked = gate(); const resume = gate();
        const editor = bugService(observedDatabase(async (sql) => {
          if (!sql.includes("FOR KEY SHARE OF e")) return;
          locked.resolve();
          await resume.wait();
        }));
        const editing = editor.legacy.updateBug(userId, String(bug.id), { title: "Must not persist stale edit", links: bug.links })
          .then(() => ({ error: undefined }), (error: unknown) => ({ error }));
        try {
          await Promise.race([locked.wait(), editing]);
          await f.legacy.removeBugLink(userId, String(bug.id), String(bug.links[0].id));
          const before = await state();
          resume.resolve();
          expect((await editing).error).toBeInstanceOf(NotFoundException);
          expect(await state()).toEqual(before);
        } finally {
          resume.resolve();
          await editing;
        }
      }, 20_000);

      it.each(["foreign case", "foreign run", "foreign execution", "wrong case", "wrong run", "unknown execution", "malformed UUID"])(
        "rejects %s across create/add/edit without any persisted prefix", async (kind) => {
          const invalid = kind === "foreign case" ? { ...link(), testcaseId: foreign.testcaseId }
            : kind === "foreign run" ? { cycleId: foreign.cycleId }
            : kind === "foreign execution" ? { ...link(), executionId: foreign.executionId }
            : kind === "wrong case" ? { ...link(), testcaseId: sibling.testcaseId }
            : kind === "wrong run" ? { cycleId: sibling.cycleId, executionId }
            : { ...link(), executionId: kind === "malformed UUID" ? "invalid" : "00000000-0000-4000-8000-000000000001" };
          const expected = kind.startsWith("wrong") || kind === "malformed UUID" ? BadRequestException : NotFoundException;
          const bug = await f.legacy.createBug(projectId, userId, { title: "Before rejected edit" });
          for (const operation of [
            () => f.legacy.createBug(projectId, userId, { title: "Rejected create", links: [{ testcaseId: caseId }, invalid] }),
            () => f.legacy.addBugLink(userId, String(bug.id), invalid),
            () => f.legacy.updateBug(userId, String(bug.id), { title: "Must not persist", links: [{ testcaseId: caseId }, invalid] })
          ]) {
            const before = await state();
            f.activity.mockClear(); f.notification.mockClear(); f.bugNotification.mockClear();
            await expect(operation()).rejects.toBeInstanceOf(expected);
            expect(await state()).toEqual(before);
            expect(f.activity).not.toHaveBeenCalled();
            expect(f.notification).not.toHaveBeenCalled();
            expect(f.bugNotification).not.toHaveBeenCalled();
          }
        }
      );

      it("retains exact historical tuples/IDs during metadata edits, but refuses a new link after removal", async () => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Historical association", links: [link()] });
        const original = bug.links[0];
        await f.legacy.deleteCycle(runId, userId);
        const beforeExecution = await executionRow();
        const updated = await f.legacy.updateBug(userId, String(bug.id), { title: "Metadata corrected", links: bug.links });
        expect(updated.links).toMatchObject([{ id: original.id, ...link(), cycleName: expect.stringContaining("(deleted)") }]);
        expect(await executionRow()).toEqual(beforeExecution);
        const removed = await f.legacy.updateBug(userId, String(bug.id), { links: [] });
        expect(removed.links).toEqual([]);
        const before = await state();
        await expect(f.legacy.addBugLink(userId, String(bug.id), { ...link(), id: original.id })).rejects.toBeInstanceOf(NotFoundException);
        expect(await state()).toEqual(before);
      });

      it.each(["case", "run", "execution", "membership"])("rejects an individually inactive %s across create/add/edit", async (target) => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Before inactive-target edit" });
        if (target === "case") await setup.query("UPDATE testcases SET deleted_at = now() WHERE id = $1", [caseId]);
        else if (target === "run") await setup.query("UPDATE cycles SET deleted_at = now() WHERE id = $1", [runId]);
        else if (target === "execution") await setup.query("UPDATE executions SET deleted_at = now() WHERE id = $1", [executionId]);
        else await setup.query("UPDATE cycle_items SET deleted_at = now() WHERE cycle_id = $1", [runId]);
        // Omitting the explicit run must not bypass the execution's actual membership/parent check.
        const invalid = target === "membership" ? { testcaseId: caseId, executionId } : link();
        for (const operation of [
          () => f.legacy.createBug(projectId, userId, { title: "Refused inactive target", links: [sibling, invalid] }),
          () => f.legacy.addBugLink(userId, String(bug.id), invalid),
          () => f.legacy.updateBug(userId, String(bug.id), { title: "Must not persist", links: [sibling, invalid] })
        ]) {
          const before = await state();
          f.activity.mockClear(); f.notification.mockClear(); f.bugNotification.mockClear();
          await expect(operation()).rejects.toBeInstanceOf(NotFoundException);
          expect(await state()).toEqual(before);
          expect(f.activity).not.toHaveBeenCalled();
          expect(f.notification).not.toHaveBeenCalled();
          expect(f.bugNotification).not.toHaveBeenCalled();
        }
      });

      it("serializes concurrent nullable-key adds and reversed multi-run replacements", async () => {
        const first = await f.legacy.createBug(projectId, userId, { title: "Concurrent first" });
        const second = await f.legacy.createBug(projectId, userId, { title: "Concurrent second" });
        await Promise.all([
          f.legacy.addBugLink(userId, String(first.id), { testcaseId: caseId }),
          f.legacy.addBugLink(userId, String(first.id), { testcaseId: caseId })
        ]);
        expect((await f.legacy.getBug(String(first.id))).links).toHaveLength(1);
        await Promise.all([
          f.legacy.updateBug(userId, String(first.id), { links: [link(), sibling] }),
          f.legacy.updateBug(userId, String(second.id), { links: [sibling, link()] })
        ]);
        expect((await f.legacy.getBug(String(first.id))).links).toHaveLength(2);
        expect((await f.legacy.getBug(String(second.id))).links).toHaveLength(2);
      });

      it("rolls back completed metadata and link writes after a later real PostgreSQL error", async () => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Before rollback", links: [{ testcaseId: caseId }] });
        const before = await state();
        const mutationPool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2_000 });
        const checkedOut = new Set<PoolClient>();
        mutationPool.on("acquire", (client) => { checkedOut.add(client); });
        mutationPool.on("release", (_error, client) => { checkedOut.delete(client); });
        let inject = true;
        let completedMetadata = 0;
        let completedLink = 0;
        let pendingTitle: unknown;
        const observing = {
          query: pool.query.bind(pool),
          connect: async () => {
            const client = await mutationPool.connect();
            return {
              query: async (sql: string, values?: unknown[]) => {
                const result = await client.query(sql, values);
                if (inject && /^\s*UPDATE bugs SET/.test(sql)) {
                  completedMetadata += result.rowCount ?? 0;
                  pendingTitle = (await client.query("SELECT title FROM bugs WHERE id = $1", [bug.id])).rows[0].title;
                }
                if (inject && /^\s*INSERT INTO bug_links/.test(sql)) {
                  completedLink += result.rowCount ?? 0;
                  expect((await client.query("SELECT COUNT(*)::int AS count FROM bug_links WHERE bug_id = $1 AND deleted_at IS NULL", [bug.id])).rows[0].count).toBe(2);
                  await client.query("SELECT 1 / 0"); // Native SQLSTATE 22012, after both completed writes.
                }
                return result;
              },
              release: () => client.release()
            };
          }
        } as unknown as Pool;
        const updater = bugService(new DatabaseService(observing));
        const edit = { title: "Pending rollback title", links: [{ testcaseId: caseId }, { testcaseId: sibling.testcaseId }] };
        try {
          await expect(updater.legacy.updateBug(userId, String(bug.id), edit)).rejects.toMatchObject({ code: "22012" });
          expect(completedMetadata).toBe(1);
          expect(completedLink).toBe(1);
          expect(pendingTitle).toBe(edit.title);
          expect(await state()).toEqual(before);
          expect(updater.activity).not.toHaveBeenCalled();
          expect(updater.bugNotification).not.toHaveBeenCalled();
          expect(checkedOut.size).toBe(0);
          inject = false;
          const retry = await updater.legacy.updateBug(userId, String(bug.id), edit);
          expect(retry.links).toHaveLength(2);
          expect((await setup.query("SELECT title FROM bugs WHERE id = $1", [bug.id])).rows[0].title).toBe(edit.title);
          expect(checkedOut.size).toBe(0);
        } finally {
          for (const client of checkedOut) client.release(true);
          await mutationPool.end();
        }
      });

      it("waits for deletion and rejects a newly inactive target without a link or metadata prefix", async () => {
        const bug = await f.legacy.createBug(projectId, userId, { title: "Delete first" });
        const holder = await pool.connect();
        let open = false;
        let outcome: Promise<{ error?: unknown }> | undefined;
        try {
          await holder.query("BEGIN"); open = true;
          await holder.query("SELECT id FROM cycles WHERE id = $1 FOR UPDATE", [runId]);
          const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          outcome = f.legacy.updateBug(userId, String(bug.id), { title: "Rejected rename", links: [link()] }).then(
            () => ({}), (error: unknown) => ({ error })
          );
          await expectBlockedBy(pid);
          await holder.query("UPDATE cycles SET deleted_at = now() WHERE id = $1", [runId]);
          await holder.query("UPDATE cycle_items SET deleted_at = now() WHERE cycle_id = $1", [runId]);
          await holder.query("UPDATE executions SET deleted_at = now() WHERE id = $1", [executionId]);
          await holder.query("COMMIT"); open = false;
          const expected = await state();
          expect((await outcome).error).toBeInstanceOf(NotFoundException);
          expect(await state()).toEqual(expected);
        } finally {
          if (open) await holder.query("ROLLBACK");
          holder.release();
          if (outcome) await outcome;
        }
      });
    });

    it.each(["create", "add"] as const)("rolls back the actual %s association transaction on a link SQL failure, preserving all execution evidence", async operation => {
      await resetRun("Passed", "manual");
      const existing = operation === "add" ? await bugService().legacy.createBug(projectId,userId,{ title: "Existing bug before failed link" }) : null;
      const db = new DatabaseService(pool), transaction = db.transaction.bind(db), f = bugService(db);
      const persisted = async () => ({
        evidence: await executionEvidence(),
        bugs: (await setup.query("SELECT * FROM bugs WHERE project_id=$1 ORDER BY id",[projectId])).rows,
        links: (await setup.query("SELECT bl.* FROM bug_links bl JOIN bugs b ON b.id=bl.bug_id WHERE b.project_id=$1 ORDER BY bl.id",[projectId])).rows
      });
      const before = await persisted();
      const fault = jest.spyOn(db,"transaction").mockImplementation(work => transaction(async client => {
        const runner = new Proxy(client, { get(target,key) {
          if (key === "query") return async (sql: string, values?: unknown[]) => {
            const result = await target.query(sql,values);
            if (/^\s*INSERT INTO bug_links/.test(sql)) await target.query("SELECT 1 / 0");
            return result;
          };
          const value = Reflect.get(target,key);
          return typeof value === "function" ? value.bind(target) : value;
        } });
        return work(runner);
      }));
      const write = () => operation === "create"
        ? f.legacy.createBug(projectId,userId,{ title: "Atomic bug with link", links: [link()] })
        : f.legacy.addBugLink(userId,String(existing!.id),link());
      await expect(write()).rejects.toMatchObject({ code: "22012" });
      expect(await persisted()).toEqual(before);
      expect(f.activity).not.toHaveBeenCalled();
      expect(f.notification).not.toHaveBeenCalled();
      expect(f.bugNotification).not.toHaveBeenCalled();
      fault.mockRestore();
      const saved = await write();
      expect(saved.links).toEqual(expect.arrayContaining([expect.objectContaining(link())]));
      expect(await executionEvidence()).toEqual(before.evidence);
    });

    it("records a direct failure through the explicit native result writer and keeps finalized automation protected", async () => {
      await resetRun("Untested");
      const f = bugService(), before = await executionEvidence();
      const bug = await f.legacy.createBug(projectId,userId,{ title: "Observed condition failure", links: [link()] });
      expect(await executionEvidence()).toEqual(before);
      await f.legacy.updateExecution(executionId,userId,{ status: "Failed", actualResult: "Step 1 expected condition was violated; evidence recorded by the tester" });
      const recorded = await executionRow();
      expect(recorded).toMatchObject({ status: "Failed", executed_by: userId,
        actual_result: "Step 1 expected condition was violated; evidence recorded by the tester" });
      expect(recorded.executed_at).not.toEqual(before.result.executed_at);
      expect(f.activity.mock.calls.filter(call => call[2] === "execution_updated")).toHaveLength(1);
      expect(f.notification).toHaveBeenCalledTimes(1);
      await f.legacy.addBugLink(userId,String(bug.id),link());
      expect(await executionRow()).toEqual(recorded);
      expect(await svc.closeRun(userId, { kind: "human_session" }, projectId,runId,{ status: "completed" })).toMatchObject({ summary: { passed: 0, failed: 1, total: 1 } });
      const sealed = await executionEvidence();
      await expect(f.legacy.updateExecution(executionId,userId,{ status: "Passed" })).rejects.toBeInstanceOf(ConflictException);
      expect(await executionEvidence()).toEqual(sealed);
    });

    it.each([
      ["Passed", "completed"], ["Failed", "completed"],
      ["Passed", "incomplete"], ["Failed", "incomplete"]
    ])("keeps create/add associations without changing sealed %s / %s results", async (status, closeStatus) => {
      await resetRun(status);
      const closed = await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: closeStatus });
      const before = await executionEvidence();
      const f = bugService();
      const created = await f.legacy.createBug(projectId, userId, { title: "Sealed create", links: [link()] });
      expect(created.links).toEqual(expect.arrayContaining([expect.objectContaining(link())]));
      const existing = await f.legacy.createBug(projectId, userId, { title: "Sealed late link" });
      const added = await f.legacy.addBugLink(userId, String(existing.id), link());
      expect(added.links).toEqual(expect.arrayContaining([expect.objectContaining(link())]));
      await f.legacy.addBugLink(userId, String(existing.id), link());
      expect(await executionEvidence()).toEqual(before);
      expect(await svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: closeStatus })).toEqual({ ...closed, alreadyClosed: true });
      expect(f.activity.mock.calls.filter((call) => call[2] === "execution_updated")).toHaveLength(0);
      expect(f.notification).not.toHaveBeenCalled();
    });

    it.each([
      ["manual", "Planning"], ["manual", "In Progress"], ["manual", "Completed"], ["automation", "In Progress"]
    ])("preserves full execution evidence and duplicate no-churn for %s / %s", async (source, runStatus) => {
      await resetRun("Passed", source, runStatus);
      if (source === "manual" && runStatus === "Completed") {
        await setup.query("UPDATE cycles SET closed_at = now() WHERE id = $1", [runId]);
      }
      const before = await executionEvidence();
      const f = bugService();
      const created = await f.legacy.createBug(projectId, userId, { title: "Writable link", links: [link()] });
      expect(created.links).toEqual(expect.arrayContaining([expect.objectContaining(link())]));
      expect(await executionEvidence()).toEqual(before);
      await Promise.all([
        f.legacy.addBugLink(userId, String(created.id), link()),
        f.legacy.addBugLink(userId, String(created.id), link())
      ]);
      expect(await executionEvidence()).toEqual(before);
      expect((await f.legacy.getBug(String(created.id))).links).toHaveLength(1);
      expect(f.activity.mock.calls.filter((call) => call[2] === "execution_updated")).toHaveLength(0);
      expect(f.notification).not.toHaveBeenCalled();
    });

    it("persists simultaneous first-time links without inventing a result transition", async () => {
      await resetRun();
      const before = await executionEvidence();
      const f = bugService();
      const first = await f.legacy.createBug(projectId, userId, { title: "Concurrent first" });
      const second = await f.legacy.createBug(projectId, userId, { title: "Concurrent second" });
      await Promise.all([
        f.legacy.addBugLink(userId, String(first.id), link()),
        f.legacy.addBugLink(userId, String(second.id), link())
      ]);
      expect(await executionEvidence()).toEqual(before);
      expect((await f.legacy.getBug(String(first.id))).links).toHaveLength(1);
      expect((await f.legacy.getBug(String(second.id))).links).toHaveLength(1);
      expect(f.activity.mock.calls.filter((call) => call[2] === "execution_updated")).toHaveLength(0);
      expect(f.notification).not.toHaveBeenCalled();
    });

    it("waits behind close, then keeps the association without changing the verdict", async () => {
      await resetRun();
      const before = await executionEvidence();
      const f = bugService();
      const bug = await f.legacy.createBug(projectId, userId, { title: "Close first" });
      // Existing binding ensures the wait is the association owner's target lock, not FK insertion.
      await setup.query("INSERT INTO bug_links (bug_id, testcase_id, cycle_id, execution_id) VALUES ($1,$2,$3,$4)",
        [bug.id, caseId, runId, executionId]);
      const closer = await pool.connect();
      let request: Promise<unknown> | undefined;
      let open = false;
      try {
        await closer.query("BEGIN");
        open = true;
        await closer.query("SELECT id FROM cycles WHERE id = $1 FOR UPDATE", [runId]);
        let settled = false;
        request = f.legacy.addBugLink(userId, String(bug.id), link()).finally(() => { settled = true; });
        const holderPid = (await closer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await expectBlockedBy(holderPid);
        expect(settled).toBe(false);
        // A real earlier close writes while holding the production parent lock.
        await closer.query("UPDATE cycles SET status = 'Completed', closed_at = now(), close_status = 'completed' WHERE id = $1", [runId]);
        await closer.query("COMMIT");
        open = false;
        await request;
        const after = await executionEvidence();
        expect(after.result).toEqual(before.result);
        expect(after.items).toEqual(before.items);
        expect((await f.legacy.getBug(String(bug.id))).links).toHaveLength(1);
        expect(f.notification).not.toHaveBeenCalled();
      } finally {
        if (open) await closer.query("ROLLBACK");
        closer.release();
        if (request) await request.catch(() => undefined);
      }
    });

    it("makes close wait for the association commit and count the original observed result", async () => {
      await resetRun();
      const before = await executionEvidence();
      let written!: () => void;
      const didWrite = new Promise<void>((resolve) => { written = resolve; });
      let resume!: () => void;
      let writerPid = 0;
      const mayCommit = new Promise<void>((resolve) => { resume = resolve; });
      const observedPool = new Pool({ connectionString: url, max: 1 });
      const connect = observedPool.connect.bind(observedPool);
      // Forward real queries, pausing after the production relationship INSERT, while it owns
      // the same parent target lock as close. No execution update is part of this transaction.
      const observingPool = {
        query: observedPool.query.bind(observedPool),
        connect: async () => {
          const client = await connect();
          return {
            query: async (sql: string, params?: unknown[]) => {
              const result = await client.query(sql, params);
              if (/^\s*INSERT INTO bug_links/.test(sql)) {
                expect(result.rowCount).toBe(1);
                writerPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
                written();
                await mayCommit;
              }
              return result;
            },
            release: () => client.release()
          };
        }
      } as unknown as Pool;
      const f = bugService(new DatabaseService(observingPool));
      let linked: Promise<unknown> | undefined;
      let closed: ReturnType<AutomationService["closeRun"]> | undefined;
      try {
        linked = f.legacy.createBug(projectId, userId, { title: "Link first", links: [link()] });
        // Race against request completion so an early failure cannot hang the latch.
        await Promise.race([didWrite, linked.then(() => { throw new Error("Expected a completed association write"); })]);
        expect(await executionEvidence()).toEqual(before);
        let settled = false;
        closed = svc.closeRun(userId, { kind: "human_session" }, projectId, runId, { status: "completed" }).finally(() => { settled = true; });
        await expectBlockedBy(writerPid);
        expect(settled).toBe(false);
        resume();
        await linked;
        const result = await closed;
        expect(result).toMatchObject({ summary: { passed: 1, failed: 0, total: 1 } });
        const after = await executionEvidence();
        expect(after.result).toEqual(before.result);
        expect(after.items).toEqual(before.items);
        expect(f.activity.mock.calls.filter(call => call[2] === "execution_updated")).toHaveLength(0);
        expect(f.notification).not.toHaveBeenCalled();
        expect(observedPool.idleCount).toBe(observedPool.totalCount);
      } finally {
        resume();
        if (linked) await linked.catch(() => undefined);
        if (closed) await closed.catch(() => undefined);
        await observedPool.end();
      }
    });
  });

  it.each(["Failed", "Skipped", "assignment"])("rolls back every REST bulk %s write on a later native SQL failure, without publishing success effects", async (mode) => {
    const kind = mode === "assignment" ? "assignment" : "status";
    const status = mode === "assignment" ? "Failed" : mode;
    const batchRun = (await setup.query<{ id: string }>("INSERT INTO cycles (project_id, name, source) VALUES ($1,'Bulk characterization','manual') RETURNING id", [projectId])).rows[0].id;
    const ids: string[] = [];
    const cases: string[] = [];
    const observed = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
    const writes: string[] = [];
    observed.on("connect", (client) => {
      const original = client.query.bind(client);
      const execute = original as (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
      client.query = ((sql: string, values?: unknown[], callback?: (error: Error, result: QueryResult) => void) => {
        if (callback) return original(sql, values ?? [], callback);
        return (async () => {
          const result = await execute(sql, values);
          if (/^\s*UPDATE executions SET status=COALESCE/.test(sql)) {
            writes.push(String(values?.[0]));
            if (writes.length === 2) await execute("SELECT 1 / 0");
          }
          return result;
        })();
      }) as typeof client.query;
    });
    const legacy = makeLegacy(new DatabaseService(observed));
    jest.spyOn(legacy as unknown as { requireCycleAccess: () => Promise<string> }, "requireCycleAccess").mockResolvedValue(projectId);
    jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({} as never);
    const activity = jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
    const notification = jest.spyOn(legacy as unknown as { notifyExecutionChange: () => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
    const summary = jest.spyOn(legacy as unknown as { notifyBulkStatusChange: () => Promise<void> }, "notifyBulkStatusChange").mockResolvedValue(undefined);
    try {
      for (let index = 0; index < 2; index++) {
        const testcase = (await setup.query<{ id: string }>("INSERT INTO testcases (project_id, external_id, title) VALUES ($1,$2,'Bulk case') RETURNING id", [projectId, `BULK-${kind}-${index}`])).rows[0].id;
        cases.push(testcase);
        const item = (await setup.query<{ id: string }>("INSERT INTO cycle_items (cycle_id, testcase_id, position) VALUES ($1,$2,$3) RETURNING id", [batchRun, testcase, index])).rows[0].id;
        ids.push((await setup.query<{ id: string }>("INSERT INTO executions (cycle_item_id, status, assignee_id) VALUES ($1,'Passed',$2) RETURNING id", [item, userId])).rows[0].id);
      }
      const rows = async () => (await setup.query("SELECT * FROM executions WHERE id = ANY($1::uuid[]) ORDER BY id", [ids])).rows;
      const before = await rows();
      const call = kind === "status"
        ? legacy.bulkUpdateExecutionStatus(batchRun, userId, { executionIds: ids, status })
        : legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids, assigneeId: null });
      await expect(call).rejects.toMatchObject({ code: "22012" });
      expect(writes).toHaveLength(2); // Selection resolution does not promise input order.
      expect([...writes].sort()).toEqual([...ids].sort());
      expect(await rows()).toEqual(before); // Includes the formerly committed first row and all timestamps.
      expect(activity).not.toHaveBeenCalled();
      expect(notification).not.toHaveBeenCalled();
      expect(summary).not.toHaveBeenCalled();
      expect(observed.idleCount).toBe(observed.totalCount);
      const retried = kind === "status"
        ? await legacy.bulkUpdateExecutionStatus(batchRun, userId, { executionIds: ids, status })
        : await legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids, assigneeId: null });
      expect(retried.updated).toBe(2);
      for (const row of await rows()) expect(row).toMatchObject(kind === "status" ? { status, assignee_id: userId } : { status: "Passed", assignee_id: null });
      expect(activity).toHaveBeenCalledTimes(2);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM executions WHERE id = ANY($1::uuid[])", [ids]);
      await setup.query("DELETE FROM cycle_items WHERE cycle_id = $1", [batchRun]);
      await setup.query("DELETE FROM cycles WHERE id = $1", [batchRun]);
      await setup.query("DELETE FROM testcases WHERE id = ANY($1::uuid[])", [cases]);
    }
  });

  describe("atomic REST execution batch workflows", () => {
    let batchRun: string;
    let cases: string[];
    let ids: string[];
    let legacy: LegacyService;
    let activity: jest.SpyInstance;
    let notification: jest.SpyInstance;
    let summary: jest.SpyInstance;
    const assignee = "3cb006c6-102c-42ec-998f-4392238d3134";

    beforeAll(async () => {
      await setup.query("INSERT INTO users (id, email, name) VALUES ($1,'ci-bulk-assignee@tesbo.invalid','Bulk assignee')", [assignee]);
    });
    afterAll(async () => {
      await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, assignee]);
      await setup.query("DELETE FROM users WHERE id = $1", [assignee]);
    });
    beforeEach(async () => {
      cases = []; ids = [];
      await setup.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1,$2,'qa_engineer') ON CONFLICT DO NOTHING", [projectId, assignee]);
      batchRun = (await setup.query<{ id: string }>("INSERT INTO cycles (project_id, name, source) VALUES ($1,'Atomic batch workflow','automation') RETURNING id", [projectId])).rows[0].id;
      for (let index = 0; index < 3; index++) {
        const testcase = (await setup.query<{ id: string }>("INSERT INTO testcases (project_id, external_id, title) VALUES ($1,$2,'Batch workflow case') RETURNING id", [projectId, `BAT-TC-${index}`])).rows[0].id;
        cases.push(testcase);
        const item = (await setup.query<{ id: string }>("INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1,$2,'Batch workflow snapshot',$3) RETURNING id", [batchRun, testcase, index])).rows[0].id;
        ids.push((await setup.query<{ id: string }>("INSERT INTO executions (cycle_item_id, status, executed_by, executed_at, actual_result, defect_key, defect_url, assignee_id) VALUES ($1,'Passed',$2,'2026-01-01T00:00:00Z','Preserved notes','OLD-1','https://tesbo.invalid/old',$3) RETURNING id", [item, userId, assignee])).rows[0].id);
      }
      legacy = makeLegacy(new DatabaseService(pool));
      jest.spyOn(legacy as unknown as { requireCycleAccess: () => Promise<string> }, "requireCycleAccess").mockResolvedValue(projectId);
      jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({} as never);
      activity = jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
      notification = jest.spyOn(legacy as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
      summary = jest.spyOn(legacy as unknown as { notifyBulkStatusChange: (...args: unknown[]) => Promise<void> }, "notifyBulkStatusChange").mockResolvedValue(undefined);
    });
    afterEach(async () => {
      await setup.query("DELETE FROM executions WHERE id = ANY($1::uuid[])", [ids]);
      await setup.query("DELETE FROM cycle_items WHERE cycle_id = $1", [batchRun]);
      await setup.query("DELETE FROM cycles WHERE id = $1", [batchRun]);
      await setup.query("DELETE FROM testcases WHERE id = ANY($1::uuid[])", [cases]);
    });
    const rows = async () => (await setup.query("SELECT * FROM executions WHERE id = ANY($1::uuid[]) ORDER BY id", [ids])).rows;
    const apply = (kind: string, selected = ids.slice(0, 2)) => kind === "status"
      ? legacy.bulkUpdateExecutionStatus(batchRun, userId, { executionIds: selected, status: "Failed" })
      : legacy.bulkAssignExecutions(batchRun, userId, { executionIds: selected, assigneeId: null });
    async function waitForBlocker(pid: number) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if ((await setup.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`No PostgreSQL lock waiter behind ${pid}`);
    }

    it.each(["status", "assignment"])("commits the entire %s selection before events, retaining unselected rows and manual correction behavior", async (kind) => {
      await setup.query("UPDATE cycles SET source = 'manual', status = 'Completed', closed_at = now() WHERE id = $1", [batchRun]);
      const before = await rows();
      let expected: Record<string, unknown> = kind === "status" ? { status: "Failed" } : { assignee_id: null };
      notification.mockImplementation(async () => {
        // Independent connection sees BOTH changes before the very first notification.
        const stored = await rows();
        for (const id of ids.slice(0, 2)) expect(stored.find((row) => row.id === id)).toMatchObject(expected);
      });
      expect(await apply(kind)).toMatchObject({ updated: 2 });
      const after = await rows();
      expect(after.find((row) => row.id === ids[2])).toEqual(before.find((row) => row.id === ids[2]));
      for (const id of ids.slice(0, 2)) {
        const old = before.find((row) => row.id === id)!;
        expect(after.find((row) => row.id === id)).toMatchObject({ actual_result: old.actual_result, executed_by: old.executed_by, defect_key: old.defect_key, defect_url: old.defect_url });
        if (kind === "assignment") expect(after.find((row) => row.id === id)?.executed_at).toEqual(old.executed_at);
      }
      expect(activity).toHaveBeenCalledTimes(2);
      expect(notification).toHaveBeenCalledTimes(2);
      expect(summary).not.toHaveBeenCalled();
      // Returning to a non-failing status preserves assignments/notes and clears legacy defect fields.
      expected = { status: "Skipped" };
      await legacy.bulkUpdateExecutionStatus(batchRun, userId, { executionIds: ids.slice(0, 2), status: "Skipped" });
      for (const row of await rows()) if (ids.slice(0, 2).includes(row.id)) expect(row).toMatchObject({ status: "Skipped", actual_result: "Preserved notes", defect_key: null, defect_url: null });
      expect(summary).toHaveBeenCalledTimes(1);
      expect(notification.mock.calls.slice(-2).every((call) => (call[3] as { quietStatus?: boolean }).quietStatus)).toBe(true);
      expected = { status: "Skipped", assignee_id: assignee };
      await legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids.slice(0, 2), assigneeId: assignee });
      for (const row of await rows()) if (ids.slice(0, 2).includes(row.id)) expect(row).toMatchObject({ status: "Skipped", assignee_id: assignee });
    });

    it.each(["status", "assignment"])("rejects malformed, duplicate, missing, wrong-run and inactive %s selections before any writes/events", async (kind) => {
      const invalid = [[], [ids[0], ids[0]], [ids[0], "bad-id"], [ids[0], "00000000-0000-4000-8000-000000000001"], [ids[0], executionId]];
      for (const selected of invalid) {
        const before = await rows();
        await expect(apply(kind, selected)).rejects.toBeInstanceOf(selected.length ? NotFoundException : BadRequestException);
        expect(await rows()).toEqual(before);
      }
      for (const table of ["executions", "cycle_items"]) {
        const item = (await setup.query<{ cycle_item_id: string }>("SELECT cycle_item_id FROM executions WHERE id = $1", [ids[1]])).rows[0].cycle_item_id;
        const target = table === "executions" ? ids[1] : item;
        await setup.query(`UPDATE ${table} SET deleted_at = now() WHERE id = $1`, [target]);
        const before = await rows();
        await expect(apply(kind)).rejects.toBeInstanceOf(NotFoundException);
        expect(await rows()).toEqual(before);
        await setup.query(`UPDATE ${table} SET deleted_at = NULL WHERE id = $1`, [target]);
      }
      expect(activity).not.toHaveBeenCalled(); expect(notification).not.toHaveBeenCalled(); expect(summary).not.toHaveBeenCalled();
    });

    it("refuses invalid/non-member assignees without changing any selected rows or emitting events", async () => {
      const before = await rows();
      await expect(legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids, assigneeId: "bad-id" })).rejects.toBeInstanceOf(NotFoundException);
      await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, assignee]);
      await expect(legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids, assigneeId: assignee })).rejects.toBeInstanceOf(BadRequestException);
      expect(await rows()).toEqual(before);
      expect(activity).not.toHaveBeenCalled(); expect(notification).not.toHaveBeenCalled();
    });

    it("serializes bulk assignment with actual project-member removal without leaving a dangling assignment", async () => {
      await setup.query("UPDATE cycles SET source = 'manual' WHERE id = $1", [batchRun]);
      // Keep the batch writer's established access double. The separate member
      // remover must exercise both its real preliminary and current authority.
      const remover = makeLegacy(new DatabaseService(pool));
      jest.spyOn(remover, "logProjectActivity").mockResolvedValue(undefined);
      jest.spyOn(remover as unknown as { notifyUsers: (...args: unknown[]) => Promise<void> }, "notifyUsers").mockResolvedValue(undefined);
      const writer = legacy as unknown as { writeExecution: (client: PoolClient, ...args: unknown[]) => Promise<unknown> };
      const original = writer.writeExecution.bind(writer);
      let locked!: () => void; const didWrite = new Promise<void>((resolve) => { locked = resolve; });
      let resume!: () => void; const mayFinish = new Promise<void>((resolve) => { resume = resolve; });
      let count = 0; let pid = 0;
      jest.spyOn(writer, "writeExecution").mockImplementation(async (client, ...args) => {
        const result = await original(client, ...args);
        if (++count === 1) { pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid; locked(); await mayFinish; }
        return result;
      });
      let writing: ReturnType<LegacyService["bulkAssignExecutions"]> | undefined;
      let removing: Promise<void> | undefined;
      try {
        await seedCleanupAuthority(assignee);
        writing = legacy.bulkAssignExecutions(batchRun, userId, { executionIds: ids.slice(0, 2), assigneeId: assignee });
        await Promise.race([didWrite, writing.then(() => { throw new Error("Batch did not reach the barrier"); })]);
        removing = remover.removeProjectMember(userId, projectId, assignee);
        void removing.catch(() => undefined);
        await waitForBlocker(pid);
        resume(); await writing; await removing;
        expect((await rows()).every((row) => row.assignee_id === null)).toBe(true);
        expect((await setup.query("SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, assignee])).rowCount).toBe(0);
      } finally {
        resume(); await writing?.catch(() => undefined); await removing?.catch(() => undefined);
        await clearCleanupAuthority(assignee);
      }
    }, 15_000);

    it.each(["status", "assignment"])("waits for actual automation closure then refuses the entire %s batch", async (kind) => {
      const observed = new Pool({ connectionString: url, max: 1 });
      let locked!: () => void; const didLock = new Promise<void>((resolve) => { locked = resolve; });
      let resume!: () => void; const mayClose = new Promise<void>((resolve) => { resume = resolve; });
      let pid = 0;
      observed.on("connect", (client) => {
        const original = client.query.bind(client);
        const execute = original as (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
        client.query = ((sql: string, values?: unknown[], callback?: (error: Error, result: QueryResult) => void) => {
          if (callback) return original(sql, values ?? [], callback);
          return (async () => {
            const result = await execute(sql, values);
            // Observe the scoped parent row lock, not a particular projection of its columns.
            if (/^\s*SELECT\s+[^;]+?\s+FROM\s+cycles\s+WHERE\s+id\s*=\s*\$1\s+AND\s+project_id\s*=\s*\$2\s+AND\s+deleted_at\s+IS\s+NULL\s+FOR\s+UPDATE\s*$/i.test(sql) &&
                values?.[0] === batchRun && values?.[1] === projectId) {
              pid = Number((await execute("SELECT pg_backend_pid() AS pid")).rows[0].pid); locked(); await mayClose;
            }
            return result;
          })();
        }) as typeof client.query;
      });
      const closer = new AutomationService(new DatabaseService(observed), { requireProjectAccess: async () => ({}), requireCurrentProjectAuthority: async () => ({}), logProjectActivity: async () => undefined } as unknown as LegacyService, {} as PlanLimitsService, {} as StorageService);
      let pending: Promise<unknown> | undefined;
      const closing = closer.closeRun(userId, { kind: "human_session" }, projectId, batchRun, { status: "incomplete" });
      try {
        await Promise.race([didLock, closing.then(() => { throw new Error("Close did not reach the barrier"); })]);
        const before = await rows();
        pending = apply(kind).then(() => null, (error: unknown) => error);
        await waitForBlocker(pid);
        resume(); await closing;
        expect(await pending).toBeInstanceOf(ConflictException);
        expect(await rows()).toEqual(before);
        expect(activity).not.toHaveBeenCalled(); expect(notification).not.toHaveBeenCalled();
      } finally { resume(); await closing.catch(() => undefined); if (pending) await pending; await observed.end(); }
    }, 15_000);

    it.each(["status", "assignment"])("makes real automation close wait until all %s writes commit", async (kind) => {
      const writer = legacy as unknown as { writeExecution: (client: PoolClient, ...args: unknown[]) => Promise<unknown> };
      const original = writer.writeExecution.bind(writer);
      let locked!: () => void; const didWrite = new Promise<void>((resolve) => { locked = resolve; });
      let resume!: () => void; const mayFinish = new Promise<void>((resolve) => { resume = resolve; });
      let count = 0; let pid = 0;
      jest.spyOn(writer, "writeExecution").mockImplementation(async (client, ...args) => {
        const result = await original(client, ...args);
        if (++count === 1) { pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid; locked(); await mayFinish; }
        return result;
      });
      let closing: ReturnType<AutomationService["closeRun"]> | undefined;
      const writing = apply(kind);
      try {
        await Promise.race([didWrite, writing.then(() => { throw new Error("Batch did not reach the barrier"); })]);
        const before = await rows();
        expect(before.every((row) => row.status === "Passed" && row.assignee_id === assignee)).toBe(true); // No visible prefix.
        closing = svc.closeRun(userId, { kind: "human_session" }, projectId, batchRun, { status: "completed" });
        await waitForBlocker(pid);
        resume(); await writing;
        expect(await closing).toMatchObject({ summary: kind === "status" ? { failed: 2, passed: 1, total: 3 } : { passed: 3, total: 3 } });
        const sealed = await rows();
        await expect(apply(kind)).rejects.toBeInstanceOf(ConflictException);
        expect(await rows()).toEqual(sealed);
      } finally { resume(); await writing.catch(() => undefined); if (closing) await closing.catch(() => undefined); }
    }, 15_000);
  });

  const rejectedHistoryText: Array<{ label: string; run?: Record<string, unknown>; result?: Record<string, unknown> }> = [
    { label: "run.tags[1]", run: { tags: ["valid", "bad\u0000tag"] } },
    { label: "results[1].actualResult", result: { actualResult: "bad\u0000result" } },
    { label: "results[1].errorMessage", result: { errorMessage: "bad\u0000message" } },
    { label: "results[1].errorStack", result: { errorStack: "bad\u0000stack" } },
    { label: "results[1].stepResults[0].comment", result: { stepResults: [{ position: 1, status: "Failed", comment: "bad\u0000step" }] } },
    { label: "results[1].history[0].comment", result: { history: [{ status: "Passed", comment: "bad\u0000history" }] } },
    { label: "results[1].history[0].errorStack", result: { history: [{ status: "Passed", errorStack: "bad\u0000stack" }] } }
  ];

  it.each(rejectedHistoryText)("refuses U+0000 at $label with a field-specific 400 and persisted domain state unchanged", async (invalid) => {
    await setup.query("UPDATE cycles SET source = 'automation', closed_at = NULL, close_status = NULL, status = 'In Progress' WHERE id = $1", [runId]);
    const state = async () => ({
      run: (await setup.query("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
      executions: (await setup.query("SELECT e.* FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id WHERE ci.cycle_id = $1 ORDER BY e.id", [runId])).rows,
      snapshots: (await setup.query("SELECT * FROM cycle_items WHERE cycle_id = $1 ORDER BY id", [runId])).rows,
      audit: (await setup.query("SELECT * FROM audit_logs WHERE project_id = $1 ORDER BY id", [projectId])).rows,
      attachments: (await setup.query("SELECT * FROM attachments WHERE project_id = $1 ORDER BY id", [projectId])).rows
    });
    const before = await state();
    const legacy = makeLegacy(new DatabaseService(pool));
    // Authorization is owned separately by genuine-session smoke; this oracle observes real persistence.
    jest.spyOn(legacy as unknown as { requireCycleAccess: (...args: unknown[]) => Promise<string> }, "requireCycleAccess").mockResolvedValue(projectId);
    jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({ caller_role: "owner" } as never);
    const activity = jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
    const error = await legacy.importRunHistory(userId, runId, {
      run: { tags: ["Must not persist"], timeSpentMs: 321, ...invalid.run },
      results: [
        { testcaseId: caseId, status: "Failed", actualResult: "Valid preceding row must not persist" },
        { testcaseId: "66666666-6666-4666-8666-666666666666", ...invalid.result }
      ],
      refreshSnapshots: true
    }).then(() => null, (failure: unknown) => failure);
    expect(await state()).toEqual(before);
    expect(activity).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({ error: `${invalid.label} must not contain U+0000` });
  });

  it.each(["run", "execution", "snapshot"])("rolls back historical import after the completed %s write and a later native PostgreSQL failure", async (failureStage) => {
    // Committed, dedicated fixtures: the independent setup connection must be
    // able to observe any accidentally committed prefix of the import.
    await setup.query(
      "UPDATE cycles SET status = 'In Progress', closed_at = NULL, close_status = NULL, ended_at = NULL, time_spent_ms = 10, tags = ARRAY['rollback-baseline'] WHERE id = $1",
      [runId]
    );
    await setup.query("UPDATE executions SET status = 'Passed', actual_result = 'Before failed import' WHERE id = $1", [executionId]);
    await setup.query("UPDATE cycle_items SET snapshot_title = 'Before snapshot refresh' WHERE cycle_id = $1", [runId]);

    type Read = (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
    const readPersisted = async (read: Read = (sql, values) => setup.query(sql, values)) => ({
      run: (await read("SELECT * FROM cycles WHERE id = $1", [runId])).rows,
      executions: (await read(
        "SELECT e.* FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id WHERE ci.cycle_id = $1 ORDER BY e.id", [runId]
      )).rows,
      snapshots: (await read("SELECT * FROM cycle_items WHERE cycle_id = $1 ORDER BY id", [runId])).rows,
      audit: (await read("SELECT * FROM audit_logs WHERE project_id = $1 ORDER BY id", [projectId])).rows,
      attachments: (await read("SELECT * FROM attachments WHERE project_id = $1 ORDER BY id", [projectId])).rows
    });
    const before = await readPersisted();
    expect(before.run).toHaveLength(1);
    expect(before.executions).toHaveLength(1);
    expect(before.snapshots).toHaveLength(1);

    const completedWrites: { stage: string; rowCount: number | null; pending: Awaited<ReturnType<typeof readPersisted>> }[] = [];
    let inject = true;
    // Keep the production transaction implementation, including BEGIN, ROLLBACK
    // and release. Observe actual completed SQL, never substitute a mock result.
    // This pool is used only by the importer's promise-based transaction queries.
    // One connection also makes a successful retry check for an aborted/leaked client.
    const importPool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
    const checkedOut = new Set<PoolClient>();
    importPool.on("acquire", (client) => { checkedOut.add(client); });
    importPool.on("release", (_error, client) => { checkedOut.delete(client); });
    importPool.on("connect", (client) => {
      const execute = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
      client.query = (async (sql: string, values?: unknown[]) => {
        const result = await execute(sql, values);
        const stage = /^\s*UPDATE cycles SET\b/i.test(sql) ? "run"
          : /^\s*WITH input AS\b/i.test(sql) && /UPDATE executions e SET/.test(sql) ? "execution"
          : /^\s*UPDATE cycle_items ci SET\b/i.test(sql) ? "snapshot" : null;
        if (inject && stage) {
          completedWrites.push({ stage, rowCount: result.rowCount, pending: await readPersisted(execute) });
          // Reuse the existing bug-link rollback owner's native SQL fault pattern.
          // Forward each production write first, then fail on this same transaction client.
          // Invalid user text is a separate validation oracle, not this rollback trigger.
          if (stage === failureStage) await execute("SELECT 1 / 0");
        }
        return result;
      }) as typeof client.query;
    });
    const legacy = makeLegacy(new DatabaseService(importPool));
    jest.spyOn(legacy as unknown as { requireCycleAccess: (...args: unknown[]) => Promise<string> }, "requireCycleAccess")
      .mockResolvedValue(projectId);
    jest.spyOn(legacy, "requireProjectAccess").mockResolvedValue({ caller_role: "owner" } as never);
    const activity = jest.spyOn(legacy, "logProjectActivity").mockResolvedValue(undefined);
    const runUpdate = { tags: ["rollback-pending"], timeSpentMs: 123 };
    const resultUpdate = {
      testcaseId: caseId, status: "Failed", actualResult: "Imported result", durationMs: 42,
      history: [{ status: "Passed", comment: "Prior attempt" }],
      stepResults: [{ position: 1, status: "Failed", comment: "Imported step" }]
    };

    try {
      await expect(legacy.importRunHistory(userId, runId, {
        run: runUpdate,
        results: [resultUpdate],
        refreshSnapshots: true
      })).rejects.toMatchObject({ code: "22012" });

      expect(completedWrites.map((write) => write.stage)).toEqual(["run", "execution", "snapshot"].slice(0, ["run", "execution", "snapshot"].indexOf(failureStage) + 1));
      for (const write of completedWrites) {
        expect(write.rowCount).toBe(1);
        expect(write.pending.run[0]).toMatchObject({
          tags: ["rollback-pending"], status: "In Progress", source: "automation", closed_at: null, close_status: null
        });
        expect(Number(write.pending.run[0].time_spent_ms)).toBe(123);
        if (write.stage !== "run") expect(write.pending.executions[0]).toMatchObject({
          status: "Failed", actual_result: resultUpdate.actualResult, duration_ms: resultUpdate.durationMs,
          history: resultUpdate.history, step_results: resultUpdate.stepResults
        });
        if (write.stage === "snapshot") expect(write.pending.snapshots[0].snapshot_title).toBe("Closure case");
      }
      // Full persisted rows include lifecycle fields, result/history/step data,
      // snapshots and timestamps; inspect them outside the failed transaction.
      expect(await readPersisted()).toEqual(before);
      expect(activity).not.toHaveBeenCalled();
      expect(checkedOut.size).toBe(0);

      inject = false;
      const retried = await legacy.importRunHistory(userId, runId, {
        run: runUpdate, results: [resultUpdate], refreshSnapshots: true
      });
      expect(retried).toMatchObject({ applied: 1, unmatched: [], refreshedSnapshots: 1 });
      expect(activity).toHaveBeenCalledTimes(1);
      const after = await readPersisted();
      expect(after.run[0]).toMatchObject({
        status: "In Progress", source: "automation", closed_at: null, close_status: null, ended_at: null,
        tags: ["rollback-pending"]
      });
      expect(Number(after.run[0].time_spent_ms)).toBe(123);
      expect(after.executions[0]).toMatchObject({
        status: "Failed", actual_result: resultUpdate.actualResult, duration_ms: resultUpdate.durationMs,
        history: resultUpdate.history, step_results: resultUpdate.stepResults
      });
      expect(after.snapshots[0].snapshot_title).toBe("Closure case");
      expect(checkedOut.size).toBe(0);
    } finally {
      // If the release behavior regresses, retry fails first; destroy the leaked
      // client afterward so pool.end() cannot hang and conceal that failure.
      for (const client of checkedOut) client.release(true);
      await importPool.end();
    }
  });

});
