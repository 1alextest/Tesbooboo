import { Client } from "pg";
import { randomUUID, createHash } from "crypto";
import { OtpService } from "../auth/otp.service";
import { PasswordResetService } from "../auth/password-reset.service";
import { SignupService } from "./signup.service";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";
import type { DatabaseService } from "../database/database.service";
import { PasswordService } from "../auth/password.service";
import type { LoginLockoutService } from "../auth/login-lockout.service";

/**
 * Executes the production LegacyService against the migrated PostgreSQL schema.
 * This suite runs only in the disposable tesbo_ci database after migrations and
 * rolls back its own fixtures. It never connects to production.
 */
const databaseUrl = process.env.DATABASE_URL ?? "";
const canRun = /\/tesbo_ci(?:\?|$)/.test(databaseUrl);

(canRun ? describe : describe.skip)("execution attribution — PostgreSQL integration", () => {
  let client: Client;
  const actor = "11a6df91-7f69-4aa1-b999-568091409401";
  const original = "f899e70f-58c6-4c11-819b-c76590126ae1";
  let executionId: string;
  let projectId: string;
  let testcaseId: string;
  let runId: string;
  let otherRunId: string;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query("BEGIN");
    // All records below remain within this transaction and are rolled back.
    await client.query("INSERT INTO users (id, email, name) VALUES ($1, $2, 'Original executor'), ($3, $4, 'Metadata editor')", [
      original, "ci-original-executor@tesbo.invalid", actor, "ci-metadata-editor@tesbo.invalid"
    ]);
    const org = await client.query<{ id: string }>(
      "INSERT INTO organizations (name, slug) VALUES ('Attribution CI', 'attribution-ci-regression') RETURNING id"
    );
    const project = await client.query<{ id: string }>(
      "INSERT INTO projects (organization_id, key, name) VALUES ($1, 'ATTRCI', 'Attribution CI') RETURNING id",
      [org.rows[0].id]
    );
    const tc = await client.query<{ id: string }>(
      "INSERT INTO testcases (project_id, external_id, title) VALUES ($1, 'ATTRCI-TC-1', 'Attribution regression') RETURNING id",
      [project.rows[0].id]
    );
    projectId = project.rows[0].id;
    testcaseId = tc.rows[0].id;
    const cycle = await client.query<{ id: string }>(
      "INSERT INTO cycles (project_id, name) VALUES ($1, 'Attribution integration') RETURNING id",
      [project.rows[0].id]
    );
    const item = await client.query<{ id: string }>(
      "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1, $2, 'Attribution regression', 1) RETURNING id",
      [cycle.rows[0].id, tc.rows[0].id]
    );
    const e = await client.query<{ id: string }>(
      "INSERT INTO executions (cycle_item_id, status, executed_by) VALUES ($1, 'Passed', $2) RETURNING id",
      [item.rows[0].id, original]
    );
    executionId = e.rows[0].id;
    runId = cycle.rows[0].id;
    otherRunId = (await client.query<{ id: string }>(
      "INSERT INTO cycles (project_id, name) VALUES ($1, 'Other attribution run') RETURNING id", [projectId]
    )).rows[0].id;
  });

  afterAll(async () => {
    if (client) {
      try { await client.query("ROLLBACK"); } finally { await client.end(); }
    }
  });

  it("retains the persisted executor across metadata updates, but attributes an explicit status write", async () => {
    const svc = makeLegacy({
      query: (sql: string, args?: unknown[]) => client.query(sql, args),
      // Already within the test's BEGIN/ROLLBACK transaction. Keep both the
      // initial reads and the locked UPDATE on the same database connection.
      transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) =>
        fn(client as unknown as PoolClient)
    } as unknown as DatabaseService);
    // This test isolates SQL persistence; separate tests cover project authorization.
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    jest.spyOn(svc as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);

    await svc.updateExecution(executionId, actor, { actualResult: "Retested notes only" });
    let row = await client.query<{ executed_by: string; status: string; actual_result: string }>(
      "SELECT executed_by, status, actual_result FROM executions WHERE id = $1", [executionId]
    );
    expect(row.rows[0]).toMatchObject({ executed_by: original, status: "Passed", actual_result: "Retested notes only" });

    await svc.updateExecution(executionId, actor, { assigneeId: null });
    row = await client.query("SELECT executed_by, status, actual_result FROM executions WHERE id = $1", [executionId]);
    expect(row.rows[0].executed_by).toBe(original);

    await svc.updateExecution(executionId, actor, { status: "Failed" });
    row = await client.query("SELECT executed_by, status FROM executions WHERE id = $1", [executionId]);
    expect(row.rows[0]).toMatchObject({ executed_by: actor, status: "Failed" });
  });

  it.each(["other run", "unknown run", "malformed run"])("rejects %s context with persisted rows and provenance unchanged", async (kind) => {
    const svc = makeLegacy({
      query: (sql: string, args?: unknown[]) => client.query(sql, args),
      // Real SQL on this suite's rolled-back fixture transaction; not a new rollback-after-write claim.
      transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) => fn(client as unknown as PoolClient)
    } as unknown as DatabaseService);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const notify = jest.spyOn(svc as unknown as { notifyExecutionChange: () => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
    const state = async () => ({
      runs: (await client.query("SELECT * FROM cycles WHERE project_id = $1 ORDER BY id", [projectId])).rows,
      items: (await client.query("SELECT ci.* FROM cycle_items ci JOIN cycles c ON c.id = ci.cycle_id WHERE c.project_id = $1 ORDER BY ci.id", [projectId])).rows,
      executions: (await client.query("SELECT e.* FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id JOIN cycles c ON c.id = ci.cycle_id WHERE c.project_id = $1 ORDER BY e.id", [projectId])).rows
    });
    const before = await state();
    const context = { quietStatus: false, expectedCycleId: kind === "other run" ? otherRunId : kind === "unknown run" ? "00000000-0000-4000-8000-000000000001" : "malformed" };
    await expect(svc.updateExecution(executionId, actor, { status: "Blocked", actualResult: "Must not persist" }, context)).rejects.toBeInstanceOf(NotFoundException);
    expect(await state()).toEqual(before);
    expect(activity).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
  });

  it("accepts matching URL context without changing metadata-only executor attribution", async () => {
    const svc = makeLegacy({
      query: (sql: string, args?: unknown[]) => client.query(sql, args),
      transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) => fn(client as unknown as PoolClient)
    } as unknown as DatabaseService);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    jest.spyOn(svc as unknown as { notifyExecutionChange: () => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
    const before = (await client.query("SELECT executed_by FROM executions WHERE id = $1", [executionId])).rows[0];
    const context = { quietStatus: false, expectedCycleId: runId.toUpperCase() };
    await svc.updateExecution(executionId, actor, { actualResult: "Matching-context clarification" }, context);
    expect((await client.query("SELECT executed_by, actual_result FROM executions WHERE id = $1", [executionId])).rows[0])
      .toEqual({ executed_by: before.executed_by, actual_result: "Matching-context clarification" });
  });

  it.each(["inactive membership", "rebound execution"])("rechecks %s in real SQL after the initial read", async (kind) => {
    await client.query("SAVEPOINT execution_context_late_fixture");
    const originalItem = (await client.query<{ cycle_item_id: string }>("SELECT cycle_item_id FROM executions WHERE id = $1", [executionId])).rows[0].cycle_item_id;
    const otherItem = (await client.query<{ id: string }>(
      "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title) VALUES ($1,$2,'Late binding fixture') RETURNING id", [otherRunId, testcaseId]
    )).rows[0].id;
    const state = async () => ({
      runs: (await client.query("SELECT * FROM cycles WHERE project_id = $1 ORDER BY id", [projectId])).rows,
      items: (await client.query("SELECT ci.* FROM cycle_items ci JOIN cycles c ON c.id = ci.cycle_id WHERE c.project_id = $1 ORDER BY ci.id", [projectId])).rows,
      executions: (await client.query("SELECT e.* FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id JOIN cycles c ON c.id = ci.cycle_id WHERE c.project_id = $1 ORDER BY e.id", [projectId])).rows
    });
    let pending: Awaited<ReturnType<typeof state>> | undefined;
    const svc = makeLegacy({
      query: (sql: string, args?: unknown[]) => client.query(sql, args),
      transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) => {
        // An actual completed fixture write between service stages, not concurrent-client
        // evidence or a supported reparent API. Keep this suite's outer rollback intact.
        if (kind === "inactive membership") await client.query("UPDATE cycle_items SET deleted_at = now() WHERE id = $1", [originalItem]);
        else await client.query("UPDATE executions SET cycle_item_id = $2 WHERE id = $1", [executionId, otherItem]);
        pending = await state();
        return fn(client as unknown as PoolClient);
      }
    } as unknown as DatabaseService);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const notify = jest.spyOn(svc as unknown as { notifyExecutionChange: () => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
    try {
      await expect(svc.updateExecution(executionId, actor, { status: "Blocked", actualResult: "Late write must not persist" }, { expectedCycleId: runId }))
        .rejects.toBeInstanceOf(NotFoundException);
      expect(pending).toBeDefined();
      expect(await state()).toEqual(pending);
      expect(activity).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT execution_context_late_fixture");
      await client.query("RELEASE SAVEPOINT execution_context_late_fixture");
    }
  });
  it.each([false, true])("uses the persisted intervening predecessor for attribution (status edit: %s)", async (statusEdit) => {
    await client.query("SAVEPOINT execution_predecessor_fixture");
    try {
      await client.query("UPDATE executions SET status='Passed', executed_by=$2, actual_result='Initial' WHERE id=$1", [executionId, actor]);
      const svc = makeLegacy({
        query: (sql: string, args?: unknown[]) => client.query(sql, args),
        transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) => {
          // Model a completed intervening write at the service boundary with real SQL.
          // The enclosing test transaction rolls back; this is not two-client evidence.
          await client.query("UPDATE executions SET status='Blocked', executed_by=$2, actual_result='Intervening' WHERE id=$1", [executionId, original]);
          return fn(client as unknown as PoolClient);
        }
      } as unknown as DatabaseService);
      jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
      const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
      const notify = jest.spyOn(svc as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
      await svc.updateExecution(executionId, actor, statusEdit ? { status: "Failed", actualResult: "Final" } : { actualResult: "Final" });
      const after = { status: statusEdit ? "Failed" : "Blocked", executedBy: statusEdit ? actor : original, actualResult: "Final" };
      expect(activity).toHaveBeenCalledTimes(1);
      expect(activity).toHaveBeenCalledWith(projectId, actor, "execution_updated", "execution", executionId, "Attribution regression",
        expect.objectContaining({ before: expect.objectContaining({ status: "Blocked", executedBy: original, actualResult: "Intervening" }),
          after: expect.objectContaining(after) }));
      const persisted = await client.query("SELECT status, executed_by AS \"executedBy\", actual_result AS \"actualResult\" FROM executions WHERE id=$1", [executionId]);
      expect(persisted.rows).toEqual([after]);
      if (statusEdit) expect(notify).toHaveBeenCalledWith(executionId, actor, { status: "Blocked", assigneeId: null }, {});
      else expect(notify).not.toHaveBeenCalled();
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT execution_predecessor_fixture");
      await client.query("RELEASE SAVEPOINT execution_predecessor_fixture");
    }
  });

  it.each([false, true])("revalidates persisted assignee membership after preliminary read (removed: %s)", async (removed) => {
    await client.query("SAVEPOINT execution_assignee_membership_fixture");
    try {
      await client.query("INSERT INTO organization_members(organization_id,user_id,role) SELECT organization_id,$2,'member' FROM projects WHERE id=$1", [projectId, original]);
      await client.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [projectId, original]);
      await client.query("UPDATE executions SET assignee_id=NULL WHERE id=$1", [executionId]);
      const read = async () => (await client.query("SELECT * FROM executions WHERE id=$1", [executionId])).rows;
      const before = await read();
      expect(before).toHaveLength(1);
      expect(before[0].assignee_id).toBeNull();
      let entered = false;
      const svc = makeLegacy({
        query: (sql: string, args?: unknown[]) => client.query(sql, args),
        transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) => {
          entered = true;
          // Real SQL at the service boundary, inside the suite's outer rollback.
          // Not a two-connection lock-wait test or a supported member-removal API.
          if (removed) expect((await client.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, original])).rowCount).toBe(1);
          expect((await client.query("SELECT user_id FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, original])).rows)
            .toEqual(removed ? [] : [{ user_id: original }]);
          return fn(client as unknown as PoolClient);
        }
      } as unknown as DatabaseService);
      jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
      const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
      const notify = jest.spyOn(svc as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> }, "notifyExecutionChange").mockResolvedValue(undefined);
      const operation = svc.updateExecution(executionId, actor, { assigneeId: original }, { expectedCycleId: runId });
      if (removed) {
        await expect(operation).rejects.toBeInstanceOf(BadRequestException);
        expect(await read()).toEqual(before);
        expect(activity).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      } else {
        await operation;
        const after = await read();
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ id: executionId, assignee_id: original, status: before[0].status, executed_by: before[0].executed_by });
        expect(activity).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledTimes(1);
      }
      expect(entered).toBe(true);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT execution_assignee_membership_fixture");
      await client.query("RELEASE SAVEPOINT execution_assignee_membership_fixture");
    }
  });


  it("clears assignments across removed workspace memberships, preserving other workspace and actor assignments", async () => {
    await client.query("SAVEPOINT workspace_assignment_fixture");
    try {
      const org = (await client.query<{ id: string }>("SELECT organization_id AS id FROM projects WHERE id=$1", [projectId])).rows[0].id;
      const otherOrg = (await client.query<{ id: string }>("INSERT INTO organizations(name,slug) VALUES ('Other attribution CI','other-attribution-ci') RETURNING id")).rows[0].id;
      const addProject = async (organizationId: string, key: string) =>
        (await client.query<{ id: string }>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,$2) RETURNING id", [organizationId,key])).rows[0].id;
      const sibling = await addProject(org,"ATTRSIB");
      const foreign = await addProject(otherOrg,"ATTRFOR");
      await client.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$3,'member'),($2,$3,'member')", [org,otherOrg,original]);
      await client.query("INSERT INTO project_members(project_id,user_id,role) SELECT p,$2,'qa_engineer' FROM unnest($1::uuid[]) p", [[projectId,sibling,foreign],original]);
      const fixture = async (pid: string, assignee: string, label: string) => {
        const tc = (await client.query<{ id: string }>("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,$2,$2) RETURNING id", [pid,label])).rows[0].id;
        const cycle = (await client.query<{ id: string }>("INSERT INTO cycles(project_id,name) VALUES ($1,$2) RETURNING id", [pid,label])).rows[0].id;
        const item = (await client.query<{ id: string }>("INSERT INTO cycle_items(cycle_id,testcase_id,snapshot_title) VALUES ($1,$2,$3) RETURNING id", [cycle,tc,label])).rows[0].id;
        const execution = (await client.query<{ id: string }>("INSERT INTO executions(cycle_item_id,status,assignee_id,executed_by) VALUES ($1,'Passed',$2,$3) RETURNING id", [item,assignee,actor])).rows[0].id;
        const bug = (await client.query<{ id: string }>("INSERT INTO bugs(project_id,title,assignee_id,external_id) VALUES ($1,$2,$3,$2) RETURNING id", [pid,label,assignee])).rows[0].id;
        return { execution,bug,assignee };
      };
      await client.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')", [org,actor]);
      await client.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId,actor]);
      const fixtures = [
        await fixture(projectId,original,"ATTR-REMOVE-A"),
        await fixture(sibling,original,"ATTR-REMOVE-B"),
        await fixture(foreign,original,"ATTR-KEEP-FOREIGN"),
        await fixture(projectId,actor,"ATTR-KEEP-ACTOR"),
      ];
      const read = async () => ({
        executions: (await client.query("SELECT id,assignee_id,status,executed_by FROM executions WHERE id=ANY($1::uuid[]) ORDER BY id", [fixtures.map(f=>f.execution)])).rows,
        bugs: (await client.query("SELECT id,assignee_id,status FROM bugs WHERE id=ANY($1::uuid[]) ORDER BY id", [fixtures.map(f=>f.bug)])).rows
      });
      const before = await read();
      expect(before.executions).toHaveLength(4);
      expect(before.bugs).toHaveLength(4);
      for (const f of fixtures) {
        expect(before.executions.find(e=>e.id===f.execution)).toMatchObject({assignee_id:f.assignee,status:"Passed",executed_by:actor});
        expect(before.bugs.find(b=>b.id===f.bug)).toMatchObject({assignee_id:f.assignee});
      }
      const memberships = async () => (await client.query("SELECT project_id FROM project_members WHERE user_id=$1 AND project_id=ANY($2::uuid[]) ORDER BY project_id", [original,[projectId,sibling,foreign]])).rows.map(row=>row.project_id);
      expect(await memberships()).toEqual([projectId,sibling,foreign].sort());
      const svc = makeLegacy({
        query: (sql: string,args?: unknown[])=>client.query(sql,args),
        transaction: async <T>(fn: (locked: PoolClient)=>Promise<T>)=>fn(client as unknown as PoolClient)
      } as unknown as DatabaseService);
      jest.spyOn(svc,"workspace").mockResolvedValue({id:org,role:"owner",name:"Attribution CI"} as never);
      jest.spyOn(svc,"logWorkspaceActivity").mockResolvedValue(undefined);
      jest.spyOn(svc,"notifyUsers").mockResolvedValue(1);
      await svc.removeWorkspaceMember(actor,original);
      expect(await memberships()).toEqual([foreign]);
      expect((await client.query("SELECT organization_id FROM organization_members WHERE user_id=$1 AND organization_id=ANY($2::uuid[])", [original,[org,otherOrg]])).rows).toEqual([{organization_id:otherOrg}]);
      const removedExecutionIds = new Set(fixtures.slice(0,2).map(f=>f.execution));
      const removedBugIds = new Set(fixtures.slice(0,2).map(f=>f.bug));
      expect(await read()).toEqual({
        executions:before.executions.map(e=>removedExecutionIds.has(e.id)?{...e,assignee_id:null}:e),
        bugs:before.bugs.map(b=>removedBugIds.has(b.id)?{...b,assignee_id:null}:b)
      });
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT workspace_assignment_fixture");
      await client.query("RELEASE SAVEPOINT workspace_assignment_fixture");
    }
  });

  // Committed, disposable fixtures: two genuine PostgreSQL sessions, not the
  // outer rolled-back fixture connection or a simulated membership result.
  it.each([
    { existing: false, order: "admission-first" },
    { existing: true, order: "admission-first" },
    { existing: false, order: "removal-first" },
    { existing: true, order: "removal-first" },
    { existing: false, order: "actor-removed" },
    { existing: false, order: "actor-demoted" },
    { existing: false, order: "actor-unchanged" },
    { existing: true, order: "actor-remove-workspace" },
    { existing: true, order: "actor-remove-project" },
    { existing: true, order: "actor-remove-demoted" },
    { existing: true, order: "actor-remove-unchanged" }
  ].map(({existing,order}) => ({
    existing,
    order,
    title: order.startsWith("actor-remove-")
      ? `preserves current actor authority after project removal preflight (${order})`
      : order.startsWith("actor-")
      ? `preserves current actor authority after admission preflight (${order})`
      : `cannot restore project membership after concurrent workspace removal (${order}, existing: ${existing})`
  })))("$title", async ({existing,order}) => {
    const owner = randomUUID();
    const target = randomUUID();
    const actorScenario = order.startsWith("actor-");
    const removalAction = order.startsWith("actor-remove-");
    const admissionActor = actorScenario ? randomUUID() : owner;
    const setup = new Client({ connectionString: databaseUrl, statement_timeout: 10000 });
    const writer = new Client({ connectionString: databaseUrl, statement_timeout: 10000, lock_timeout: 8000 });
    const remover = new Client({ connectionString: databaseUrl, statement_timeout: 10000, lock_timeout: 8000 });
    let org: string | undefined, project: string | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    let removalDone = false;
    let additionDone = false;
    let removalAtCommit = false;
    let adding: Promise<{ ok: boolean; error?: unknown }> | undefined;
    let removing: Promise<{ ok: boolean; error?: unknown }> | undefined;
    const settle = (p: Promise<unknown>) => p.then(() => ({ ok: true }), error => ({ ok: false, error }));
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const waitFor = async (predicate: () => Promise<boolean>) => {
      const deadline = Date.now() + 4000;
      do {
        if (await predicate()) return;
        await pause(20);
      } while (Date.now() < deadline);
      throw new Error("Expected membership interleaving was not reached");
    };
    const transaction = async <T>(c: Client, query: (sql: string, args?: unknown[]) => Promise<unknown>, fn: (locked: PoolClient) => Promise<T>, beforeCommit?: () => Promise<void>) => {
      await c.query("BEGIN");
      try {
        const value = await fn({ query } as unknown as PoolClient);
        await beforeCommit?.();
        await c.query("COMMIT");
        return value;
      } catch (error) {
        await c.query("ROLLBACK");
        throw error;
      }
    };
    try {
      await setup.connect();
      await writer.connect();
      await remover.connect();
      const writerPid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const removerPid = (await remover.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      expect(writerPid).not.toBe(removerPid);
      await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Admission owner'),($3,$4,'Admission target')",
        [owner,`admission-${owner}@tesbo.invalid`,target,`admission-${target}@tesbo.invalid`]);
      org = (await setup.query<{ id: string }>("INSERT INTO organizations(name,slug) VALUES ('Admission CI',$1) RETURNING id",
        [`admission-${owner}`])).rows[0].id;
      project = (await setup.query<{ id: string }>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Admission CI') RETURNING id",
        [org,`ADM${owner.slice(0,6).toUpperCase()}`])).rows[0].id;
      const admissionProjectId = project;
      await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [org,owner,target]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2", [org,owner]);
      expect((await setup.query("SELECT active_organization_id FROM users WHERE id=$1",[owner])).rows).toEqual([{active_organization_id:org}]);
      await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [project,owner]);
      if (existing) await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [project,target]);
      if (actorScenario) {
        await setup.query("INSERT INTO users(id,email,name,active_organization_id) VALUES ($1,$2,'Admission manager',$3)", [admissionActor,`admission-${admissionActor}@tesbo.invalid`,org]);
        await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member')",[org,admissionActor]);
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'manager')",[project,admissionActor]);
      }
      const readActor = async () => ({
        workspace: (await setup.query("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,admissionActor])).rows,
        project: (await setup.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",[project,admissionActor])).rows
      });
      const read = async () => ({
        workspace: (await setup.query("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2", [org,target])).rows,
        project: (await setup.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2", [project,target])).rows,
        owner: (await setup.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2", [project,owner])).rows
      });
      expect(await read()).toEqual({ workspace:[{role:"member"}],project:existing?[{role:"qa_engineer"}]:[],owner:[{role:"owner"}] });
      const gatedQuery = async (sql: string, args?: unknown[]) => {
        const result = await writer.query(sql,args);
        // For actor authority tests, hold the genuine successful preflight
        // query before admission proceeds. No route-authority mock for these cases.
        if (actorScenario && !entered && /pm\.role AS caller_role/i.test(sql) && /JOIN project_members pm/i.test(sql) && args?.includes(admissionActor) && args?.includes(admissionProjectId)) {
          expect(result.rows).toHaveLength(1);
          expect(result.rows[0].caller_role).toBe("manager");
          entered = true;
          await gate;
        }
        // Hold the actual successful target-membership read before the upsert.
        // Also accept a transaction-bound read if the product reuses this owner.
        if (order === "admission-first" && !entered && /organization_members/i.test(sql) && /^\s*SELECT/i.test(sql) && args?.includes(target) && args?.includes(org)) {
          expect(result.rows).toHaveLength(1);
          entered = true;
          await gate;
        }
        return result;
      };
      const removeQuery = (sql: string,args?: unknown[]) => remover.query(sql,args);
      const add = makeLegacy({ query:gatedQuery,transaction:<T>(fn:(locked:PoolClient)=>Promise<T>)=>transaction(writer,gatedQuery,fn) } as unknown as DatabaseService);
      const remove = makeLegacy({ query:removeQuery,transaction:<T>(fn:(locked:PoolClient)=>Promise<T>)=>transaction(remover,removeQuery,fn,async()=>{
        if (order === "removal-first") {
          removalAtCommit = true;
          await gate;
        }
      }) } as unknown as DatabaseService);
      // Preserve the original target-integrity controls. For actor scenarios,
      // both initial and current authority execute the production SQL.
      if (!actorScenario) {
        jest.spyOn(add,"requireProjectAccess").mockResolvedValue({organization_id:org,caller_role:"owner",name:"Admission CI"} as never);
        jest.spyOn(remove,"workspace").mockResolvedValue({id:org,role:"owner",name:"Admission CI"} as never);
      }
      const activity = jest.spyOn(add,"logProjectActivity").mockResolvedValue(undefined);
      const notify = jest.spyOn(add,"notifyUsers").mockResolvedValue(1);
      jest.spyOn(remove,"logWorkspaceActivity").mockResolvedValue(undefined);
      jest.spyOn(remove,"logProjectActivity").mockResolvedValue(undefined);
      jest.spyOn(remove,"notifyUsers").mockResolvedValue(1);
      const startAdd = () => settle(removalAction
        ? add.removeProjectMember(admissionActor,admissionProjectId,target)
        : add.addProjectMember(admissionActor,admissionProjectId,{userId:target,role:actorScenario?"qa_engineer":"manager"}))
        .then(result=>{additionDone=true;return result;});
      const startRemoval = () => settle(remove.removeWorkspaceMember(owner,target))
        .then(result=>{removalDone=true;return result;});
      const blockedBy = async (blockedPid:number, holderPid:number) =>
        (await setup.query<{ blocked: boolean }>("SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked",[blockedPid,holderPid])).rows[0].blocked;
      if (actorScenario) {
        const actorBefore = {workspace:[{role:"member"}],project:[{role:"manager"}]};
        expect(await readActor()).toEqual(actorBefore);
        adding = startAdd();
        await waitFor(async()=>entered);
        expect(additionDone).toBe(false);
        expect(await read()).toEqual({workspace:[{role:"member"}],project:removalAction?[{role:"qa_engineer"}]:[],owner:[{role:"owner"}]});
        if (order === "actor-removed" || order === "actor-remove-workspace") {
          removing = settle(remove.removeWorkspaceMember(owner,admissionActor));
          expect(await removing).toEqual({ok:true});
          expect(await readActor()).toEqual({workspace:[],project:[]});
        } else if (order === "actor-remove-project") {
          removing = settle(remove.removeProjectMember(owner,admissionProjectId,admissionActor));
          expect(await removing).toEqual({ok:true});
          expect(await readActor()).toEqual({workspace:[{role:"member"}],project:[]});
        } else if (order === "actor-demoted" || order === "actor-remove-demoted") {
          removing = settle(remove.addProjectMember(owner,admissionProjectId,{userId:admissionActor,role:"qa_engineer"}));
          expect(await removing).toEqual({ok:true});
          expect(await readActor()).toEqual({workspace:[{role:"member"}],project:[{role:"qa_engineer"}]});
        } else expect(await readActor()).toEqual(actorBefore);
        expect(additionDone).toBe(false);
        release();
        const added = await adding;
        const accepted = order === "actor-unchanged" || order === "actor-remove-unchanged";
        const targetRemains = removalAction ? !accepted : accepted;
        expect(await read()).toEqual({workspace:[{role:"member"}],project:targetRemains?[{role:"qa_engineer"}]:[],owner:[{role:"owner"}]});
        expect(await readActor()).toEqual(
          order === "actor-removed" || order === "actor-remove-workspace" ? {workspace:[],project:[]} :
          order === "actor-remove-project" ? {workspace:[{role:"member"}],project:[]} :
          order === "actor-demoted" || order === "actor-remove-demoted" ? {workspace:[{role:"member"}],project:[{role:"qa_engineer"}]} : actorBefore);
        expect(added.ok).toBe(accepted);
        if (accepted) {
          expect(activity).toHaveBeenCalledTimes(1);
          expect(notify).toHaveBeenCalledTimes(1);
        } else {
          const status = (added.error as { getStatus?:()=>number })?.getStatus?.();
          // A removed project member may be refused without disclosing project existence.
          if (removalAction && order !== "actor-remove-demoted") expect([403,404]).toContain(status);
          else expect(status).toBe(403);
          expect(activity).not.toHaveBeenCalled();
          expect(notify).not.toHaveBeenCalled();
        }
        return;
      }
      let requireRefusal: boolean;
      if (order === "admission-first") {
        adding = startAdd();
        await waitFor(async()=>entered);
        removing = startRemoval();
        let observedBlock = false;
        await waitFor(async()=>{
          if (removalDone) return true;
          observedBlock = await blockedBy(removerPid,writerPid);
          return observedBlock;
        });
        if (removalDone) {
          expect(await removing).toEqual({ok:true});
          expect((await read()).workspace).toEqual([]);
        } else expect(observedBlock).toBe(true);
        requireRefusal = removalDone;
      } else {
        // Hold the actual removal transaction after its membership deletion and
        // dependent cleanup, before COMMIT. A stale snapshot may still see the
        // member; any new admission must wait for removal or refuse.
        removing = startRemoval();
        await waitFor(async()=>removalAtCommit);
        expect(removalDone).toBe(false);
        expect((await remover.query("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,target])).rows).toEqual([]);
        expect((await remover.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",[project,target])).rows).toEqual([]);
        adding = startAdd();
        let observedBlock = false;
        await waitFor(async()=>{
          if (additionDone) return true;
          observedBlock = await blockedBy(writerPid,removerPid);
          return observedBlock;
        });
        if (!additionDone) expect(observedBlock).toBe(true);
        requireRefusal = true;
      }
      release();
      const added = await adding;
      expect(await removing).toEqual({ok:true});
      expect(await read()).toEqual({workspace:[],project:[],owner:[{role:"owner"}]});
      if (requireRefusal) {
        expect(added.ok).toBe(false);
        expect([400,403,404,409]).toContain((added.error as { getStatus?:()=>number })?.getStatus?.());
        expect(activity).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      } else {
        expect(added.ok).toBe(true);
        expect(activity).toHaveBeenCalledTimes(1);
      }
    } finally {
      release();
      await Promise.all([adding,removing].filter(Boolean));
      try {
        if (project) await setup.query("DELETE FROM project_members WHERE project_id=$1",[project]);
        if (org) await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
        if (project) await setup.query("DELETE FROM projects WHERE id=$1",[project]);
        const disposableUsers = actorScenario?[owner,target,admissionActor]:[owner,target];
        if (org) await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=ANY($1::uuid[]) AND active_organization_id=$2",[disposableUsers,org]);
        if (org) await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
        await setup.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[disposableUsers]);
      } finally {
        await Promise.allSettled([writer.end(),remover.end(),setup.end()]);
      }
    }
  }, 30000);

  // The owner count is a project-wide invariant, not just an individual
  // membership invariant. Use disjoint actor/target rows and real SQL sessions.
  it.each(["sequential", "concurrent"] as const)("preserves the last project owner during %s disjoint removals", async (order) => {
    const actors = [randomUUID(),randomUUID()];
    const owners = [randomUUID(),randomUUID()];
    const users = [...actors,...owners];
    const setup = new Client({connectionString:databaseUrl,statement_timeout:10000});
    const writers = actors.map(()=>new Client({connectionString:databaseUrl,statement_timeout:10000,lock_timeout:8000}));
    const counts: Array<number | undefined> = [undefined,undefined];
    const done = [false,false];
    const release: Array<()=>void> = [];
    const gates = actors.map(()=>new Promise<void>(resolve=>release.push(resolve)));
    const pending: Array<Promise<{ok:boolean;error?:unknown}>> = [];
    const pause = (ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
    const waitFor = async (predicate:()=>Promise<boolean>)=>{
      const deadline=Date.now()+4000;
      do { if(await predicate()) return; await pause(20); } while(Date.now()<deadline);
      throw new Error("Expected last-owner interleaving was not reached");
    };
    let org:string|undefined,project:string|undefined;
    try {
      await setup.connect();
      await Promise.all(writers.map(c=>c.connect()));
      const pids=await Promise.all(writers.map(async c=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      expect(new Set(pids).size).toBe(2);
      for(const uid of users) await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Ownership fixture')",[uid,`ownership-${uid}@tesbo.invalid`]);
      org=(await setup.query<{id:string}>("INSERT INTO organizations(name,slug) VALUES ('Ownership CI',$1) RETURNING id",[`ownership-${actors[0]}`])).rows[0].id;
      project=(await setup.query<{id:string}>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Ownership CI') RETURNING id",[org,`OWN${actors[0].slice(0,6).toUpperCase()}`])).rows[0].id;
      for(const uid of users) {
        await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,$3)",[org,uid,owners.includes(uid)?"owner":"member"]);
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3)",[project,uid,owners.includes(uid)?"owner":"manager"]);
      }
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=ANY($2::uuid[])",[org,users]);
      const memberships=async()=>(await setup.query("SELECT user_id,role FROM project_members WHERE project_id=$1 ORDER BY user_id",[project])).rows;
      const before=await memberships();
      expect(before.filter(row=>row.role==="owner").map(row=>row.user_id)).toEqual([...owners].sort());
      expect(before.filter(row=>row.role==="manager").map(row=>row.user_id)).toEqual([...actors].sort());
      const services=writers.map((writer,index)=>{
        const query=async(sql:string,args?:unknown[])=>{
          const result=await writer.query(sql,args);
          if(order==="concurrent"&&counts[index]===undefined&&/COUNT\(\*\).*FROM project_members/i.test(sql)&&/role\s*=\s*'owner'/i.test(sql)&&args?.includes(project)){
            counts[index]=Number(result.rows[0]?.count);
            await gates[index];
          }
          return result;
        };
        const transaction=async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
          await writer.query("BEGIN");
          try {const value=await fn({query} as unknown as PoolClient);await writer.query("COMMIT");return value;}
          catch(error){await writer.query("ROLLBACK");throw error;}
        };
        const svc=makeLegacy({query,transaction} as unknown as DatabaseService);
        const activity=jest.spyOn(svc,"logProjectActivity").mockResolvedValue(undefined);
        const notify=jest.spyOn(svc,"notifyUsers").mockResolvedValue(1);
        return {svc,activity,notify};
      });
      const start=(index:number)=>services[index].svc.removeProjectMember(actors[index],project!,owners[index])
        .then(()=>({ok:true}),error=>({ok:false,error})).then(result=>{done[index]=true;return result;});
      pending.push(start(0));
      if(order==="concurrent"){
        await waitFor(async()=>counts[0]!==undefined||done[0]);
        expect(counts[0]).toBe(2);
        pending.push(start(1));
        let blocked=false;
        await waitFor(async()=>{
          if(counts[1]!==undefined||done[1])return true;
          blocked=(await setup.query<{blocked:boolean}>("SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked",[pids[1],pids[0]])).rows[0].blocked;
          return blocked;
        });
        // Either both reads completed under disjoint row locks, or a genuine
        // aggregate lock serialized the second read. Do not assume the latter.
        expect(counts[1]!==undefined||blocked||done[1]).toBe(true);
        release[0]();
        expect(await pending[0]).toEqual({ok:true});
        release[1]();
      } else {
        expect(await pending[0]).toEqual({ok:true});
        pending.push(start(1));
      }
      const second=await pending[1];
      const after=await memberships();
      expect(after).toEqual(before.filter(row=>row.user_id!==owners[0]));
      expect(second.ok).toBe(false);
      expect((second.error as {getStatus?:()=>number})?.getStatus?.()).toBe(400);
      expect(services[0].activity).toHaveBeenCalledTimes(1);
      expect(services[0].notify).toHaveBeenCalledTimes(1);
      expect(services[1].activity).not.toHaveBeenCalled();
      expect(services[1].notify).not.toHaveBeenCalled();
      expect((await setup.query("SELECT user_id FROM organization_members WHERE organization_id=$1 ORDER BY user_id",[org])).rows.map(row=>row.user_id)).toEqual([...users].sort());
    } finally {
      release.forEach(fn=>fn());
      await Promise.all(pending);
      try {
        if(project) await setup.query("DELETE FROM project_members WHERE project_id=$1",[project]);
        if(org) await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
        if(project) await setup.query("DELETE FROM projects WHERE id=$1",[project]);
        if(org) await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=ANY($1::uuid[]) AND active_organization_id=$2",[users,org]);
        if(org) await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
        await setup.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[users]);
      } finally {await Promise.allSettled([...writers.map(c=>c.end()),setup.end()]);}
    }
  },30000);

  // TES-TC-444 covers the sequential workspace-owner invariant. Here an
  // actual owner passes the preliminary read, then loses authority before
  // its write transaction starts. Use a separate connection for revocation.
  it.each(["reciprocal owner", "unrelated member"] as const)("refuses delayed workspace removal of %s after actor revocation", async (kind) => {
    const firstOwner=randomUUID(), survivingOwner=randomUUID(), member=randomUUID();
    const users=[firstOwner,survivingOwner,member];
    const setup=new Client({connectionString:databaseUrl,statement_timeout:10000});
    const writers=users.slice(0,2).map(()=>new Client({connectionString:databaseUrl,statement_timeout:10000,lock_timeout:8000}));
    let entered=false;
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const pending:Array<Promise<{ok:boolean;error?:unknown}>>=[];
    let org:string|undefined,project:string|undefined;
    try {
      await setup.connect();
      await Promise.all(writers.map(c=>c.connect()));
      const pids=await Promise.all(writers.map(async c=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      expect(new Set(pids).size).toBe(2);
      for(const uid of users) await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Workspace ownership fixture')",[uid,`workspace-owner-${uid}@tesbo.invalid`]);
      org=(await setup.query<{id:string}>("INSERT INTO organizations(name,slug) VALUES ('Workspace ownership CI',$1) RETURNING id",[`workspace-owner-${firstOwner}`])).rows[0].id;
      project=(await setup.query<{id:string}>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Workspace ownership CI') RETURNING id",[org,`WSO${firstOwner.slice(0,6).toUpperCase()}`])).rows[0].id;
      for(const uid of users){
        await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,$3)",[org,uid,uid===member?"member":"owner"]);
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3)",[project,uid,uid===member?"qa_engineer":"owner"]);
      }
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=ANY($2::uuid[])",[org,users]);
      const read=async()=>({
        workspace:(await setup.query("SELECT user_id,role FROM organization_members WHERE organization_id=$1 ORDER BY user_id",[org])).rows,
        project:(await setup.query("SELECT user_id,role FROM project_members WHERE project_id=$1 ORDER BY user_id",[project])).rows,
      });
      const before=await read();
      expect(before.workspace.filter(row=>row.role==="owner").map(row=>row.user_id)).toEqual([firstOwner,survivingOwner].sort());
      expect(before.project.filter(row=>row.role==="owner").map(row=>row.user_id)).toEqual([firstOwner,survivingOwner].sort());
      const expected={
        workspace:before.workspace.filter(row=>row.user_id!==firstOwner),
        project:before.project.filter(row=>row.user_id!==firstOwner),
      };
      const services=writers.map((writer,index)=>{
        const query=(sql:string,args?:unknown[])=>writer.query(sql,args);
        const transaction=async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
          if(index===0&&!entered){entered=true;await gate;}
          await writer.query("BEGIN");
          try{const value=await fn(writer as unknown as PoolClient);await writer.query("COMMIT");return value;}
          catch(error){await writer.query("ROLLBACK");throw error;}
        };
        const svc=makeLegacy({query,transaction} as unknown as DatabaseService);
        // Use real workspace() and database membership authority, not a role spy.
        const activity=jest.spyOn(svc,"logWorkspaceActivity").mockResolvedValue(undefined);
        const notify=jest.spyOn(svc,"notifyUsers").mockResolvedValue(1);
        return {svc,activity,notify};
      });
      const start=(i:number,uid:string,target:string)=>services[i].svc.removeWorkspaceMember(uid,target)
        .then(()=>({ok:true}),error=>({ok:false,error}));
      const target=kind==="reciprocal owner"?survivingOwner:member;
      pending.push(start(0,firstOwner,target));
      const deadline=Date.now()+4000;
      while(!entered&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20));
      expect(entered).toBe(true);
      expect(await read()).toEqual(before);
      // The second owner actually revokes the first, including dependent project membership.
      pending.push(start(1,survivingOwner,firstOwner));
      expect(await pending[1]).toEqual({ok:true});
      expect(await read()).toEqual(expected);
      release();
      const delayed=await pending[0];
      // Grade durable population first, so a zero-owner or missing-member
      // state cannot be obscured by a status-only refusal or fixture error.
      expect(await read()).toEqual(expected);
      expect(delayed.ok).toBe(false);
      expect([403,404]).toContain((delayed.error as {getStatus?:()=>number})?.getStatus?.());
      expect(services[0].activity).not.toHaveBeenCalled();
      expect(services[0].notify).not.toHaveBeenCalled();
      expect(services[1].activity).toHaveBeenCalledTimes(1);
      expect(services[1].notify).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all(pending);
      try {
        if(project) await setup.query("DELETE FROM project_members WHERE project_id=$1",[project]);
        if(org) await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
        if(project) await setup.query("DELETE FROM projects WHERE id=$1",[project]);
        if(org) await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=ANY($1::uuid[]) AND active_organization_id=$2",[users,org]);
        if(org) await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
        await setup.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[users]);
      } finally {await Promise.allSettled([...writers.map(c=>c.end()),setup.end()]);}
    }
  },30000);

  // The direct-add route must not be an alternate owner-role mutation path.
  // Use the real persisted workspace role and exact population, not a role spy.
  it.each(["manager targets sole owner", "owner targets self", "owner targets another owner", "manager adds new QA"] as const)(
    "preserves workspace owner authority when %s", async (kind) => {
      const owner=randomUUID(), manager=randomUUID(), other=randomUUID();
      const users=[owner,manager,other];
      for(const uid of users) {
        await client.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Direct workspace admission fixture')",
          [uid,`owner-admission-${uid}@tesbo.invalid`]);
      }
      const org=(await client.query<{id:string}>(
        "INSERT INTO organizations(name,slug) VALUES ('Owner admission CI',$1) RETURNING id",
        [`owner-admission-${owner}`])).rows[0].id;
      await client.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'manager')",
        [org,owner,manager]);
      if(kind==="owner targets another owner") {
        await client.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[org,other]);
      }
      await client.query("UPDATE users SET active_organization_id=$1 WHERE id=ANY($2::uuid[])",[org,users]);
      const svc=makeLegacy({
        query:(sql:string,args?:unknown[])=>client.query(sql,args),
        transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>fn(client as unknown as PoolClient),
      } as unknown as DatabaseService);
      const activity=jest.spyOn(svc,"logWorkspaceActivity").mockResolvedValue(undefined);
      const read=async()=>(await client.query<{user_id:string;role:string}>(
        "SELECT user_id,role FROM organization_members WHERE organization_id=$1 ORDER BY user_id",[org])).rows;
      const before=await read();
      const positive=kind==="manager adds new QA";
      const caller=kind.startsWith("manager")?manager:owner;
      const target=positive||kind==="owner targets another owner"?other:owner;
      expect(before.find(row=>row.user_id===caller)?.role).toBe(caller===manager?"manager":"owner");
      expect(before.filter(row=>row.role==="owner")).toHaveLength(kind==="owner targets another owner"?2:1);
      expect(before.find(row=>row.user_id===target)?.role).toBe(positive?undefined:"owner");
      let error:unknown;
      try {
        await svc.addWorkspaceMember(caller,{userId:target,role:"qa_engineer"});
      } catch(caught) {
        error=caught;
      }
      if(positive) {
        expect(error).toBeUndefined();
        expect(await read()).toEqual([...before,{user_id:other,role:"qa_engineer"}].sort((a,b)=>a.user_id.localeCompare(b.user_id)));
        expect(activity).toHaveBeenCalledTimes(1);
      } else {
        expect(await read()).toEqual(before);
        expect([400,403,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
        expect(activity).not.toHaveBeenCalled();
      }
    }
  );

  // Invitation lifecycle: a completed revocation or token replacement must
  // win over a previously started request that has not begun its write transaction.
  it.each(["unchanged", "cancelled", "declined", "rotated", "accepted", "workspace-owner", "project-owner", "both-owners", "expired-after-read", "recipient-email-changed", "role-changed", "project-list-changed"] as const)(
    "rechecks invitation authority after an intervening %s state", async (transition) => {
      const owner=randomUUID(), invitee=randomUUID();
      const users=[owner,invitee];
      const email=`invitation-race-${invitee}@tesbo.invalid`;
      const token=randomUUID(), replacement=randomUUID();
      const replacementEmail=`invitation-changed-${invitee}@tesbo.invalid`;
      const setup=new Client({connectionString:databaseUrl,statement_timeout:10000});
      const writer=new Client({connectionString:databaseUrl,statement_timeout:10000});
      let org:string|undefined, project:string|undefined, inviteId:string|undefined;
      try {
        await setup.connect();
        await writer.connect();
        const pid=async(c:Client)=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        expect(await pid(setup)).not.toBe(await pid(writer));
        await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Invitation owner'),($3,$4,'Invitation recipient')",
          [owner,`invitation-race-${owner}@tesbo.invalid`,invitee,email]);
        org=(await setup.query<{id:string}>("INSERT INTO organizations(name,slug) VALUES ('Invitation CI',$1) RETURNING id",
          [`invite-race-${owner}`])).rows[0].id;
        project=(await setup.query<{id:string}>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Invitation CI') RETURNING id",
          [org,`INV${owner.slice(0,6).toUpperCase()}`])).rows[0].id;
        await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[org,owner]);
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",[project,owner]);
        await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2",[org,owner]);
        await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[invitee]);
        const transaction=async<T>(conn:Client,fn:(locked:PoolClient)=>Promise<T>)=>{
          await conn.query("BEGIN");
          try {const value=await fn(conn as unknown as PoolClient);await conn.query("COMMIT");return value;}
          catch(error){await conn.query("ROLLBACK");throw error;}
        };
        const other=makeLegacy({
          query:(sql:string,args?:unknown[])=>setup.query(sql,args),
          transaction:<T>(fn:(locked:PoolClient)=>Promise<T>)=>transaction(setup,fn)
        } as unknown as DatabaseService);
        const otherActivity=jest.spyOn(other,"logWorkspaceActivity").mockResolvedValue(undefined);
        jest.spyOn(other,"logProjectActivity").mockResolvedValue(undefined);
        const otherNotify=jest.spyOn(other,"notifyInvitationAccepted").mockResolvedValue(undefined);
        inviteId=(await setup.query<{id:string}>(`INSERT INTO invitations
          (organization_id,email,role,token,invited_by,status,expires_at,project_ids)
          VALUES ($1,$2,'qa_engineer',$3,$4,'pending',now()+interval '1 day',ARRAY[$5::uuid]) RETURNING id`,
          [org,email,other.hashToken(token),owner,project])).rows[0].id;
        const read=async()=>({
          invitation:(await setup.query("SELECT status,accepted_at IS NOT NULL AS accepted,token,role,project_ids,expires_at>=clock_timestamp() AS unexpired FROM invitations WHERE id=$1",[inviteId])).rows[0],
          workspace:(await setup.query("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,invitee])).rows,
          project:(await setup.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",[project,invitee])).rows,
          recipient:(await setup.query("SELECT email,active_organization_id FROM users WHERE id=$1",[invitee])).rows[0]
        });
        const before=await read();
        expect(before).toEqual({invitation:{status:"pending",accepted:false,token:other.hashToken(token),role:"qa_engineer",project_ids:[project],unexpired:true},workspace:[],project:[],recipient:{email,active_organization_id:null}});
        let entered=false;
        let intermediate:Awaited<ReturnType<typeof read>>|undefined;
        const delayed=makeLegacy({
          query:(sql:string,args?:unknown[])=>writer.query(sql,args),
          transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
            if(!entered){
              entered=true;
              if(transition==="cancelled") await other.cancelInvitation(owner,inviteId!);
              if(transition==="declined") await other.declineInvitation(invitee,token);
              if(transition==="accepted") await other.acceptInvitation(invitee,token);
              if(transition==="rotated"){
                // Use only the native persisted rotation, not an external email.
                const changed=await setup.query("UPDATE invitations SET token=$1,expires_at=now()+interval '1 day' WHERE id=$2 AND status='pending' AND token=$3",
                  [other.hashToken(replacement),inviteId,other.hashToken(token)]);
                expect(changed.rowCount).toBe(1);
              }
              // Provision current authority in the disposable database after the
              // invitation read. This is a synthetic ownership fixture, not a
              // claim that a public API can promote an existing member to owner.
              if(transition==="workspace-owner"||transition==="project-owner"||transition==="both-owners"){
                await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,$3)",
                  [org,invitee,transition==="project-owner"?"manager":"owner"]);
                if(transition!=="workspace-owner")
                  await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",[project,invitee]);
                await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2",[org,invitee]);
              }
              // Independently commit changes after the original invitation/email reads.
              if(transition==="expired-after-read") await setup.query("UPDATE invitations SET expires_at=now()-interval '1 day' WHERE id=$1",[inviteId]);
              if(transition==="recipient-email-changed") await setup.query("UPDATE users SET email=$1 WHERE id=$2",[replacementEmail,invitee]);
              if(transition==="role-changed") await setup.query("UPDATE invitations SET role='manager' WHERE id=$1",[inviteId]);
              if(transition==="project-list-changed") await setup.query("UPDATE invitations SET project_ids=ARRAY[]::text[] WHERE id=$1",[inviteId]);
              intermediate=await read();
            }
            return transaction(writer,fn);
          }
        } as unknown as DatabaseService);
        const activity=jest.spyOn(delayed,"logWorkspaceActivity").mockResolvedValue(undefined);
        const projectActivity=jest.spyOn(delayed,"logProjectActivity").mockResolvedValue(undefined);
        const notify=jest.spyOn(delayed,"notifyInvitationAccepted").mockResolvedValue(undefined);
        let error:unknown;
        try{await delayed.acceptInvitation(invitee,token);}catch(caught){error=caught;}
        expect(entered).toBe(true);
        const admitted={invitation:{...before.invitation,status:"accepted",accepted:true},workspace:[{role:"qa_engineer"}],project:[{role:"qa_engineer"}],recipient:{email,active_organization_id:org}};
        const expectedIntermediate=transition==="accepted"?admitted:transition==="rotated"?{
          ...before,invitation:{...before.invitation,token:other.hashToken(replacement)}
        }:transition==="cancelled"||transition==="declined"?{
          ...before,invitation:{...before.invitation,status:transition}
        }:transition==="workspace-owner"||transition==="project-owner"||transition==="both-owners"?{
          ...before,workspace:[{role:transition==="project-owner"?"manager":"owner"}],
          project:transition==="workspace-owner"?[]:[{role:"owner"}],recipient:{email,active_organization_id:org}
        }:transition==="expired-after-read"?{
          ...before,invitation:{...before.invitation,unexpired:false}
        }:transition==="recipient-email-changed"?{
          ...before,recipient:{...before.recipient,email:replacementEmail}
        }:transition==="role-changed"?{
          ...before,invitation:{...before.invitation,role:"manager"}
        }:transition==="project-list-changed"?{
          ...before,invitation:{...before.invitation,project_ids:[]}
        }:before;
        expect(intermediate).toEqual(expectedIntermediate);
        if(transition==="unchanged"){
          expect(error).toBeUndefined();
          expect(await read()).toEqual(admitted);
          expect(activity).toHaveBeenCalledTimes(1);
          expect(projectActivity).toHaveBeenCalledTimes(1);
          expect(notify).toHaveBeenCalledTimes(1);
        }else{
          expect(await read()).toEqual(expectedIntermediate);
          expect([400,403,404,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
          expect(activity).not.toHaveBeenCalled();
          expect(projectActivity).not.toHaveBeenCalled();
          expect(notify).not.toHaveBeenCalled();
        }
        expect(otherActivity).toHaveBeenCalledTimes(["cancelled","declined","accepted"].includes(transition)?1:0);
        expect(otherNotify).toHaveBeenCalledTimes(transition==="accepted"?1:0);
        expect((await setup.query("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,owner])).rows).toEqual([{role:"owner"}]);
        expect((await setup.query("SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",[project,owner])).rows).toEqual([{role:"owner"}]);
      } finally {
        try {
          if(inviteId) await setup.query("DELETE FROM invitations WHERE id=$1",[inviteId]);
          if(project) await setup.query("DELETE FROM project_members WHERE project_id=$1",[project]);
          if(org) await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
          if(project) await setup.query("DELETE FROM projects WHERE id=$1",[project]);
          if(org) await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=ANY($1::uuid[]) AND active_organization_id=$2",[users,org]);
          if(org) await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
          await setup.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[users]);
        } finally {await Promise.allSettled([writer.end(),setup.end()]);}
      }
    },30000
  );


  // Registration is a distinct token-consuming writer; an absent account must
  // not be created from a stale invitation merely because acceptance is fenced.
  it.each(
    (["direct","password-otp","passwordless-otp"] as const).flatMap(route=>
      (["unchanged","cancelled","declined","accepted","rotated","expired","role","projects","email",
        ...(route==="direct"?[]:["pending-consumed","pending-expired"])]).map(transition=>({route,transition})))
  )("rechecks $route invitation registration after committed $transition transition", async ({route,transition})=>{
      const owner=randomUUID(),email=`registration-${owner}@tesbo.invalid`,
        replacementEmail=`registration-changed-${owner}@tesbo.invalid`,token=randomUUID();
      const setup=new Client({connectionString:databaseUrl,statement_timeout:10000});
      const writer=new Client({connectionString:databaseUrl,statement_timeout:10000});
      let org:string|undefined,project:string|undefined,inviteId:string|undefined,pendingId:string|undefined;
      try {
        await setup.connect();await writer.connect();
        const pid=async(c:Client)=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        expect(await pid(setup)).not.toBe(await pid(writer));
        await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Registration owner')",[owner,`registration-owner-${owner}@tesbo.invalid`]);
        org=(await setup.query<{id:string}>("INSERT INTO organizations(name,slug) VALUES ('Registration CI',$1) RETURNING id",[`registration-${owner}`])).rows[0].id;
        project=(await setup.query<{id:string}>("INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Registration CI') RETURNING id",[org,`REG${owner.slice(0,6).toUpperCase()}`])).rows[0].id;
        await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[org,owner]);
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",[project,owner]);
        let entered=false;
        const staged=route!=="direct",hasPassword=route!=="passwordless-otp";
        const code="714203";
        const read=async()=>({
          invitation:(await setup.query("SELECT status,accepted_at IS NOT NULL AS accepted,token,role,email,project_ids,expires_at>=clock_timestamp() AS unexpired FROM invitations WHERE id=$1",[inviteId])).rows[0],
          accounts:(await setup.query("SELECT id,email,active_organization_id,password_hash IS NOT NULL AS has_password FROM users WHERE email=ANY($1::text[]) ORDER BY email",[[email,replacementEmail]])).rows,
          workspace:(await setup.query("SELECT user_id,role FROM organization_members WHERE organization_id=$1 ORDER BY user_id",[org])).rows,
          project:(await setup.query("SELECT user_id,role FROM project_members WHERE project_id=$1 ORDER BY user_id",[project])).rows,
          pending:(await setup.query("SELECT id, consumed_at IS NOT NULL AS consumed, expires_at>clock_timestamp() AS unexpired FROM pending_signups WHERE invitation_id=$1 ORDER BY id",[inviteId])).rows
        });
        let intermediate:Awaited<ReturnType<typeof read>>|undefined;
        const db={
          query:(sql:string,args?:unknown[])=>writer.query(sql,args),
          transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
            expect(entered).toBe(false);entered=true;
            // Synthetic committed row transitions, no external email and no
            // assertion that every transition has a public producer.
            if(transition==="cancelled"||transition==="declined"||transition==="accepted"){
              await setup.query("UPDATE invitations SET status=$1,accepted_at=CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id=$2",[transition,inviteId,transition==="accepted"]);
            }else if(transition==="rotated"){
              await setup.query("UPDATE invitations SET token=$1 WHERE id=$2",[delayed.hashToken(randomUUID()),inviteId]);
            }else if(transition==="expired"){
              await setup.query("UPDATE invitations SET expires_at=now()-interval '1 day' WHERE id=$1",[inviteId]);
            }else if(transition==="role"){
              await setup.query("UPDATE invitations SET role='manager' WHERE id=$1",[inviteId]);
            }else if(transition==="projects"){
              await setup.query("UPDATE invitations SET project_ids=ARRAY[]::text[] WHERE id=$1",[inviteId]);
            }else if(transition==="email"){
              await setup.query("UPDATE invitations SET email=$1 WHERE id=$2",[replacementEmail,inviteId]);
            }else if(transition==="pending-consumed"){
              await setup.query("UPDATE pending_signups SET consumed_at=now() WHERE id=$1",[pendingId]);
            }else if(transition==="pending-expired"){
              await setup.query("UPDATE pending_signups SET expires_at=now()-interval '1 day' WHERE id=$1",[pendingId]);
            }
            intermediate=await read();
            await writer.query("BEGIN");
            try{const value=await fn(writer as unknown as PoolClient);await writer.query("COMMIT");return value;}
            catch(error){await writer.query("ROLLBACK");throw error;}
          }
        } as unknown as DatabaseService;
        const password=new PasswordService(db,{} as LoginLockoutService);
        const delayed=makeLegacy(db,{password});
        const signin=jest.fn().mockResolvedValue(undefined),welcome=jest.fn().mockResolvedValue(undefined),audit=jest.fn().mockResolvedValue(undefined);
        const otp=new OtpService(db,{} as never,{} as never,{} as never,{} as never);
        const signup=new SignupService(db,{} as never,otp,password,{signInUser:signin} as never,{log:audit} as never,delayed,{schedule:welcome} as never);
        const activity=jest.spyOn(delayed,"logWorkspaceActivity").mockResolvedValue(undefined);
        const projectActivity=jest.spyOn(delayed,"logProjectActivity").mockResolvedValue(undefined);
        const notify=jest.spyOn(delayed,"notifyInvitationAccepted").mockResolvedValue(undefined);
        inviteId=(await setup.query<{id:string}>(`INSERT INTO invitations
          (organization_id,email,role,token,invited_by,status,expires_at,project_ids)
          VALUES ($1,$2,'qa_engineer',$3,$4,'pending',now()+interval '1 day',ARRAY[$5::text]) RETURNING id`,
          [org,email,delayed.hashToken(token),owner,project])).rows[0].id;
        if(staged){
          pendingId=(await setup.query<{id:string}>(`INSERT INTO pending_signups(email,name,first_name,last_name,password_hash,invitation_id,expires_at)
            VALUES ($1,'Registration recipient','Registration','recipient',$2,$3,now()+interval '1 day') RETURNING id`,
            [email,hasPassword?password.hashPassword("Aa1"+randomUUID().slice(0,8)):null,inviteId])).rows[0].id;
          await setup.query("INSERT INTO otp_codes(email,code_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",[email,createHash("sha256").update(code,"utf8").digest("base64url")]);
        }
        const before=await read();
        expect(before).toEqual({invitation:{status:"pending",accepted:false,token:delayed.hashToken(token),role:"qa_engineer",email,project_ids:[project],unexpired:true},
          accounts:[],workspace:[{user_id:owner,role:"owner"}],project:[{user_id:owner,role:"owner"}],
          pending:staged?[{id:pendingId,consumed:false,unexpired:true}]:[]});
        let error:unknown,result:{userId:string;organizationId:string}|undefined;
        try{
          result=route==="direct"?await delayed.registerFromInvitation(token,{name:"Registration recipient",password:"Aa1"+randomUUID().slice(0,8)}):
            route==="password-otp"?await signup.verifyInviteRegistration(token,code,"127.0.0.1",null,{} as never,{} as never):
              await signup.verifyInviteOtpRegistration(token,code,"127.0.0.1",null,{} as never,{} as never);
        }catch(caught){error=caught;}
        expect(entered).toBe(true);expect(intermediate).toBeDefined();
        const actual=await read();
        if(transition==="unchanged"){
          expect(error).toBeUndefined();expect(result?.organizationId).toBe(org);
          const userId=result!.userId;
          expect(actual).toEqual({invitation:{...before.invitation,status:"accepted",accepted:true},
            accounts:[{id:userId,email,active_organization_id:org,has_password:hasPassword}],
            workspace:[...before.workspace,{user_id:userId,role:"qa_engineer"}].sort((a,b)=>a.user_id.localeCompare(b.user_id)),
            project:[...before.project,{user_id:userId,role:"qa_engineer"}].sort((a,b)=>a.user_id.localeCompare(b.user_id)),
            pending:staged?[{id:pendingId,consumed:true,unexpired:true}]:[]});
          expect(signin).toHaveBeenCalledTimes(staged?1:0);expect(welcome).toHaveBeenCalledTimes(staged?1:0);expect(audit).toHaveBeenCalledTimes(staged?1:0);
          expect(activity).toHaveBeenCalledTimes(1);expect(projectActivity).toHaveBeenCalledTimes(1);expect(notify).toHaveBeenCalledTimes(1);
        }else{
          expect(intermediate!.accounts).toEqual([]);
          expect(intermediate!.workspace).toEqual(before.workspace);expect(intermediate!.project).toEqual(before.project);
          if(transition.startsWith("pending-"))expect(intermediate!.pending).not.toEqual(before.pending);
          else expect(intermediate!.invitation).not.toEqual(before.invitation);
          expect(actual).toEqual(intermediate);
          expect([400,403,404,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
          expect(result).toBeUndefined();expect(activity).not.toHaveBeenCalled();expect(projectActivity).not.toHaveBeenCalled();expect(notify).not.toHaveBeenCalled();
          expect(signin).not.toHaveBeenCalled();expect(welcome).not.toHaveBeenCalled();expect(audit).not.toHaveBeenCalled();
        }
      }finally{
        try{
          if(pendingId)await setup.query("DELETE FROM pending_signups WHERE id=$1",[pendingId]);
          if(route!=="direct")await setup.query("DELETE FROM otp_codes WHERE email=$1",[email]);
          if(inviteId)await setup.query("DELETE FROM invitations WHERE id=$1",[inviteId]);
          if(project)await setup.query("DELETE FROM project_members WHERE project_id=$1",[project]);
          if(org)await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
          if(project)await setup.query("DELETE FROM projects WHERE id=$1",[project]);
          if(org)await setup.query("UPDATE users SET active_organization_id=NULL WHERE active_organization_id=$1 AND email=ANY($2::text[])",[org,[email,replacementEmail]]);
          if(org)await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
          await setup.query("DELETE FROM users WHERE id=$1 OR email=ANY($2::text[])",[owner,[email,replacementEmail]]);
        }finally{await Promise.allSettled([writer.end(),setup.end()]);}
      }
    },30000
  );


  // Self-service uses a different account writer from staged invitations.
  // Hold the historical boundary after pending selection, before BEGIN.
  // Do not prescribe whether a refused signup consumes its otherwise valid OTP.
  it.each(["unchanged","expired","consumed"] as const)(
    "revalidates self-service pending signup after committed %s transition",
    async transition=>{
      const email=`self-signup-${randomUUID()}@tesbo.invalid`,code="714203";
      const setup=new Client({connectionString:databaseUrl,statement_timeout:10000});
      const writer=new Client({connectionString:databaseUrl,statement_timeout:10000});
      let pendingId:string|undefined;
      try{
        await setup.connect();await writer.connect();
        const pid=async(c:Client)=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        expect(await pid(setup)).not.toBe(await pid(writer));
        const read=async()=>({
          accounts:(await setup.query("SELECT id,email,first_name,last_name,password_hash IS NOT NULL AS has_password FROM users WHERE email=$1",[email])).rows,
          pending:(await setup.query("SELECT id,consumed_at IS NOT NULL AS consumed,expires_at>clock_timestamp() AS unexpired FROM pending_signups WHERE id=$1",[pendingId])).rows
        });
        let entered=false,intermediate:Awaited<ReturnType<typeof read>>|undefined;
        const db={
          query:(sql:string,args?:unknown[])=>writer.query(sql,args),
          transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
            expect(entered).toBe(false);entered=true;
            if(transition==="expired")await setup.query("UPDATE pending_signups SET expires_at=now()-interval '1 day' WHERE id=$1",[pendingId]);
            if(transition==="consumed")await setup.query("UPDATE pending_signups SET consumed_at=now() WHERE id=$1",[pendingId]);
            intermediate=await read();
            await writer.query("BEGIN");
            try{const result=await fn(writer as unknown as PoolClient);await writer.query("COMMIT");return result;}
            catch(error){await writer.query("ROLLBACK");throw error;}
          }
        } as unknown as DatabaseService;
        const password=new PasswordService(db,{} as LoginLockoutService);
        const otp=new OtpService(db,{} as never,{} as never,{} as never,{} as never);
        const signin=jest.fn().mockResolvedValue(undefined),welcome=jest.fn().mockResolvedValue(undefined),audit=jest.fn().mockResolvedValue(undefined);
        const signup=new SignupService(db,{} as never,otp,password,{signInUser:signin} as never,{log:audit} as never,
          makeLegacy(db,{password}),{schedule:welcome} as never);
        pendingId=(await setup.query<{id:string}>(`INSERT INTO pending_signups(email,name,first_name,last_name,password_hash,expires_at)
          VALUES ($1,'Synthetic Signup','Synthetic','Signup',$2,now()+interval '1 day') RETURNING id`,
          [email,password.hashPassword("Aa1"+randomUUID().slice(0,8))])).rows[0].id;
        await setup.query("INSERT INTO otp_codes(email,code_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
          [email,createHash("sha256").update(code,"utf8").digest("base64url")]);
        expect(await read()).toEqual({accounts:[],pending:[{id:pendingId,consumed:false,unexpired:true}]});
        let result:{ok:boolean;userId:string}|undefined,error:unknown;
        try{result=await signup.verifySelfServeSignup(email,code,"127.0.0.1",null,{} as never,{} as never);}
        catch(caught){error=caught;}
        expect(entered).toBe(true);expect(intermediate).toBeDefined();
        const actual=await read();
        if(transition==="unchanged"){
          expect(error).toBeUndefined();expect(result?.ok).toBe(true);
          expect(actual).toEqual({accounts:[{id:result!.userId,email,first_name:"Synthetic",last_name:"Signup",has_password:true}],
            pending:[{id:pendingId,consumed:true,unexpired:true}]});
          expect(signin).toHaveBeenCalledTimes(1);expect(welcome).toHaveBeenCalledTimes(1);expect(audit).toHaveBeenCalledTimes(1);
        }else{
          expect(intermediate).toEqual({accounts:[],pending:[{id:pendingId,consumed:transition==="consumed",unexpired:transition!=="expired"}]});
          expect(actual).toEqual(intermediate);
          expect([400,401,403,404,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
          expect(result).toBeUndefined();expect(signin).not.toHaveBeenCalled();expect(welcome).not.toHaveBeenCalled();expect(audit).not.toHaveBeenCalled();
        }
      }finally{
        try{
          if(pendingId)await setup.query("DELETE FROM pending_signups WHERE id=$1",[pendingId]);
          await setup.query("DELETE FROM otp_codes WHERE email=$1",[email]);
          await setup.query("DELETE FROM users WHERE email=$1",[email]);
        }finally{await Promise.allSettled([setup.end(),writer.end()]);}
      }
    },30000
  );

  // Real OTP storage, two distinct sessions. A single-use credential must be
  // claimed at most once even when both callers observe the same old row.
  it("claims a single OTP only once across concurrent verification",async()=>{
    const email=`otp-concurrency-${randomUUID()}@tesbo.invalid`,code="714203";
    const clients=[new Client({connectionString:databaseUrl,statement_timeout:10000}),new Client({connectionString:databaseUrl,statement_timeout:10000}),new Client({connectionString:databaseUrl,statement_timeout:10000})];
    const [setup,first,second]=clients;
    let release!:()=>void;const bothRead=new Promise<void>(resolve=>{release=resolve;});
    let reads=0;let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.all(clients.map(c=>c.connect()));
      const pids=await Promise.all(clients.map(async c=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      expect(new Set(pids).size).toBe(3);
      await setup.query("INSERT INTO otp_codes(email,code_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
        [email,createHash("sha256").update(code,"utf8").digest("base64url")]);
      const read=async()=> (await setup.query("SELECT used_at IS NOT NULL AS used FROM otp_codes WHERE email=$1",[email])).rows;
      expect(await read()).toEqual([{used:false}]);
      const make=(c:Client)=>{
        const query=async(sql:string,args?:unknown[])=>{
          const result=await c.query(sql,args);
          // Only intercept the historical nonlocking read. An atomic claim or
          // locking transaction must be allowed to serialize naturally.
          if(/^\s*SELECT/i.test(sql)&&/FROM otp_codes/i.test(sql)&&!/FOR\s+UPDATE/i.test(sql)&&result.rows.length===1){
            reads++;if(reads===2)release();
            await bothRead;
          }
          return result;
        };
        const db={query,transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
          await c.query("BEGIN");
          try{const result=await fn({query} as unknown as PoolClient);await c.query("COMMIT");return result;}
          catch(error){await c.query("ROLLBACK");throw error;}
        }} as unknown as DatabaseService;
        return new OtpService(db,{} as never,{} as never,{} as never,{} as never);
      };
      const a=make(first),b=make(second);
      expect(await a.verifyOtpCode(email,"wrong")).toBe(false);
      // Bound an unmatched historical seam; fail fixture, not target, if it
      // could not be reproduced. No real mail or session creation occurs.
      timer=setTimeout(release,4000);
      const outcomes=await Promise.all([a.verifyOtpCode(email,code),b.verifyOtpCode(email,code)]);
      clearTimeout(timer);timer=undefined;
      expect([0,2]).toContain(reads);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await read()).toEqual([{used:true}]);
      expect(await a.verifyOtpCode(email,code)).toBe(false);
    }finally{
      release();if(timer)clearTimeout(timer);
      try{await setup.query("DELETE FROM otp_codes WHERE email=$1",[email]);}
      finally{await Promise.allSettled(clients.map(c=>c.end()));}
    }
  },30000);

  // Password reset uses a distinct credential owner from OTP verification.
  // Verify the persisted winning password, not merely the response count.
  it("consumes one password reset token at most once across concurrent requests",async()=>{
    const user=randomUUID(),email=`reset-concurrency-${user}@tesbo.invalid`,token=randomUUID();
    const candidates=["ResetWinnerA1","ResetWinnerB2"];
    const clients=[new Client({connectionString:databaseUrl,statement_timeout:10000}),new Client({connectionString:databaseUrl,statement_timeout:10000}),new Client({connectionString:databaseUrl,statement_timeout:10000})];
    const [setup,first,second]=clients;
    let release!:()=>void;const bothRead=new Promise<void>(resolve=>{release=resolve;});
    let reads=0;let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.all(clients.map(c=>c.connect()));
      const pids=await Promise.all(clients.map(async c=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      expect(new Set(pids).size).toBe(3);
      await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Reset regression user')",[user,email]);
      await setup.query("INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
        [user,createHash("sha256").update(token,"utf8").digest("base64url")]);
      const read=async()=> (await setup.query("SELECT used_at IS NOT NULL AS used FROM password_reset_tokens WHERE user_id=$1",[user])).rows;
      expect(await read()).toEqual([{used:false}]);
      const make=(c:Client)=>{
        const query=async(sql:string,args?:unknown[])=>{
          const result=await c.query(sql,args);
          // Bound only the historical nonlocking read; permit atomic claims
          // and locking transactions to serialize normally.
          if(/^\s*SELECT/i.test(sql)&&/FROM password_reset_tokens/i.test(sql)&&!/FOR\s+UPDATE/i.test(sql)&&result.rows.length===1){
            reads++;if(reads===2)release();await bothRead;
          }
          return result;
        };
        const db={query,transaction:async<T>(fn:(locked:PoolClient)=>Promise<T>)=>{
          await c.query("BEGIN");
          try{const result=await fn({query} as unknown as PoolClient);await c.query("COMMIT");return result;}
          catch(error){await c.query("ROLLBACK");throw error;}
        }} as unknown as DatabaseService;
        const lockout={clear:jest.fn().mockResolvedValue(undefined)} as unknown as LoginLockoutService;
        const password=new PasswordService(db,lockout);
        const cache={invalidateAllForUser:jest.fn().mockResolvedValue(undefined)};
        const reset=new PasswordResetService(db,{} as never,{} as never,password,cache as never);
        return {reset,password,cache,lockout};
      };
      const a=make(first),b=make(second);
      expect(await a.reset.resetPassword("wrong-token",candidates[0])).toBeNull();
      expect(await read()).toEqual([{used:false}]);
      timer=setTimeout(release,4000);
      const results=await Promise.all([a.reset.resetPassword(token,candidates[0]),b.reset.resetPassword(token,candidates[1])]);
      clearTimeout(timer);timer=undefined;
      expect([0,2]).toContain(reads);
      expect(results.filter(x=>x===user)).toHaveLength(1);
      expect(results.filter(x=>x===null)).toHaveLength(1);
      expect(await read()).toEqual([{used:true}]);
      const readPassword=new PasswordService({query:(sql:string,args?:unknown[])=>setup.query(sql,args)} as unknown as DatabaseService,{} as LoginLockoutService);
      const winner=results.indexOf(user);
      expect(await readPassword.verifyCurrentPassword(user,candidates[winner])).toBe(true);
      expect(await readPassword.verifyCurrentPassword(user,candidates[1-winner])).toBe(false);
      expect(a.cache.invalidateAllForUser.mock.calls.length+b.cache.invalidateAllForUser.mock.calls.length).toBe(1);
      expect(await a.reset.resetPassword(token,"ReplayPassword3")).toBeNull();
      expect(await readPassword.verifyCurrentPassword(user,candidates[winner])).toBe(true);
    }finally{
      release();if(timer)clearTimeout(timer);
      try{await setup.query("DELETE FROM password_reset_tokens WHERE user_id=$1",[user]);
        await setup.query("DELETE FROM users WHERE id=$1",[user]);}
      finally{await Promise.allSettled(clients.map(c=>c.end()));}
    }
  },30000);

  // Each delayed writer has already read the old invitation. A second native
  // service completes its transition before the old request proceeds. This
  // extends the invitation acceptance/registration family, not a new fixture DB.
  it.each([
    ["cancel","accept"],["cancel","decline"],
    ["resend","accept"],["resend","cancel"],["resend","decline"],
    ["decline","accept"],["decline","cancel"],["decline","resend"],
    ["decline","expire"],["lookup","resend"],["validate","resend"]
  ] as const)("preserves the winning invitation state when delayed %s overlaps %s",async (operation,winner)=>{
    const owner=randomUUID(),recipient=randomUUID(),users=[owner,recipient];
    const address=`invite-lifecycle-${recipient}@tesbo.invalid`,token=randomUUID();
    const setup=new Client({connectionString:databaseUrl,statement_timeout:10000});
    const writer=new Client({connectionString:databaseUrl,statement_timeout:10000});
    let org:string|undefined,inviteId:string|undefined;
    try{
      await setup.connect();await writer.connect();
      const pid=async(c:Client)=>(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      expect(await pid(setup)).not.toBe(await pid(writer));
      await setup.query("INSERT INTO users(id,email,name) VALUES ($1,$2,'Invitation owner'),($3,$4,'Invitation recipient')",
        [owner,`invite-lifecycle-${owner}@tesbo.invalid`,recipient,address]);
      org=(await setup.query<{id:string}>("INSERT INTO organizations(name,slug) VALUES ('Invitation lifecycle CI',$1) RETURNING id",
        [`invite-lifecycle-${owner}`])).rows[0].id;
      await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[org,owner]);
      await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=$2",[org,owner]);
      const tx=async<T>(conn:Client,fn:(locked:PoolClient)=>Promise<T>)=>{
        await conn.query("BEGIN");
        try{const value=await fn(conn as unknown as PoolClient);await conn.query("COMMIT");return value;}
        catch(error){await conn.query("ROLLBACK");throw error;}
      };
      // Explicit local doubles ensure even native resend cannot send external mail.
      const mailOther=jest.fn(async()=>undefined),mailDelayed=jest.fn(async()=>undefined);
      const collaborators=(sendInvite:typeof mailOther)=>({email:{sendInvite} as unknown as import("../auth/email.service").EmailService});
      const other=makeLegacy({
        query:(sql:string,args?:unknown[])=>setup.query(sql,args),
        transaction:<T>(fn:(locked:PoolClient)=>Promise<T>)=>tx(setup,fn)
      } as unknown as DatabaseService,collaborators(mailOther));
      jest.spyOn(other,"logWorkspaceActivity").mockResolvedValue(undefined);
      jest.spyOn(other,"logProjectActivity").mockResolvedValue(undefined);
      jest.spyOn(other,"notifyInvitationAccepted").mockResolvedValue(undefined);
      jest.spyOn(other as unknown as {notifyInvitationCreated:()=>Promise<void>},"notifyInvitationCreated").mockResolvedValue(undefined);
      const startsExpired=operation==="lookup"||operation==="validate";
      inviteId=(await setup.query<{id:string}>(`INSERT INTO invitations
        (organization_id,email,role,token,invited_by,status,expires_at,project_ids)
        VALUES ($1,$2,'qa_engineer',$3,$4,'pending',clock_timestamp()+$5::interval,ARRAY[]::text[]) RETURNING id`,
        [org,address,other.hashToken(token),owner,startsExpired?"-1 day":"1 day"])).rows[0].id;
      const read=async()=>({
        invitation:(await setup.query("SELECT * FROM invitations WHERE id=$1",[inviteId])).rows[0],
        memberships:(await setup.query("SELECT user_id,role FROM organization_members WHERE organization_id=$1 ORDER BY user_id",[org])).rows,
        recipient:(await setup.query("SELECT active_organization_id FROM users WHERE id=$1",[recipient])).rows[0]
      });
      const before=await read();
      expect(before.invitation).toMatchObject({status:"pending",token:other.hashToken(token),accepted_at:null,email:address});
      expect(before.memberships).toEqual([{user_id:owner,role:"owner"}]);
      expect(before.recipient.active_organization_id).toBeNull();
      let entered=false,refreshAttempts=0;
      let intermediate:Awaited<ReturnType<typeof read>>|undefined;
      const delayed=makeLegacy({
        query:async(sql:string,args?:unknown[])=>{
          if(/UPDATE\s+notifications/i.test(sql))refreshAttempts++;
          const value=await writer.query(sql,args);
          if(!entered&&/^\s*SELECT\b/i.test(sql)&&/FROM\s+invitations\b/i.test(sql)&&value.rows[0]?.id===inviteId){
            entered=true;
            expect(value.rows[0].status).toBe("pending");
            if(winner==="accept")await other.acceptInvitation(recipient,token);
            if(winner==="decline")await other.declineInvitation(recipient,token);
            if(winner==="cancel")await other.cancelInvitation(owner,inviteId!);
            if(winner==="resend")await other.resendInvitation(owner,inviteId!);
            // This control represents a deadline reached after the old read.
            // Unlike the native sibling transitions it is a synthetic clock fixture.
            if(winner==="expire"){
              const changed=await setup.query("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 day' WHERE id=$1",[inviteId]);
              expect(changed.rowCount).toBe(1);
            }
            intermediate=await read();
          }
          return value;
        },
        transaction:<T>(fn:(locked:PoolClient)=>Promise<T>)=>tx(writer,fn)
      } as unknown as DatabaseService,collaborators(mailDelayed));
      const activity=jest.spyOn(delayed,"logWorkspaceActivity").mockResolvedValue(undefined);
      const notification=jest.spyOn(delayed as unknown as {notifyInvitationCreated:()=>Promise<void>},"notifyInvitationCreated").mockResolvedValue(undefined);
      let error:unknown;
      try{
        if(operation==="cancel")await delayed.cancelInvitation(owner,inviteId);
        if(operation==="resend")await delayed.resendInvitation(owner,inviteId);
        if(operation==="decline")await delayed.declineInvitation(recipient,token);
        if(operation==="lookup")await delayed.getInvitationByToken(token);
        if(operation==="validate")await delayed.getInvitationRowOrThrow(token);
      }catch(caught){error=caught;}
      // An alternative implementation that eliminates the preliminary read
      // needs an adapted seam; failure to reach it is not a target verdict.
      expect(entered).toBe(true);
      expect(intermediate).toBeDefined();
      const won=intermediate!;
      expect(won.invitation.status).toBe(winner==="accept"?"accepted":winner==="decline"?"declined":winner==="cancel"?"cancelled":"pending");
      if(winner==="resend"){
        expect(won.invitation.token).not.toBe(before.invitation.token);
        expect(new Date(won.invitation.expires_at).getTime()).toBeGreaterThan(Date.now());
        expect(mailOther).toHaveBeenCalledTimes(1);
      }else expect(mailOther).not.toHaveBeenCalled();
      if(winner==="accept"){
        expect(won.invitation.accepted_at).not.toBeNull();
        expect(won.memberships).toEqual(expect.arrayContaining([{user_id:owner,role:"owner"},{user_id:recipient,role:"qa_engineer"}]));
        expect(won.memberships).toHaveLength(2);
        expect(won.recipient.active_organization_id).toBe(org);
      }else{
        expect(won.memberships).toEqual(before.memberships);
        expect(won.recipient).toEqual(before.recipient);
      }
      if(winner==="expire")expect(new Date(won.invitation.expires_at).getTime()).toBeLessThan(Date.now());
      // Do not require a specific read projection after a concurrent resend:
      // an old read may safely linearize before it. Never overwrite the winner.
      expect(await read()).toEqual(won);
      if(operation!=="lookup")expect([400,403,404,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
      else if(error)expect([400,404,409]).toContain((error as {getStatus?:()=>number})?.getStatus?.());
      expect(activity).not.toHaveBeenCalled();expect(mailDelayed).not.toHaveBeenCalled();
      expect(notification).not.toHaveBeenCalled();expect(refreshAttempts).toBe(0);
    }finally{
      try{
        if(inviteId)await setup.query("DELETE FROM invitations WHERE id=$1",[inviteId]);
        if(org)await setup.query("DELETE FROM organization_members WHERE organization_id=$1",[org]);
        if(org)await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=ANY($1::uuid[]) AND active_organization_id=$2",[users,org]);
        if(org)await setup.query("DELETE FROM organizations WHERE id=$1",[org]);
        await setup.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[users]);
      }finally{await Promise.allSettled([writer.end(),setup.end()]);}
    }
  },30000);

  it("rejects manual UI/MCP edits to finalized automated executions, while allowing open ones", async () => {
    // Reuse the existing test case in a distinct automation Run. All records
    // remain in this suite's disposable PostgreSQL transaction and roll back.
    const run = await client.query<{ id: string }>(
      "INSERT INTO cycles (project_id, name, source, status) VALUES ($1, 'Attribution automation guard', 'automation', 'In Progress') RETURNING id",
      [projectId]
    );
    const item = await client.query<{ id: string }>(
      "INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position) VALUES ($1, $2, 'Attribution regression', 1) RETURNING id",
      [run.rows[0].id, testcaseId]
    );
    const execution = await client.query<{ id: string }>(
      "INSERT INTO executions (cycle_item_id, status, executed_by) VALUES ($1, 'Passed', $2) RETURNING id",
      [item.rows[0].id, original]
    );

    const svc = makeLegacy({
      query: (sql: string, args?: unknown[]) => client.query(sql, args),
      transaction: async <T>(fn: (locked: PoolClient) => Promise<T>) =>
        fn(client as unknown as PoolClient)
    } as unknown as DatabaseService);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    jest.spyOn(svc as unknown as { notifyExecutionChange: (...args: unknown[]) => Promise<void> }, "notifyExecutionChange")
      .mockResolvedValue(undefined);

    // An open automation Run still permits authorized manual edits.
    await svc.updateExecution(execution.rows[0].id, actor, { status: "Failed" });
    let stored = await client.query<{ status: string }>(
      "SELECT status FROM executions WHERE id = $1", [execution.rows[0].id]
    );
    expect(stored.rows[0].status).toBe("Failed");

    await client.query(
      "UPDATE cycles SET status = 'Completed', closed_at = now() WHERE id = $1", [run.rows[0].id]
    );
    await expect(svc.updateExecution(execution.rows[0].id, actor, { status: "Passed" }))
      .rejects.toBeInstanceOf(ConflictException);
    await expect(svc.updateExecution(execution.rows[0].id, actor, { actualResult: "Late human correction" }))
      .rejects.toBeInstanceOf(ConflictException);
    await expect(svc.updateExecution(execution.rows[0].id, actor, { assigneeId: null }))
      .rejects.toBeInstanceOf(ConflictException);
    stored = await client.query(
      "SELECT status, executed_by, actual_result FROM executions WHERE id = $1",
      [execution.rows[0].id]
    );
    expect(stored.rows[0]).toMatchObject({
      status: "Failed", executed_by: actor, actual_result: null
    });
  });

});
