import { approveTestcase, createTestcaseFixtureResponse } from "../utils/testcase-approval";
import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { Client } from "pg";
import { env } from "../utils/env";
import { column, exec, literal, scalar } from "../utils/psql";
import {
  anonymousContext,
  loginAs,
  provisionRbacTenant,
  rbacSuiteSkipReason,
  type RbacTenant,
} from "../utils/rbac-tenant";

/*
 * Execution bulk operations, run schedules, and public share links.
 *
 * Wave 7, on its own workspace ("exec-ops") because it deletes runs.
 *
 * READ THIS BEFORE "FIXING" A RED TEST IN HERE. The two bulk routes are still controller stubs with
 * empty bodies that answer 2xx without doing anything:
 *
 *   POST   /api/cycles/:cycleId/executions/bulk-assign     bulkAssign() {}
 *   POST   /api/cycles/:cycleId/executions/bulk-status     bulkStatus() {}
 *
 * Their tests are RED until the product either implements them or removes them — the same two valid
 * outcomes §3 bug 15 had for the import stubs. They are deliberately not weakened: a bulk-status call
 * that reports success and changes nothing is exactly the failure a suite exists to catch, and a
 * green test here would convert it into silence.
 *
 * Run schedules used to be stubs too. They are now persisted in cycle_run_schedules (EXO-A-07/08),
 * and a worker creates a new Test Run for each due occurrence (EXO-A-08b).
 */

test.describe("execution bulk operations, schedules and share links", () => {
  let tenant: RbacTenant | null = null;
  let asOwner: APIRequestContext;
  let asQa: APIRequestContext;
  let asGuest: APIRequestContext;
  let anon: APIRequestContext;

  test.beforeAll(async () => {
    tenant = await provisionRbacTenant("exec-ops");
    if (!tenant) return;
    asOwner = await loginAs(tenant.owner);
    asQa = await loginAs(tenant.qa);
    asGuest = await loginAs(tenant.guest);
    anon = await anonymousContext();
    purge(tenant);
  });

  test.afterAll(async () => {
    if (tenant) purge(tenant);
    await Promise.all([asOwner, asQa, asGuest, anon].filter(Boolean).map((c) => c.dispose()));
  });

  test.beforeEach(() => {
    const reason = rbacSuiteSkipReason(tenant);
    test.skip(reason !== null, reason ?? "");
  });

  test.afterEach(() => {
    if (tenant) purge(tenant);
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  function purge(t: RbacTenant): void {
    const projects = `${literal(t.mainProjectId)}, ${literal(t.secondProjectId)}`;
    exec(
      "DELETE FROM executions WHERE cycle_item_id IN (SELECT ci.id FROM cycle_items ci JOIN cycles c " +
        `ON c.id = ci.cycle_id WHERE c.project_id IN (${projects}));`,
    );
    exec(`DELETE FROM cycle_items WHERE cycle_id IN (SELECT id FROM cycles WHERE project_id IN (${projects}));`);
    exec(`DELETE FROM cycles WHERE project_id IN (${projects});`);
    exec(`DELETE FROM testcases WHERE project_id IN (${projects}) AND title LIKE 'E2E ExecOps%';`);
  }

  function stamp(label: string): string {
    return `E2E ExecOps ${label} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
  }

  async function approveBulkFixtureCases(testcaseIds: string[]): Promise<void> {
    // Setup uses genuine human review receipts. Keep concurrency bounded so the large-selection
    // timing below measures only adding cases to the run, not approval fixture preparation.
    for (let offset = 0; offset < testcaseIds.length; offset += 8) {
      await Promise.all(testcaseIds.slice(offset, offset + 8).map((id) => approveTestcase(asOwner, tenant!.mainProjectId, id)));
    }
  }

  /** A run with `count` test cases in it, each with a fresh Untested execution. */
  async function seedRun(count = 3, projectId?: string): Promise<{ cycleId: string; executionIds: string[] }> {
    const project = projectId ?? tenant!.mainProjectId;
    const testcaseIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = await createTestcaseFixtureResponse(asOwner, `/api/projects/${project}/testcases`, {
        data: { title: stamp(`case ${i + 1}`), status: "Approved" },
        failOnStatusCode: false,
      });
      expect(res.status(), `seeding a test case — ${await res.text()}`).toBe(201);
      testcaseIds.push((await res.json()).id);
    }

    const cycle = await asOwner.post(`/api/projects/${project}/cycles`, {
      data: { name: stamp("run") },
      failOnStatusCode: false,
    });
    expect(cycle.status(), `seeding a run — ${await cycle.text()}`).toBe(201);
    const cycleId = (await cycle.json()).id;

    const added = await asOwner.post(`/api/cycles/${cycleId}/testcases`, {
      data: { testcaseIds },
      failOnStatusCode: false,
    });
    expect(added.status()).toBeLessThan(400);

    const executions = await (await asOwner.get(`/api/cycles/${cycleId}/executions`)).json();
    return { cycleId, executionIds: executions.map((e: any) => e.id) };
  }

  async function expectRefused(res: APIResponse, what: string): Promise<void> {
    expect([400, 401, 403, 404], `${what} answered with ${res.status()}: ${await res.text()}`).toContain(res.status());
  }

  function executionStatuses(cycleId: string): string[] {
    return scalar(
      "SELECT COALESCE(string_agg(e.status, ',' ORDER BY e.id), '') FROM executions e JOIN cycle_items ci " +
        `ON ci.id = e.cycle_item_id WHERE ci.cycle_id = ${literal(cycleId)};`,
    )
      .split(",")
      .filter(Boolean);
  }

  // ─── Bulk status ──────────────────────────────────────────────────────────

  test("EXO-A-01 setting the status of several executions at once applies it to all of them", { tag: '@tesbo.testId("TES-TC-174")' }, async () => {
    const { cycleId, executionIds } = await seedRun(3);
    expect(executionStatuses(cycleId)).toEqual(["Untested", "Untested", "Untested"]);

    const res = await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-status`, {
      data: { executionIds, status: "Passed" },
      failOnStatusCode: false,
    });
    expect(res.status(), `bulk-status answered ${res.status()}: ${await res.text()}`).toBeLessThan(400);

    // The assertion the route exists for. `bulkStatus() {}` is an empty controller method, so this
    // is red: the call reports success and every execution is still Untested. Do not relax it — the
    // UI offers this action on a multi-select and tells the user it worked.
    const statuses = executionStatuses(cycleId);
    expect(statuses, "bulk-status reported success but changed nothing").toEqual(["Passed", "Passed", "Passed"]);
  });

  test("EXO-A-02 bulk status leaves executions outside the selection alone", { tag: '@tesbo.testId("TES-TC-175")' }, async () => {
    const { cycleId, executionIds } = await seedRun(3);
    const selected = executionIds.slice(0, 2);

    await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-status`, {
      data: { executionIds: selected, status: "Failed" },
      failOnStatusCode: false,
    });

    const failed = Number(
      scalar(
        "SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id " +
          `WHERE ci.cycle_id = ${literal(cycleId)} AND e.status = 'Failed';`,
      ),
    );
    expect(failed, "a partial bulk selection did not apply to exactly the selected executions").toBe(2);
  });

  test("EXO-A-03 bulk status refuses an unknown status value", { tag: '@tesbo.testId("TES-TC-176")' }, async () => {
    const { cycleId, executionIds } = await seedRun(2);
    const res = await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-status`, {
      data: { executionIds, status: "Bananas" },
      failOnStatusCode: false,
    });
    // executions.status has a CHECK constraint, so an unknown value must be refused at the edge
    // rather than reaching Postgres — and it must certainly not be stored.
    expect(res.status(), `an unknown status answered ${res.status()}`).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
    expect(executionStatuses(cycleId).every((s) => s === "Untested")).toBe(true);
  });

  test("EXO-A-04 bulk assignment sets the assignee on every selected execution", { tag: '@tesbo.testId("TES-TC-177")' }, async () => {
    const { cycleId, executionIds } = await seedRun(2);
    const res = await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-assign`, {
      data: { executionIds, assigneeId: tenant!.qa.userId },
      failOnStatusCode: false,
    });
    expect(res.status(), `bulk-assign answered ${res.status()}: ${await res.text()}`).toBeLessThan(400);

    // Red for the same reason as EXO-A-01: `bulkAssign() {}` does nothing.
    const assigned = Number(
      scalar(
        "SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id " +
          `WHERE ci.cycle_id = ${literal(cycleId)} AND e.assignee_id = ${literal(tenant!.qa.userId)};`,
      ),
    );
    expect(assigned, "bulk-assign reported success but assigned nobody").toBe(2);
  });

  test("EXO-A-05 bulk assignment refuses someone who is not a member of the project", { tag: '@tesbo.testId("TES-TC-178")' }, async () => {
    const { cycleId, executionIds } = await seedRun(1);
    const res = await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-assign`, {
      data: { executionIds, assigneeId: tenant!.guest.userId },
      failOnStatusCode: false,
    });
    // Assigning work to somebody who cannot open the project produces an execution nobody can
    // action, so the guard belongs here rather than in the UI's picker.
    expect(res.status(), `assigning a non-member answered ${res.status()}`).toBeGreaterThanOrEqual(400);
    expect(
      scalar(
        "SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id " +
          `WHERE ci.cycle_id = ${literal(cycleId)} AND e.assignee_id IS NOT NULL;`,
      ),
    ).toBe("0");
  });

  test("EXO-A-06 neither bulk route answers a caller with no session or from another project", { tag: '@tesbo.testId("TES-TC-179")' }, async () => {
    const { cycleId, executionIds } = await seedRun(2);

    for (const [what, api] of [
      ["anonymous", anon],
      ["non-member", asGuest],
    ] as const) {
      for (const [route, data] of [
        ["bulk-status", { executionIds, status: "Passed" }],
        ["bulk-assign", { executionIds, assigneeId: tenant!.qa.userId }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await api.post(`/api/cycles/${cycleId}/executions/${route}`, { data, failOnStatusCode: false });
        await expectRefused(res, `${route} (${what})`);
      }
    }
    // Whatever the routes do or don't do, an outsider must not be able to rewrite a run's results.
    expect(executionStatuses(cycleId).every((s) => s === "Untested")).toBe(true);
  });

  // ─── Single-execution assignment (the reported bug + its membership gap) ──

  test("EXO-A-08 a single-execution PATCH also refuses a non-member assignee", { tag: '@tesbo.testId("TES-TC-1903")' }, async () => {
    // Unlike bulk-assign (EXO-A-05), the single-execution PATCH used to skip this check entirely —
    // it would accept any UUID as assignee_id with no membership validation at all.
    const { cycleId, executionIds } = await seedRun(1);
    const res = await asOwner.patch(`/api/cycles/${cycleId}/executions/${executionIds[0]}`, {
      data: { assigneeId: tenant!.guest.userId },
      failOnStatusCode: false,
    });
    expect(res.status(), `assigning a non-member via PATCH answered ${res.status()}`).toBeGreaterThanOrEqual(400);
    expect(
      scalar(`SELECT assignee_id FROM executions WHERE id = ${literal(executionIds[0])};`) || null,
    ).toBeNull();
  });

  test("EXO-A-09 a status-only PATCH does not clear an assignee set via bulk-assign", { tag: '@tesbo.testId("TES-TC-1904")' }, async () => {
    // The reported bug, reached through the bulk-assign entry point instead of a direct PATCH: assign
    // via bulk-assign, then touch status only, the way the run detail screen's inline dropdown does.
    const { cycleId, executionIds } = await seedRun(1);
    await asOwner.post(`/api/cycles/${cycleId}/executions/bulk-assign`, {
      data: { executionIds, assigneeId: tenant!.qa.userId },
      failOnStatusCode: false,
    });
    expect(scalar(`SELECT assignee_id FROM executions WHERE id = ${literal(executionIds[0])};`)).toBe(
      tenant!.qa.userId,
    );

    const res = await asOwner.patch(`/api/cycles/${cycleId}/executions/${executionIds[0]}`, {
      data: { status: "Passed" },
      failOnStatusCode: false,
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    expect(
      scalar(`SELECT assignee_id FROM executions WHERE id = ${literal(executionIds[0])};`),
      "a status-only PATCH must not clear an assignee set moments earlier",
    ).toBe(tenant!.qa.userId);
  });

  // ─── Schedules ────────────────────────────────────────────────────────────

  test("EXO-A-07 a created schedule is persisted and listed for its project", { tag: '@tesbo.testId("TES-TC-180")' }, async () => {
    const { cycleId } = await seedRun(1);
    const name = stamp("nightly");
    const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name, cycleId, scheduleType: "recurring", intervalMinutes: 1440, timezone: "UTC" },
      failOnStatusCode: false,
    });
    expect(created.status(), `creating a schedule — ${await created.text()}`).toBe(201);
    const schedule = await created.json();
    expect(schedule).toMatchObject({
      name,
      cycleId,
      enabled: true,
      scheduleType: "recurring",
      intervalMinutes: 1440,
      timezone: "UTC",
    });
    expect(schedule.nextRunAt, "a recurring schedule needs a first fire time").toBeTruthy();

    const listed = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    const row = listed.find((item: { id: string }) => item.id === schedule.id);
    expect(row, "the schedule that was just created is not in the project's list").toBeTruthy();
    expect(row.cycleName, "the list shows which Test Run the schedule fires").toContain("E2E ExecOps");
  });

  test("EXO-A-08 a schedule is updated and deleted, and the list reflects both", { tag: '@tesbo.testId("TES-TC-181")' }, async () => {
    const { cycleId } = await seedRun(1);
    const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("weekly"), cycleId, scheduleType: "recurring", intervalMinutes: 10080 },
      failOnStatusCode: false,
    });
    expect(created.status(), await created.text()).toBe(201);
    const schedule = await created.json();

    const renamed = stamp("weekly-renamed");
    const updated = await asOwner.patch(`/api/cycles/schedules/${schedule.id}`, {
      data: { name: renamed, enabled: false, intervalMinutes: 60 },
      failOnStatusCode: false,
    });
    expect(updated.status(), await updated.text()).toBe(200);
    expect(await updated.json()).toMatchObject({ id: schedule.id, name: renamed, enabled: false, intervalMinutes: 60 });

    const afterUpdate = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    expect(afterUpdate.find((item: { id: string }) => item.id === schedule.id)).toMatchObject({
      name: renamed,
      enabled: false,
      intervalMinutes: 60,
    });

    // A malformed edit is refused at the edge, not stored.
    const invalid = await asOwner.patch(`/api/cycles/schedules/${schedule.id}`, {
      data: { intervalMinutes: 0 },
      failOnStatusCode: false,
    });
    expect(invalid.status()).toBe(400);

    const deleted = await asOwner.delete(`/api/cycles/schedules/${schedule.id}`, { failOnStatusCode: false });
    expect(deleted.status()).toBe(200);
    const afterDelete = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    expect(afterDelete.map((item: { id: string }) => item.id)).not.toContain(schedule.id);
  });

  test("a schedule is updated only from its current idle state after a concurrent lifecycle transition", async () => {
    test.setTimeout(120_000);
    const { cycleId } = await seedRun(1);
    // The existing suite owns a disposable exec-ops tenant. Use the actual
    // application database configured for the test, never a local fallback.
    if (!env.dbUrl) throw new Error("The schedule concurrency test requires the stack's DATABASE_URL");
    const db = new Client({ connectionString: env.dbUrl, connectionTimeoutMillis: 10_000 });
    await db.connect();
    try {
      await db.query("SET statement_timeout = '20s'");
      await db.query("SET idle_in_transaction_session_timeout = '40s'");
      const lockerPid: number = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const listUrl = `/api/projects/${tenant!.mainProjectId}/cycles/schedules`;
      for (const transition of ["claimed", "completed"] as const) {
        await test.step(`reject a stale edit after a ${transition} transition`, async () => {
          const originalName = stamp(`schedule ${transition}`);
          const created = await asOwner.post(listUrl, {
            data: { name: originalName, cycleId, scheduleType: "recurring", intervalMinutes: 1440 },
            failOnStatusCode: false,
          });
          expect(created.status(), await created.text()).toBe(201);
          const schedule = await created.json();
          expect(schedule.isRunning).toBe(false);
          expect(schedule.enabled).toBe(true);
          const scheduleUrl = `/api/cycles/schedules/${schedule.id}`;
          const advanced = new Date(Date.parse(schedule.nextRunAt) + 24 * 60 * 60 * 1000).toISOString();
          // A past first-start is legitimate history after a recurring
          // occurrence, while its actionable next occurrence is still future.
          // Seed only this disposable schedule; do not trigger a worker run.
          const seeded = await db.query(
            "UPDATE cycle_run_schedules SET run_at=clock_timestamp()-interval '2 days' WHERE id=$1 AND project_id=$2 AND is_running=false RETURNING run_at",
            [schedule.id, tenant!.mainProjectId]
          );
          expect(seeded.rowCount).toBe(1);
          const inheritedStart = new Date(seeded.rows[0].run_at).toISOString();
          expect(Date.parse(inheritedStart)).toBeLessThan(Date.now());
          const baseline = (await (await asOwner.get(listUrl)).json())
            .find((row: { id: string }) => row.id === schedule.id);
          expect(baseline).toMatchObject({ id: schedule.id, runAt: inheritedStart,
            nextRunAt: schedule.nextRunAt, isRunning: false, enabled: true });
          const requestedName = stamp("rename from old state");
          let transactionOpen = false;
          let patch: Promise<APIResponse> | undefined;
          const durable = async () => (await db.query(
            "SELECT to_jsonb(s) AS state FROM cycle_run_schedules s WHERE id=$1 AND project_id=$2",
            [schedule.id, tenant!.mainProjectId]
          )).rows[0].state;
          try {
            await db.query("BEGIN");
            transactionOpen = true;
            // Hold the equivalent durable row transition (not a simulated
            // execution result from the worker). The service's unlocked read
            // sees the original idle tuple until this transaction commits.
            const changed = await db.query(
              `UPDATE cycle_run_schedules
                 SET is_running=$3, next_run_at=$4, updated_at=clock_timestamp(),
                     last_run_at=CASE WHEN $3 THEN last_run_at ELSE clock_timestamp() END,
                     last_status=CASE WHEN $3 THEN last_status ELSE 'success' END
               WHERE id=$1 AND project_id=$2 AND is_running=false
               RETURNING id`,
              [schedule.id, tenant!.mainProjectId, transition === "claimed", advanced]
            );
            expect(changed.rowCount).toBe(1);
            const committedState = await durable();
            patch = asOwner.patch(scheduleUrl, { data: { name: requestedName }, failOnStatusCode: false });
            // Attach a handler immediately; the request remains awaited after
            // release. Do not use elapsed sleeps as evidence of the race.
            void patch.catch(() => undefined);
            await expect.poll(
              () => scalar(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND ${lockerPid}=ANY(pg_blocking_pids(pid))
                  AND query ILIKE '%UPDATE cycle_run_schedules%');`),
              { message: "the actual schedule edit must reach the row update while the transition is held",
                timeout: 15_000, intervals: [100, 250, 500] }
            ).toBe("t");
            await db.query("COMMIT");
            transactionOpen = false;
            const response = await patch;
            expect(response.status(), await response.text()).toBe(409);
            expect(await response.text()).toMatch(/schedule changed|SCHEDULE_CHANGED/i);
            expect(await durable()).toEqual(committedState);

            if (transition === "claimed") {
              // Release the test's synthetic claim before retry; no actual run
              // is asserted. Existing EXO-A-08b verifies real worker creation.
              await db.query(
                "UPDATE cycle_run_schedules SET is_running=false, updated_at=clock_timestamp() WHERE id=$1 AND project_id=$2",
                [schedule.id, tenant!.mainProjectId]
              );
            }
            const refreshed = (await (await asOwner.get(listUrl)).json())
              .find((row: { id: string }) => row.id === schedule.id);
            expect(refreshed).toMatchObject({ id: schedule.id, name: originalName,
              runAt: inheritedStart, nextRunAt: advanced, isRunning: false });
            const retried = await asOwner.patch(scheduleUrl, { data: { name: requestedName }, failOnStatusCode: false });
            expect(retried.status(), await retried.text()).toBe(200);
            expect(await retried.json()).toMatchObject({ id: schedule.id, name: requestedName,
              runAt: inheritedStart, nextRunAt: advanced, isRunning: false });
            const saved = await durable();
            expect(saved.name).toBe(requestedName);
            expect(new Date(saved.next_run_at).toISOString()).toBe(advanced);
            expect(new Date(saved.run_at).toISOString()).toBe(inheritedStart);

            await test.step("recompute from the refreshed historical start without resurrecting it", async () => {
              // Disable as part of the edit so even the failing-first
              // implementation cannot dispatch the past occurrence.
              const intervalMinutes = 17;
              const before = Date.now();
              const edited = await asOwner.patch(scheduleUrl, {
                data: { intervalMinutes, enabled: false }, failOnStatusCode: false
              });
              const after = Date.now();
              expect(edited.status(), await edited.text()).toBe(200);
              const body = await edited.json();
              expect(body).toMatchObject({ id: schedule.id, name: requestedName,
                runAt: inheritedStart, intervalMinutes, enabled: false, isRunning: false });
              const next = Date.parse(body.nextRunAt);
              // The service computes from its request-time clock; permit a
              // bounded five-second cross-process clock difference, not an
              // arbitrary historical or successor occurrence.
              expect(next).toBeGreaterThan(after);
              expect(next).toBeGreaterThanOrEqual(before + intervalMinutes * 60_000 - 5000);
              expect(next).toBeLessThanOrEqual(after + intervalMinutes * 60_000 + 5000);
              const persisted = await durable();
              expect(persisted.enabled).toBe(false);
              expect(persisted.interval_minutes).toBe(intervalMinutes);
              expect(new Date(persisted.run_at).toISOString()).toBe(inheritedStart);
              expect(new Date(persisted.next_run_at).toISOString()).toBe(body.nextRunAt);
              expect(persisted.last_status).toEqual(saved.last_status);
              expect(persisted.last_run_at).toEqual(saved.last_run_at);
              const listed = (await (await asOwner.get(listUrl)).json())
                .find((row: { id: string }) => row.id === schedule.id);
              expect(listed).toMatchObject({ id: schedule.id, runAt: inheritedStart,
                nextRunAt: body.nextRunAt, intervalMinutes, enabled: false });
            });
          } finally {
            if (transactionOpen) await db.query("ROLLBACK");
            // No pending HTTP request or open fixture transaction survives a
            // failed synchronization/assertion; suite teardown owns these rows.
            if (patch) await patch.catch(() => undefined);
          }
        });
      }
    } finally {
      await db.end();
    }
  });

  test("a schedule runs on demand without shifting its successor cadence or clearing the successor claim", async () => {
    test.setTimeout(120_000);
    if (!env.dbUrl) throw new Error("The schedule claim test requires the stack's DATABASE_URL");
    const { admitCiPostgresFixture } = require("../utils/target-admission.cjs") as {
      admitCiPostgresFixture(url: string, ci: boolean, local: boolean): import("pg").ClientConfig;
    };
    const hosted = process.env.GITHUB_ACTIONS === "true";
    const fixture = hosted && env.targetIsLocal
      ? admitCiPostgresFixture(env.dbUrl, hosted, env.targetIsLocal)
      : undefined;
    const connection = fixture ?? { connectionString: env.dbUrl };
    const { cycleId, executionIds } = await seedRun(1);
    expect(executionIds).toHaveLength(1);
    // A non-default source verdict distinguishes a fresh execution from a copied result.
    const marked = await asOwner.patch(`/api/cycles/${cycleId}/executions/${executionIds[0]}`, {
      data: { status: "Passed" }, failOnStatusCode: false,
    });
    expect(marked.ok(), await marked.text()).toBe(true);
    expect(executionStatuses(cycleId)).toEqual(["Passed"]);
    const db = new Client({ ...connection, connectionTimeoutMillis: 10_000 });
    const successorDb = new Client({ ...connection, connectionTimeoutMillis: 10_000 });
    await db.connect();
    let successorConnected = false, successorHeld = false;
    let successorWrite: Promise<import("pg").QueryResult> | undefined;
    let pending: Promise<APIResponse> | undefined;
    let held = false;
    try {
      await successorDb.connect();
      successorConnected = true;
      await successorDb.query("SET statement_timeout = '20s'");
      await successorDb.query("SET idle_in_transaction_session_timeout = '40s'");
      const successorPid = (await successorDb.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await db.query("SET statement_timeout = '20s'");
      await db.query("SET idle_in_transaction_session_timeout = '40s'");
      const lockerPid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
        data: { name: stamp("claim-fence"), cycleId, scheduleType: "recurring", intervalMinutes: 1440 },
        failOnStatusCode: false,
      });
      expect(created.status(), await created.text()).toBe(201);
      const schedule = await created.json();
      const sourceCases = await db.query("SELECT testcase_id FROM cycle_items WHERE cycle_id=$1 AND deleted_at IS NULL", [cycleId]);
      expect(sourceCases.rows).toHaveLength(1);
      const testcaseId = sourceCases.rows[0].testcase_id;
      await db.query("BEGIN");
      held = true;
      // Hold the actual native case approval lock before triggering the clone.
      const locked = await db.query("SELECT id FROM testcases WHERE id=$1 AND project_id=$2 FOR UPDATE", [testcaseId, tenant!.mainProjectId]);
      expect(locked.rowCount).toBe(1);
      pending = asOwner.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false });
      void pending.catch(() => undefined);
      await expect.poll(() => scalar(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND ${lockerPid}=ANY(pg_blocking_pids(pid))
          AND query ILIKE '%testcases%');`),
        { timeout: 15_000, intervals: [100,250,500], message: "actual clone must be held at the native case boundary" }).toBe("t");
      const claimed = await db.query("SELECT xmin::text AS revision,is_running FROM cycle_run_schedules WHERE id=$1", [schedule.id]);
      expect(claimed.rows[0].is_running).toBe(true);
      // A durable synthetic successor tuple, not an actual successor dispatch.
      // The native clone now holds the schedule row until its effect commits.
      // Queue the successor on a different connection, observe the actual lock
      // wait, and release the held case BEFORE awaiting the successor update.
      await successorDb.query("BEGIN");
      successorHeld = true;
      if (fixture) {
        // A queued row waiter can lose to the API's fresh UPDATE after clone commit.
        // Only in disposable CI, let the clone keep its ROW SHARE lock while the
        // successor transaction excludes competing writers until its own commit.
        await successorDb.query("SET LOCAL lock_timeout = '5s'");
        await successorDb.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
        await successorDb.query("LOCK TABLE cycle_run_schedules IN SHARE ROW EXCLUSIVE MODE");
        // Prove that a separate writer cannot enter, without changing another row.
        await db.query("SAVEPOINT receipt_probe");
        await expect(db.query("LOCK TABLE cycle_run_schedules IN ROW EXCLUSIVE MODE NOWAIT"))
          .rejects.toMatchObject({ code: "55P03" });
        await db.query("ROLLBACK TO SAVEPOINT receipt_probe");
      }
      successorWrite = successorDb.query(`UPDATE cycle_run_schedules SET is_running=true,
        last_status='error', last_error='synthetic successor witness',
        next_run_at=next_run_at+interval '1 day',updated_at=clock_timestamp()
        WHERE id=$1 AND project_id=$2 AND is_running=true AND xmin::text=$3
        RETURNING to_jsonb(cycle_run_schedules) AS state`, [schedule.id,tenant!.mainProjectId,claimed.rows[0].revision]);
      void successorWrite.catch(() => undefined);
      await expect.poll(async () => (await db.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity a
          WHERE a.pid=$1 AND EXISTS (SELECT 1 FROM pg_stat_activity b
            WHERE b.pid=ANY(pg_blocking_pids(a.pid)) AND $2=ANY(pg_blocking_pids(b.pid))
              AND b.query ILIKE '%testcases%')`, [successorPid,lockerPid]
      )).rows[0].n, { timeout: 15_000, message: "successor UPDATE must wait behind the exact clone held at the case lock" }).toBe(1);
      await db.query("COMMIT");
      held = false;
      const successor = await successorWrite;
      expect(successor.rowCount).toBe(1);
      // The lock now belongs to the successor. Before committing it, require
      // evidence that the actual clone already committed, not merely started.
      const source = await db.query("SELECT name FROM cycles WHERE id=$1", [cycleId]);
      expect(source.rows).toHaveLength(1);
      const prefix = String(source.rows[0].name) + " — scheduled ";
      const effects = await db.query(
        "SELECT id FROM cycles WHERE project_id=$1 AND id<>$2 AND left(name,length($3))=$3 AND deleted_at IS NULL",
        [tenant!.mainProjectId,cycleId,prefix]);
      expect(effects.rows).toHaveLength(1);
      await successorDb.query("COMMIT");
      successorHeld = false;
      const response = await pending;
      expect(response.status(), await response.text()).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ ok: true, status: "success" });
      expect(result.cycleId).toBe(effects.rows[0].id);
      const effect = await asOwner.get(`/api/cycles/${result.cycleId}/executions`);
      expect(effect.ok(), await effect.text()).toBe(true);
      const cloned = await effect.json();
      expect(cloned).toHaveLength(1);
      const saved = await db.query(
        `SELECT e.id, e.status, ci.testcase_id FROM cycle_items ci
          LEFT JOIN executions e ON e.cycle_item_id = ci.id AND e.deleted_at IS NULL
          WHERE ci.cycle_id = $1 AND ci.deleted_at IS NULL`,
        [result.cycleId]);
      // Count all active case items, including those missing an active execution.
      // Filtering by the expected case could hide an extra case in the clone.
      expect(saved.rows).toHaveLength(1);
      expect(saved.rows[0].testcase_id).toBe(testcaseId);
      expect(saved.rows[0].status).toBe("Untested");
      expect(cloned[0]).toMatchObject({ testcaseId, status: "Untested", id: saved.rows[0].id });
      expect(cloned[0].id).not.toBe(executionIds[0]);
      expect(executionStatuses(cycleId)).toEqual(["Passed"]);
      const readback = await db.query("SELECT to_jsonb(s) AS state FROM cycle_run_schedules s WHERE id=$1 AND project_id=$2", [schedule.id,tenant!.mainProjectId]);
      expect(readback.rows[0].state).toEqual(successor.rows[0].state);
    } finally {
      if (held) await db.query("ROLLBACK").catch(() => undefined);
      if (successorWrite) await successorWrite.catch(() => undefined);
      if (successorHeld) await successorDb.query("ROLLBACK").catch(() => undefined);
      if (pending) await pending.catch(() => undefined);
      if (successorConnected) await successorDb.end();
      await db.end();
    }
  });


  test("a schedule runs on demand without shifting its cadence when recording an acknowledged clone fails", async () => {
    const { cycleId } = await seedRun(1);
    if (!env.dbUrl) throw new Error("The schedule receipt test requires the stack's DATABASE_URL");
    const caseDb = new Client({ connectionString: env.dbUrl, connectionTimeoutMillis: 10_000 });
    const receiptDb = new Client({ connectionString: env.dbUrl, connectionTimeoutMillis: 10_000 });
    let caseHeld = false;
    let receiptHeld = false;
    let caseConnected = false;
    let receiptConnected = false;
    let scheduleId: string | undefined;
    let pending: Promise<APIResponse> | undefined;
    let receiptLock: Promise<import("pg").QueryResult> | undefined;
    try {
      await caseDb.connect();
      caseConnected = true;
      await receiptDb.connect();
      receiptConnected = true;
      for (const connection of [caseDb, receiptDb]) {
        await connection.query("SET statement_timeout = '20s'");
        await connection.query("SET idle_in_transaction_session_timeout = '60s'");
      }
      const projectId = tenant!.mainProjectId;
      const source = await caseDb.query("SELECT name FROM cycles WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL", [cycleId, projectId]);
      expect(source.rows).toHaveLength(1);
      const prefix = String(source.rows[0].name) + " — scheduled ";
      const clones = () => caseDb.query(
        "SELECT id, name FROM cycles WHERE project_id=$1 AND id<>$2 AND deleted_at IS NULL AND left(name,length($3))=$3",
        [projectId, cycleId, prefix]
      );
      expect((await clones()).rows).toHaveLength(0);
      const created = await asOwner.post(`/api/projects/${projectId}/cycles/schedules`, {
        data: { name: stamp("receipt-fault"), cycleId, scheduleType: "recurring", intervalMinutes: 1440 },
        failOnStatusCode: false
      });
      expect(created.status(), await created.text()).toBe(201);
      const schedule = await created.json();
      scheduleId = schedule.id;
      const membership = await caseDb.query("SELECT testcase_id FROM cycle_items WHERE cycle_id=$1 AND deleted_at IS NULL", [cycleId]);
      expect(membership.rows).toHaveLength(1);
      const casePid = (await caseDb.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const receiptPid = (await receiptDb.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await caseDb.query("BEGIN");
      caseHeld = true;
      expect((await caseDb.query("SELECT id FROM testcases WHERE id=$1 AND project_id=$2 FOR UPDATE", [membership.rows[0].testcase_id, projectId])).rowCount).toBe(1);
      pending = asOwner.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false });
      void pending.catch(() => undefined);
      await expect.poll(async () => (await receiptDb.query(
        "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%testcases%'",
        [casePid]
      )).rowCount, { timeout: 15_000, message: "the fixture's real clone must be held at the native case lock" }).toBe(1);

      // The claim is already committed. Hold only this disposable schedule's receipt row
      // before releasing the actual clone, then cancel only its identified blocked UPDATE.
      await receiptDb.query("BEGIN");
      receiptHeld = true;
      receiptLock = receiptDb.query("SELECT is_running,last_status,last_error,next_run_at FROM cycle_run_schedules WHERE id=$1 AND project_id=$2 FOR UPDATE", [schedule.id, projectId]);
      void receiptLock.catch(() => undefined);
      // This wait must be queued behind the actual clone (which owns the
      // schedule row and is held at our case lock). Do not await it yet.
      await expect.poll(async () => (await caseDb.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity a
          WHERE a.pid=$1 AND EXISTS (SELECT 1 FROM pg_stat_activity b
            WHERE b.pid=ANY(pg_blocking_pids(a.pid)) AND $2=ANY(pg_blocking_pids(b.pid))
              AND b.query ILIKE '%testcases%')`, [receiptPid,casePid]
      )).rows[0].n, { timeout: 15_000, message: "receipt lock must queue behind the exact clone held at the case boundary" }).toBe(1);
      await caseDb.query("COMMIT");
      caseHeld = false;
      const claim = await receiptLock;
      expect(claim.rows).toHaveLength(1);
      expect(claim.rows[0]).toMatchObject({ is_running: true, last_status: null, last_error: null });
      const blockedReceipt = () => caseDb.query(
        "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%UPDATE cycle_run_schedules%' AND query LIKE '%last_status = ''success''%'",
        [receiptPid]
      );
      await expect.poll(async () => (await blockedReceipt()).rowCount,
        { timeout: 15_000, message: "the real success-receipt write must be held on the fixture schedule" }).toBe(1);
      const observed = await clones();
      expect(observed.rows).toHaveLength(1);
      const effectId = observed.rows[0].id;
      expect((await caseDb.query("SELECT testcase_id FROM cycle_items WHERE cycle_id=$1 AND deleted_at IS NULL", [effectId])).rows)
        .toEqual(membership.rows);
      const blocked = await blockedReceipt();
      expect(blocked.rows).toHaveLength(1);
      const cancelled = await caseDb.query(
        "SELECT pg_cancel_backend(pid) AS cancelled FROM pg_stat_activity WHERE pid=$1 AND datname=current_database() AND $2=ANY(pg_blocking_pids(pid)) AND query ILIKE '%UPDATE cycle_run_schedules%' AND query LIKE '%last_status = ''success''%'",
        [blocked.rows[0].pid, receiptPid]
      );
      expect(cancelled.rows).toEqual([{ cancelled: true }]);
      // Wait until that exact statement is no longer held, before releasing the row.
      // The predecessor may attempt a separate error write; this must not prevent cleanup.
      await expect.poll(async () => (await blockedReceipt()).rowCount,
        { timeout: 15_000, message: "the held success-receipt statement must actually be cancelled" }).toBe(0);
      await receiptDb.query("COMMIT");
      receiptHeld = false;
      const response = await pending;
      expect(response.status(), await response.text()).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, status: "success", cycleId: effectId, cycleName: observed.rows[0].name });
      expect((await clones()).rows).toEqual(observed.rows);
      const executions = await asOwner.get(`/api/cycles/${effectId}/executions`);
      expect(executions.ok(), await executions.text()).toBe(true);
      expect(await executions.json()).toHaveLength(1);
      const after = await caseDb.query("SELECT is_running,last_status,last_error,next_run_at FROM cycle_run_schedules WHERE id=$1 AND project_id=$2", [schedule.id, projectId]);
      expect(after.rows).toEqual(claim.rows); // no false failure receipt or cadence rewrite
    } finally {
      if (caseHeld) await caseDb.query("ROLLBACK").catch(() => undefined);
      if (receiptLock) await receiptLock.catch(() => undefined);
      if (receiptHeld) await receiptDb.query("ROLLBACK").catch(() => undefined);
      if (pending) await pending.catch(() => undefined);
      if (scheduleId) await asOwner.delete(`/api/cycles/schedules/${scheduleId}`, { failOnStatusCode: false });
      if (caseConnected) await caseDb.end();
      if (receiptConnected) await receiptDb.end();
    }
  });

  test("a one-time schedule with a future occurrence preserves its cadence through interrupted claim recovery", async () => {
    const { cycleId } = await seedRun(1);
    if (!env.dbUrl) throw new Error("The interrupted schedule test requires the stack's DATABASE_URL");
    const db = new Client({ connectionString: env.dbUrl, connectionTimeoutMillis: 10_000 });
    const projectId = tenant!.mainProjectId;
    const future = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const ids: string[] = [];
    let connected = false;
    try {
      await db.connect();
      connected = true;
      await db.query("SET statement_timeout = '20s'");
      const source = await db.query("SELECT name FROM cycles WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL", [cycleId, projectId]);
      expect(source.rows).toHaveLength(1);
      const prefix = String(source.rows[0].name) + " — scheduled ";
      const clones = () => db.query("SELECT id FROM cycles WHERE project_id=$1 AND id<>$2 AND deleted_at IS NULL AND left(name,length($3))=$3 ORDER BY id", [projectId, cycleId, prefix]);
      expect((await clones()).rows).toHaveLength(0);
      // Establish three distinguishable fixtures through the authorized schedule API.
      for (const [label, enabled] of [["unconsumed", true], ["consumed", true], ["disabled", false]] as const) {
        const created = await asOwner.post(`/api/projects/${projectId}/cycles/schedules`, {
          data: { name: stamp(label), cycleId, scheduleType: "one_time", runAt: future, timezone: "UTC", enabled },
          failOnStatusCode: false
        });
        expect(created.status(), await created.text()).toBe(201);
        const item = await created.json();
        ids.push(item.id);
        expect(item).toMatchObject({ enabled, nextRunAt: future, isRunning: false });
      }
      // Model interrupted claims, not an actual clone or a lost COMMIT. Only the due
      // occurrence consumed its next_run_at; the manual fixtures retain their cadence.
      const aged = await db.query(
        `UPDATE cycle_run_schedules SET is_running=true, updated_at=now()-interval '16 minutes',
          next_run_at=CASE WHEN id=$1 THEN NULL ELSE next_run_at END
          WHERE project_id=$2 AND id=ANY($3::uuid[])
          RETURNING id,enabled,next_run_at,is_running`, [ids[1], projectId, ids]
      );
      expect(aged.rows).toHaveLength(3);
      for (const [index,id] of ids.entries()) {
        const row = aged.rows.find(item => item.id === id);
        expect(row).toMatchObject({ enabled: index !== 2, is_running: true });
        expect(row.next_run_at ? new Date(row.next_run_at).toISOString() : null).toBe(index === 1 ? null : future);
      }
      // Observe the real worker's recovery of all three exact rows.
      await expect.poll(async () => {
        const response = await asOwner.get(`/api/projects/${projectId}/cycles/schedules`);
        expect(response.ok(), await response.text()).toBe(true);
        const listed = await response.json();
        return listed.filter((row: { id: string; isRunning: boolean }) => ids.includes(row.id) && !row.isRunning).length;
      }, { timeout: 120_000, intervals: [2_000], message: "the worker must recover the three aged disposable claims" }).toBe(3);
      const response = await asOwner.get(`/api/projects/${projectId}/cycles/schedules`);
      expect(response.ok(), await response.text()).toBe(true);
      const listed = await response.json();
      const persisted = await db.query("SELECT id,enabled,next_run_at,is_running FROM cycle_run_schedules WHERE project_id=$1 AND id=ANY($2::uuid[])", [projectId, ids]);
      expect(persisted.rows).toHaveLength(3);
      for (const [index,id] of ids.entries()) {
        const expected = { enabled: index === 0, nextRunAt: index === 1 ? null : future, isRunning: false };
        expect(listed.find((row: { id: string }) => row.id === id)).toMatchObject(expected);
        const row = persisted.rows.find(item => item.id === id);
        expect(row).toMatchObject({ enabled: expected.enabled, is_running: false });
        expect(row.next_run_at ? new Date(row.next_run_at).toISOString() : null).toBe(expected.nextRunAt);
      }
      expect((await clones()).rows).toHaveLength(0);
      // No claim about whether the original interrupted effect succeeded is made here.
    } finally {
      for (const id of ids) await asOwner.delete(`/api/cycles/schedules/${id}`, { failOnStatusCode: false });
      if (connected) await db.end();
    }
  });

  test("EXO-A-08b a due schedule creates a new Test Run and records the outcome", { tag: '@tesbo.testId("TES-TC-922")' }, async () => {
    const { cycleId } = await seedRun(1);
    const source = await (await asOwner.get(`/api/cycles/${cycleId}`)).json();
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("due"), cycleId, scheduleType: "one_time", runAt: future, timezone: "UTC" },
      failOnStatusCode: false,
    });
    expect(created.status(), await created.text()).toBe(201);
    const schedule = await created.json();

    // Make it due now instead of waiting for the chosen hour; only this disposable tenant's row changes.
    exec(`UPDATE cycle_run_schedules SET next_run_at = now() WHERE id = ${literal(schedule.id)};`);

    await expect
      .poll(
        () => scalar(`SELECT COALESCE(last_status, '') FROM cycle_run_schedules WHERE id = ${literal(schedule.id)};`),
        { message: "the worker must fire the due schedule", timeout: 120_000, intervals: [2_000] },
      )
      .toBe("success");

    const spawned = JSON.parse(
      scalar(
        `SELECT COALESCE(json_build_object('id', id, 'name', name)::text, 'null') FROM cycles
         WHERE project_id = ${literal(tenant!.mainProjectId)}
           AND name LIKE ${literal(`${String(source.name).slice(0, 40)}% — scheduled %`)}
           AND id <> ${literal(cycleId)}
         ORDER BY created_at DESC LIMIT 1;`,
      ),
    );
    expect(spawned?.id, "a due schedule must create a new Test Run").toBeTruthy();
    // Only Approved cases are carried over, through the same writer every run-creation path uses.
    expect(Number(scalar(`SELECT COUNT(*)::int FROM cycle_items WHERE cycle_id = ${literal(spawned.id)};`))).toBe(1);

    const listed = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    const row = listed.find((item: { id: string }) => item.id === schedule.id);
    expect(row).toMatchObject({ enabled: false, lastStatus: "success" });
    expect(row.lastRunAt).toBeTruthy();
    expect(row.nextRunAt, "a one-time schedule has no next occurrence").toBeNull();
  });

  test("EXO-A-09 the schedule routes refuse a caller with no session, and a non-member", { tag: '@tesbo.testId("TES-TC-183")' }, async () => {
    // PATCH and DELETE resolve the schedule's project from the row, so a non-member or anonymous caller
    // holding a real id is refused by the same membership check as the list and create routes.
    const { cycleId } = await seedRun(1);
    const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("guarded"), cycleId, scheduleType: "recurring", intervalMinutes: 60 },
      failOnStatusCode: false,
    });
    expect(created.status(), await created.text()).toBe(201);
    const schedule = await created.json();
    const createBody = { name: "intruder", cycleId, scheduleType: "recurring", intervalMinutes: 60 };

    for (const [what, attempt] of [
      [
        "list (anonymous)",
        () => anon.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, { failOnStatusCode: false }),
      ],
      [
        "create (anonymous)",
        () =>
          anon.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
            data: createBody,
            failOnStatusCode: false,
          }),
      ],
      [
        "update (anonymous, real id)",
        () =>
          anon.patch(`/api/cycles/schedules/${schedule.id}`, {
            data: { enabled: false },
            failOnStatusCode: false,
          }),
      ],
      [
        "delete (anonymous, real id)",
        () => anon.delete(`/api/cycles/schedules/${schedule.id}`, { failOnStatusCode: false }),
      ],
      [
        "list (non-member)",
        () => asGuest.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, { failOnStatusCode: false }),
      ],
      [
        "create (non-member)",
        () =>
          asGuest.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
            data: createBody,
            failOnStatusCode: false,
          }),
      ],
      [
        "update (non-member, real id)",
        () =>
          asGuest.patch(`/api/cycles/schedules/${schedule.id}`, {
            data: { enabled: false },
            failOnStatusCode: false,
          }),
      ],
      [
        "delete (non-member, real id)",
        () => asGuest.delete(`/api/cycles/schedules/${schedule.id}`, { failOnStatusCode: false }),
      ],
    ] as Array<[string, () => Promise<APIResponse>]>) {
      await expectRefused(await attempt(), `schedule ${what}`);
    }

    // None of the refusals changed the row.
    expect(
      scalar(`SELECT enabled FROM cycle_run_schedules WHERE id = ${literal(schedule.id)};`),
      "a refused update or delete must not touch the schedule",
    ).toBe("t");
  });

  test("EXO-A-10 a schedule needs a name, a run, a type and a valid fire time", { tag: '@tesbo.testId("TES-TC-184")' }, async () => {
    const { cycleId } = await seedRun(1);
    const foreign = await (
      await asOwner.post(`/api/projects/${tenant!.secondProjectId}/cycles`, {
        data: { name: stamp("foreign run") },
        failOnStatusCode: false,
      })
    ).json();
    const foreignCycleId = foreign.id;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const base = { name: stamp("valid"), cycleId, scheduleType: "recurring", intervalMinutes: 60 };

    for (const [label, data] of [
      ["no name", { ...base, name: "" }],
      ["no run", { ...base, cycleId: "" }],
      ["unknown run", { ...base, cycleId: "11111111-1111-4111-8111-111111111111" }],
      ["another project's run", { ...base, cycleId: foreignCycleId }],
      ["unknown type", { ...base, scheduleType: "cron" }],
      ["no interval", { ...base, intervalMinutes: undefined }],
      ["zero interval", { ...base, intervalMinutes: 0 }],
      ["fractional interval", { ...base, intervalMinutes: 1.5 }],
      ["invalid timezone", { ...base, timezone: "Mars/Olympus" }],
    ] as const) {
      const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
        data,
        failOnStatusCode: false,
      });
      // Refused at the edge, and never a 5xx: a schedule that cannot be represented must not be stored.
      expect(res.status(), `${label} was accepted: ${await res.text()}`).toBeGreaterThanOrEqual(400);
      expect(res.status(), `${label} answered ${res.status()}`).toBeLessThan(500);
    }

    // The valid control: the same body without the broken field is accepted.
    const ok = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { ...base, scheduleType: "one_time", intervalMinutes: undefined, runAt: future },
      failOnStatusCode: false,
    });
    expect(ok.status(), `a valid one-time schedule was refused: ${await ok.text()}`).toBe(201);
  });

  /*
   * EXO-A-11: "Run At" (a one-time schedule's fire time) must not accept a past instant. A caller
   * bypassing the UI's own datetime-local `min` and submit-time check must still be refused at the
   * API, and nothing may be stored on the way to that refusal.
   */
  test("EXO-A-11 a one-time schedule refuses a past or malformed Run At", { tag: '@tesbo.testId("TES-TC-2200")' }, async () => {
    const { cycleId } = await seedRun(1);
    const pastDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    // "Today with an earlier time" — a past instant that is not a different calendar day at all.
    const earlierToday = new Date(Date.now() - 60 * 1000).toISOString();

    for (const [label, runAt] of [
      ["a full day in the past", pastDate],
      ["earlier today", earlierToday],
      ["not a date at all", "not-a-date"],
      ["an empty string", ""],
    ] as const) {
      const name = stamp("bad-run-at");
      const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
        data: { name, scheduleType: "one_time", runAt, cycleId, timezone: "UTC" },
        failOnStatusCode: false,
      });
      expect(res.status(), `${label} (${JSON.stringify(runAt)}) must be refused: ${await res.text()}`).toBe(400);
      expect(
        scalar(`SELECT COUNT(*)::int FROM cycle_run_schedules WHERE project_id = ${literal(tenant!.mainProjectId)} AND name = ${literal(name)};`),
        "a refused schedule must not be stored",
      ).toBe("0");
    }
  });

  test("EXO-A-12 a one-time schedule with a future Run At is accepted and fires at that instant", { tag: '@tesbo.testId("TES-TC-2201")' }, async () => {
    const { cycleId } = await seedRun(1);
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("future-run-at"), scheduleType: "one_time", runAt: future, cycleId, timezone: "UTC" },
      failOnStatusCode: false,
    });
    expect(res.status(), `a future Run At must be accepted: ${await res.text()}`).toBe(201);
    expect((await res.json()).nextRunAt).toBe(future);
  });

  test("EXO-A-13 a recurring schedule needs no Run At and starts one interval out", { tag: '@tesbo.testId("TES-TC-2202")' }, async () => {
    const { cycleId } = await seedRun(1);
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("recurring"), scheduleType: "recurring", intervalMinutes: 60, cycleId, timezone: "UTC" },
      failOnStatusCode: false,
    });
    expect(res.status(), `a recurring schedule must not be judged by Run At: ${await res.text()}`).toBe(201);
    const schedule = await res.json();
    expect(schedule.nextRunAt).toBeTruthy();
    expect(new Date(schedule.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  });

  const localTimeOf = (iso: string, timezone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(iso));
  const localWeekdayOf = (iso: string, timezone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(new Date(iso));

  test("EXO-A-14 a daily schedule is stored as a local wall-clock rule", { tag: '@tesbo.testId("TES-TC-3036")' }, async () => {
    const { cycleId } = await seedRun(1);
    const timezone = "America/New_York";
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("daily"), cycleId, scheduleType: "daily", localTime: "09:00", timezone },
      failOnStatusCode: false,
    });
    expect(res.status(), await res.text()).toBe(201);
    const schedule = await res.json();
    expect(schedule).toMatchObject({ scheduleType: "daily", localTime: "09:00", daysOfWeek: null, timezone });
    expect(new Date(schedule.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(localTimeOf(schedule.nextRunAt, timezone), "the rule is local to its zone, not UTC").toBe("09:00");
  });

  test("EXO-A-15 a weekly schedule fires only on the chosen local days", { tag: '@tesbo.testId("TES-TC-3037")' }, async () => {
    const { cycleId } = await seedRun(1);
    const timezone = "America/New_York";
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("weekly"), cycleId, scheduleType: "weekly", localTime: "08:30", daysOfWeek: [3, 1, 3], timezone },
      failOnStatusCode: false,
    });
    expect(res.status(), await res.text()).toBe(201);
    const schedule = await res.json();
    // Duplicates are normalized away.
    expect(schedule).toMatchObject({ scheduleType: "weekly", localTime: "08:30", daysOfWeek: [1, 3] });
    expect(localTimeOf(schedule.nextRunAt, timezone)).toBe("08:30");
    expect(["Mon", "Wed"]).toContain(localWeekdayOf(schedule.nextRunAt, timezone));
  });

  test("EXO-A-16 local rules refuse a missing or malformed time and empty or invalid days", { tag: '@tesbo.testId("TES-TC-3038")' }, async () => {
    const { cycleId } = await seedRun(1);
    for (const [label, data] of [
      ["daily without a time", { scheduleType: "daily" }],
      ["daily with a malformed time", { scheduleType: "daily", localTime: "9:00" }],
      ["weekly without days", { scheduleType: "weekly", localTime: "09:00" }],
      ["weekly with empty days", { scheduleType: "weekly", localTime: "09:00", daysOfWeek: [] }],
      ["weekly with an out-of-range day", { scheduleType: "weekly", localTime: "09:00", daysOfWeek: [7] }],
      ["daily with an invalid zone", { scheduleType: "daily", localTime: "09:00", timezone: "Mars/Olympus" }],
    ] as const) {
      const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
        data: { name: stamp("bad local"), cycleId, ...data },
        failOnStatusCode: false,
      });
      expect(res.status(), `${label} was accepted: ${await res.text()}`).toBe(400);
    }
  });

  test("EXO-A-18 a schedule runs on demand without shifting its cadence", { tag: '@tesbo.testId("TES-TC-3041")' }, async () => {
    const { cycleId } = await seedRun(1);
    const created = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("run-now"), cycleId, scheduleType: "recurring", intervalMinutes: 60 },
      failOnStatusCode: false,
    });
    expect(created.status(), await created.text()).toBe(201);
    const schedule = await created.json();
    const cadence = schedule.nextRunAt;

    const run = await asOwner.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false });
    expect(run.status(), await run.text()).toBe(200);
    const result = await run.json();
    expect(result).toMatchObject({ ok: true, status: "success" });
    expect(result.cycleName).toContain("— scheduled");

    const listed = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    const row = listed.find((item: { id: string }) => item.id === schedule.id);
    expect(row).toMatchObject({ enabled: true, lastStatus: "success" });
    expect(row.nextRunAt, "a manual run must not shift the schedule's cadence").toBe(cadence);

    const cycles = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles`)).json();
    expect(cycles.map((cycle: { id: string }) => cycle.id)).toContain(result.cycleId);

    // Running again creates a second run rather than reusing the first.
    const second = await (await asOwner.post(`/api/cycles/schedules/${schedule.id}/run`)).json();
    expect(second.status).toBe("success");
    expect(second.cycleId).not.toBe(result.cycleId);

    // The manual action is still a project-authorized write.
    await expectRefused(await anon.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false }), "schedule run (anonymous)");
    await expectRefused(await asGuest.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false }), "schedule run (non-member)");
  });

  test("a due schedule and manual run copy only current run memberships", async () => {
    const { cycleId } = await seedRun(3);
    const projectId = tenant!.mainProjectId;
    const activeCaseIds = (runId: string) => column(
      `SELECT testcase_id::text FROM cycle_items WHERE cycle_id = ${literal(runId)} AND deleted_at IS NULL ORDER BY testcase_id;`,
    );
    const sourceIds = activeCaseIds(cycleId);
    expect(sourceIds).toHaveLength(3);
    expect(new Set(sourceIds).size).toBe(3);
    const [kept, removed, readded] = sourceIds;
    const expectedIds = [kept, readded].sort();
    const sourceName = scalar(`SELECT name FROM cycles WHERE id = ${literal(cycleId)};`);
    const created = await asOwner.post(`/api/projects/${projectId}/cycles/schedules`, {
      data: { name: stamp("membership"), cycleId, scheduleType: "one_time",
        runAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), timezone: "UTC" },
      failOnStatusCode: false,
    });
    expect(created.status(), await created.text()).toBe(201);
    const schedule = await created.json();
    try {
      for (const id of [removed, readded]) {
        const deletion = await asOwner.delete(`/api/cycles/${cycleId}/testcases/${id}`, { failOnStatusCode: false });
        expect(deletion.ok(), await deletion.text()).toBeTruthy();
      }
      const addition = await asOwner.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseIds: [readded] }, failOnStatusCode: false,
      });
      expect(addition.ok(), await addition.text()).toBeTruthy();
      expect(activeCaseIds(cycleId)).toEqual(expectedIds);
      const historySql = `SELECT COALESCE(json_agg(json_build_object('id', id, 'case', testcase_id, 'deleted', deleted_at) ORDER BY id)::text, '[]') FROM cycle_items WHERE cycle_id = ${literal(cycleId)};`;
      const sourceHistory = scalar(historySql);
      const rows = JSON.parse(sourceHistory) as Array<{ id: string; case: string; deleted: string | null }>;
      expect(rows).toHaveLength(4);
      expect(rows.filter((item) => item.deleted !== null).map((item) => item.case).sort()).toEqual([removed, readded].sort());
      // The excluded case still exists and is approved: its historical membership alone must not select it.
      expect(scalar(`SELECT status FROM testcases WHERE id = ${literal(removed)} AND deleted_at IS NULL;`)).toBe("Approved");
      exec(`UPDATE cycles SET build_version='clone-basis-manual' WHERE id = ${literal(cycleId)};`);
      expect(scalar(`SELECT build_version FROM cycles WHERE id = ${literal(cycleId)};`)).toBe("clone-basis-manual");
      const manual = await asOwner.post(`/api/cycles/schedules/${schedule.id}/run`, { failOnStatusCode: false });
      expect(manual.status(), await manual.text()).toBe(200);
      const result = await manual.json();
      expect(result.status).toBe("success");
      expect(activeCaseIds(result.cycleId)).toEqual(expectedIds);
      const listed = await (await asOwner.get(`/api/projects/${projectId}/cycles/schedules`)).json();
      expect(listed.find((item: { id: string }) => item.id === schedule.id)).toMatchObject({
        enabled: true, nextRunAt: schedule.nextRunAt,
      });
      expect(scalar(`SELECT build_version FROM cycles WHERE id = ${literal(result.cycleId)};`)).toBe("clone-basis-manual");
      exec(`UPDATE cycles SET build_version='clone-basis-due' WHERE id = ${literal(cycleId)};`);
      expect(scalar(`SELECT build_version FROM cycles WHERE id = ${literal(cycleId)};`)).toBe("clone-basis-due");
      // Due completion must not be confused with the previous manual success.
      exec(`UPDATE cycle_run_schedules SET next_run_at = now() WHERE id = ${literal(schedule.id)};`);
      await expect.poll(() => scalar(
        `SELECT CASE WHEN enabled = false AND is_running = false AND next_run_at IS NULL AND last_status = 'success' THEN 'complete' ELSE 'pending' END FROM cycle_run_schedules WHERE id = ${literal(schedule.id)};`,
      ), { timeout: 120_000, intervals: [2_000] }).toBe("complete");
      const copies = column(`SELECT id::text FROM cycles WHERE project_id = ${literal(projectId)}
        AND name LIKE ${literal(`${sourceName} — scheduled %`)} AND id <> ${literal(cycleId)}
        AND deleted_at IS NULL ORDER BY id;`);
      expect(copies).toHaveLength(2);
      expect(copies).toContain(result.cycleId);
      const dueId = copies.find((id) => id !== result.cycleId);
      expect(dueId).toBeTruthy();
      expect(activeCaseIds(dueId!)).toEqual(expectedIds);
      expect(scalar(`SELECT build_version FROM cycles WHERE id = ${literal(dueId!)};`)).toBe("clone-basis-due");
      expect(scalar(`SELECT build_version FROM cycles WHERE id = ${literal(result.cycleId)};`)).toBe("clone-basis-manual");
      expect(scalar(historySql), "source historical memberships must not be rewritten").toBe(sourceHistory);
    } finally {
      await asOwner.delete(`/api/cycles/schedules/${schedule.id}`, { failOnStatusCode: false });
    }
  });

  test("EXO-A-17 a fired daily schedule re-arms for the next local day and stays enabled", { tag: '@tesbo.testId("TES-TC-3039")' }, async () => {
    const { cycleId } = await seedRun(1);
    const timezone = "America/New_York";
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`, {
      data: { name: stamp("daily due"), cycleId, scheduleType: "daily", localTime: "09:00", timezone },
      failOnStatusCode: false,
    });
    expect(res.status(), await res.text()).toBe(201);
    const schedule = await res.json();
    exec(`UPDATE cycle_run_schedules SET next_run_at = now() WHERE id = ${literal(schedule.id)};`);

    await expect
      .poll(
        () => scalar(`SELECT COALESCE(last_status, '') FROM cycle_run_schedules WHERE id = ${literal(schedule.id)};`),
        { message: "the worker must fire the due daily schedule", timeout: 120_000, intervals: [2_000] },
      )
      .toBe("success");

    const listed = await (await asOwner.get(`/api/projects/${tenant!.mainProjectId}/cycles/schedules`)).json();
    const row = listed.find((item: { id: string }) => item.id === schedule.id);
    expect(row).toMatchObject({ enabled: true, lastStatus: "success" });
    expect(new Date(row.nextRunAt).getTime(), "the next occurrence must be in the future").toBeGreaterThan(Date.now());
    expect(localTimeOf(row.nextRunAt, timezone), "the re-armed instant keeps the local time").toBe("09:00");
  });

  test("EXO-A-15b a weekly schedule dispatches one due run and re-arms the next selected day", {
    tag: ["@api", "@integration", "@data-integrity", "@regression"],
  }, async () => {
    test.setTimeout(180_000);
    const { cycleId } = await seedRun(1);
    const projectId = tenant!.mainProjectId;
    const listUrl = `/api/projects/${projectId}/cycles/schedules`;
    const sourceName = scalar(`SELECT name FROM cycles WHERE id = ${literal(cycleId)} AND project_id = ${literal(projectId)};`);
    expect(sourceName).toBeTruthy();
    const prefix = `${sourceName} — scheduled `;
    const copies = () => column(`SELECT id::text FROM cycles WHERE project_id = ${literal(projectId)}
      AND deleted_at IS NULL AND id <> ${literal(cycleId)}
      AND left(name, length(${literal(prefix)})) = ${literal(prefix)} ORDER BY id;`);
    const members = (id: string) => column(`SELECT testcase_id::text FROM cycle_items WHERE cycle_id = ${literal(id)}
      AND deleted_at IS NULL ORDER BY testcase_id;`);
    const sourceMembers = members(cycleId);
    expect(sourceMembers).toHaveLength(1);

    // Use the isolated DB clock; the occurrence is already due, and the next chosen
    // day is two days away, including across Sunday. UTC keeps the oracle independent
    // of the service's timezone/cadence implementation.
    const dueMs = Number(scalar("SELECT (extract(epoch FROM date_trunc('minute', now() - interval '3 minutes')) * 1000)::bigint;"));
    const due = new Date(dueMs);
    const next = new Date(dueMs + 2 * 24 * 60 * 60 * 1000).toISOString();
    const days = [due.getUTCDay(), (due.getUTCDay() + 2) % 7].sort((a, b) => a - b);
    const localTime = due.toISOString().slice(11, 16);
    let id = "";
    try {
      await test.step("Create a future weekly rule and confirm there are no dispatched copies", async () => {
        const response = await asOwner.post(listUrl, {
          data: { name: stamp("weekly dispatch"), cycleId, scheduleType: "weekly",
            timezone: "UTC", localTime, daysOfWeek: days },
          failOnStatusCode: false,
        });
        expect(response.status(), await response.text()).toBe(201);
        const schedule = await response.json();
        id = schedule.id;
        expect(id).toBeTruthy();
        expect(schedule).toMatchObject({ cycleId, scheduleType: "weekly", timezone: "UTC",
          localTime, daysOfWeek: days, enabled: true, isRunning: false, nextRunAt: next });
        expect(copies()).toEqual([]);
      });

      await test.step("Move only the isolated fixture's next occurrence to its due instant", async () => {
        const result = scalar(`WITH changed AS (
          UPDATE cycle_run_schedules SET next_run_at = ${literal(due.toISOString())}::timestamptz
          WHERE id = ${literal(id)} AND project_id = ${literal(projectId)}
            AND enabled = true AND is_running = false
            AND next_run_at = ${literal(next)}::timestamptz
            AND last_run_at IS NULL
          RETURNING id
        ) SELECT count(*) FROM changed;`);
        expect(result).toBe("1");
      });

      await test.step("Observe actual worker completion, then read its durable cadence and run", async () => {
        await expect.poll(() => scalar(`SELECT CASE WHEN is_running = false AND last_status = 'success'
          AND last_run_at IS NOT NULL THEN 'complete' ELSE 'pending' END FROM cycle_run_schedules
          WHERE id = ${literal(id)} AND project_id = ${literal(projectId)};`),
        { timeout: 120_000, intervals: [2_000], message: "weekly worker must complete the due occurrence" }).toBe("complete");

        const response = await asOwner.get(listUrl);
        expect(response.status()).toBe(200);
        const rows = (await response.json()).filter((item: { id: string }) => item.id === id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id, cycleId, enabled: true, isRunning: false,
          lastStatus: "success", nextRunAt: next, timezone: "UTC", localTime, daysOfWeek: days });
        expect(rows[0].lastRunAt).toBeTruthy();
        const persisted = scalar(`SELECT (extract(epoch FROM next_run_at) * 1000)::bigint
          FROM cycle_run_schedules WHERE id = ${literal(id)} AND project_id = ${literal(projectId)};`);
        expect(Number(persisted)).toBe(Date.parse(next));
        const runs = copies();
        expect(runs).toHaveLength(1);
        expect(members(runs[0])).toEqual(sourceMembers);
        expect(members(cycleId)).toEqual(sourceMembers);
      });
    } finally {
      if (id) expect((await asOwner.delete(`/api/cycles/schedules/${id}`, { failOnStatusCode: false })).status()).toBe(200);
    }
  });

  // ─── Share links ──────────────────────────────────────────────────────────

  test("EXO-A-11 sharing a run mints a token that serves the run publicly", { tag: '@tesbo.testId("TES-TC-185")' }, async () => {
    const { cycleId } = await seedRun(2);

    const shared = await asOwner.post(`/api/cycles/${cycleId}/share`, {
      data: { enabled: true },
      failOnStatusCode: false,
    });
    expect(shared.status(), `sharing a run — ${await shared.text()}`).toBeLessThan(400);
    const body = await shared.json();
    expect(body.shareEnabled).toBe(true);
    expect(body.shareToken, "sharing produced no token").toBeTruthy();
    // 24 random bytes as hex. Short enough to be guessable is the whole risk with an unauthenticated
    // URL, so the length is part of the contract.
    expect(String(body.shareToken).length).toBeGreaterThanOrEqual(32);

    // The public routes are deliberately unauthenticated — that is what a share link is for.
    const publicRun = await anon.get(`/api/public/shared-runs/${body.shareToken}`, { failOnStatusCode: false });
    expect(publicRun.status(), `the public run answered ${publicRun.status()}`).toBe(200);
    // D2/F8a owner-approved narrowing deliberately removes public Run id. Compare all eight
    // published fields with the authoritative authenticated Run, not a weaker name-only check.
    const ownerRun = await asOwner.get(`/api/cycles/${cycleId}`);
    expect(ownerRun.status()).toBe(200);
    const internal = await ownerRun.json();
    expect(internal.id).toBe(cycleId);
    expect(internal.shareToken).toBe(body.shareToken);
    expect(await publicRun.json()).toEqual({
      name: internal.name, status: internal.status, description: internal.description, environment: internal.environment,
      buildVersion: internal.buildVersion, createdAt: internal.createdAt, startedAt: internal.startedAt, endedAt: internal.endedAt,
    });

    const publicExecutions = await anon.get(`/api/public/shared-runs/${body.shareToken}/executions`, {
      failOnStatusCode: false,
    });
    expect(publicExecutions.status()).toBe(200);
    expect((await publicExecutions.json()).length).toBe(2);
  });

  test("a shared run keeps showing a deleted test case's title, external id, priority and type", async () => {
    // publicCycleExecutions carries the same live-join-vs-snapshot gap executions() had (V119) --
    // a soft-deleted test case must not blank out what a share link publishes any more than it
    // blanks out the authenticated Runs page.
    const { cycleId } = await seedRun(1);
    const [execution] = await (await asOwner.get(`/api/cycles/${cycleId}/executions`)).json();

    const delRes = await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/testcases/${execution.testcaseId}`, {
      failOnStatusCode: false,
    });
    expect(delRes.status(), await delRes.text()).toBeLessThan(300);

    const shared = await asOwner.post(`/api/cycles/${cycleId}/share`, { data: { enabled: true } });
    const { shareToken } = await shared.json();

    const publicExecutions = await (
      await anon.get(`/api/public/shared-runs/${shareToken}/executions`, { failOnStatusCode: false })
    ).json();
    expect(publicExecutions).toHaveLength(1);
    expect(publicExecutions[0].title).toBe(execution.title);
    expect(publicExecutions[0].externalId).toBe(execution.externalId);
    expect(publicExecutions[0].priority).toBe(execution.priority);
    expect(publicExecutions[0].type).toBe(execution.type);
  });

  test("EXO-A-12 revoking a share link stops it serving the run", { tag: '@tesbo.testId("TES-TC-186")' }, async () => {
    const { cycleId } = await seedRun(1);
    const token = (await (await asOwner.post(`/api/cycles/${cycleId}/share`, { data: { enabled: true } })).json())
      .shareToken;
    expect((await anon.get(`/api/public/shared-runs/${token}`, { failOnStatusCode: false })).status()).toBe(200);

    const revoked = await asOwner.post(`/api/cycles/${cycleId}/share`, {
      data: { enabled: false },
      failOnStatusCode: false,
    });
    expect(revoked.status()).toBeLessThan(400);
    expect((await revoked.json()).shareEnabled).toBe(false);

    // The token still exists on the row, so re-enabling gives back the same link — but while it is
    // off, the public route must not serve anything.
    for (const suffix of ["", "/executions"]) {
      const res = await anon.get(`/api/public/shared-runs/${token}${suffix}`, { failOnStatusCode: false });
      expect(res.status(), `a revoked share link still served ${suffix || "the run"}`).toBe(404);
    }

    const reEnabled = await (
      await asOwner.post(`/api/cycles/${cycleId}/share`, { data: { enabled: true }, failOnStatusCode: false })
    ).json();
    expect(reEnabled.shareToken).toBe(token);
    expect((await anon.get(`/api/public/shared-runs/${token}`, { failOnStatusCode: false })).status()).toBe(200);
  });

  test("EXO-A-13 an unknown or absent share token serves nothing", { tag: '@tesbo.testId("TES-TC-187")' }, async () => {
    for (const token of ["not-a-real-token", "00000000000000000000000000000000", "%20"]) {
      for (const suffix of ["", "/executions"]) {
        const res = await anon.get(`/api/public/shared-runs/${token}${suffix}`, { failOnStatusCode: false });
        expect(res.status(), `token "${token}"${suffix} answered ${res.status()}: ${await res.text()}`).toBe(404);
      }
    }
  });

  test("EXO-A-13b a soft-deleted run's public share link goes dead (hard-delete remediation Phase 1)", async () => {
    /*
     * Before migrations/V111_cycles_soft_delete.sql, deleteCycle issued `DELETE FROM cycles WHERE
     * id = $1`, which — same row, same share_token — would ALSO have made the link stop resolving,
     * so this is not a new behavior from the caller's point of view. What changed is what happens
     * underneath: the run and its share_token now survive (soft-deleted), and publicCycle /
     * publicCycleExecutions (legacy.service.ts) were extended with an explicit
     * `AND deleted_at IS NULL` so a soft-deleted run's link does not keep quietly resolving forever.
     * This pins that the two routes actually got that filter, not merely the row-existence check
     * every other query happens to share.
     */
    const { cycleId } = await seedRun(1);
    const token = (await (await asOwner.post(`/api/cycles/${cycleId}/share`, { data: { enabled: true } })).json())
      .shareToken;
    expect((await anon.get(`/api/public/shared-runs/${token}`, { failOnStatusCode: false })).status()).toBe(200);
    expect(
      (await anon.get(`/api/public/shared-runs/${token}/executions`, { failOnStatusCode: false })).status(),
    ).toBe(200);

    const deleteRes = await asOwner.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
    expect(deleteRes.ok(), `deleting the run — ${await deleteRes.text()}`).toBeTruthy();

    // Database-visible: the token is still on the (now soft-deleted) row — this is not "the link
    // died because the token vanished", it is the deleted_at filter doing the work.
    expect(scalar(`SELECT share_token FROM cycles WHERE id = ${literal(cycleId)};`)).toBe(token);
    expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycleId)};`)).toBe("t");

    for (const suffix of ["", "/executions"]) {
      const res = await anon.get(`/api/public/shared-runs/${token}${suffix}`, { failOnStatusCode: false });
      expect(res.status(), `a soft-deleted run's share link still served ${suffix || "the run"}`).toBe(404);
    }
  });

  test("EXO-A-14 only someone inside the project can mint a share link for its run", { tag: '@tesbo.testId("TES-TC-188")' }, async () => {
    const { cycleId } = await seedRun(1);

    // A public URL to a whole run — case titles, results, linked defect keys — must not be
    // creatable by someone who cannot even open the run.
    for (const [what, api] of [
      ["anonymous", anon],
      ["non-member", asGuest],
    ] as const) {
      const res = await api.post(`/api/cycles/${cycleId}/share`, { data: { enabled: true }, failOnStatusCode: false });
      await expectRefused(res, `share (${what})`);
    }
    expect(
      scalar(`SELECT COALESCE(share_token, '') FROM cycles WHERE id = ${literal(cycleId)};`),
      "an outsider minted a share token",
    ).toBe("");
  });

  test("EXO-A-15 a malformed or unknown cycle id is refused without a 500", { tag: '@tesbo.testId("TES-TC-189")' }, async () => {
    for (const bad of ["not-a-uuid", "11111111-1111-4111-8111-111111111111"]) {
      for (const [what, attempt] of [
        ["share", () => asOwner.post(`/api/cycles/${bad}/share`, { data: { enabled: true }, failOnStatusCode: false })],
        [
          "bulk-status",
          () =>
            asOwner.post(`/api/cycles/${bad}/executions/bulk-status`, {
              data: { executionIds: [], status: "Passed" },
              failOnStatusCode: false,
            }),
        ],
        ["executions", () => asOwner.get(`/api/cycles/${bad}/executions`, { failOnStatusCode: false })],
      ] as Array<[string, () => Promise<APIResponse>]>) {
        const res = await attempt();
        expect(res.status(), `${what} on cycle "${bad}" answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);
      }
    }
  });

  // ─── The rest of /api/cycles/*, which the export fix left behind ───────────

  test("EXO-A-16 a run's executions, edits and deletion are not reachable without project access", { tag: '@tesbo.testId("TES-TC-190")' }, async () => {
    /*
     * The comment above exportCycleExecutions in legacy.service.ts records this gap in the product's
     * own words: "the rest of /api/cycles/* still has the original gap — executions(), getCycle(),
     * updateCycle(), deleteCycle() and the cycle_items routes take no @Req() either, so these same
     * rows remain readable through GET /api/cycles/:cycleId/executions."
     *
     * That is the same shape as §3 bugs 1–2 and 11, and it is what this test pins: a run holds case
     * titles, actual results and linked defect keys, and DELETE /api/cycles/:cycleId removes it
     * outright.
     */
    const { cycleId } = await seedRun(1);

    for (const [what, api] of [
      ["anonymous", anon],
      ["non-member", asGuest],
    ] as const) {
      for (const [route, attempt] of [
        ["GET cycle", () => api.get(`/api/cycles/${cycleId}`, { failOnStatusCode: false })],
        ["GET executions", () => api.get(`/api/cycles/${cycleId}/executions`, { failOnStatusCode: false })],
        [
          "PATCH cycle",
          () => api.patch(`/api/cycles/${cycleId}`, { data: { name: "renamed by an outsider" }, failOnStatusCode: false }),
        ],
        ["DELETE cycle", () => api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false })],
      ] as Array<[string, () => Promise<APIResponse>]>) {
        const res = await attempt();
        await expectRefused(res, `${route} (${what})`);
      }
    }

    // And the run is still there, under its own name.
    expect(scalar(`SELECT COUNT(*) FROM cycles WHERE id = ${literal(cycleId)};`)).toBe("1");
    expect(scalar(`SELECT name FROM cycles WHERE id = ${literal(cycleId)};`)).not.toBe("renamed by an outsider");
  });

  // ─── Adding a large selection to a run ────────────────────────────────────

  /*
   * The production incident this covers: a "select all" on a project with a couple of thousand cases
   * POSTed one request that the backend served with three sequential round trips per case. It ran
   * for minutes, Cloudflare cut it off at 100s with a 524, and the rows already committed stayed in
   * the run.
   *
   * Draft rows are seeded through psql, then each gets a real human review receipt before the
   * timed ADD. This suite owns a disposable tenant, which is the only place bulk-seeding like
   * this is allowed.
   */
  test("EXO-E-01 a large selection is added completely, and fast enough not to hit a proxy timeout", { tag: '@tesbo.testId("TES-TC-923")' }, async () => {
    test.slow(); // Human approval setup is outside the unchanged 30-second add ceiling.
    const BATCH = 250;
    const cycle = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles`, {
      data: { name: stamp("bulk run") },
      failOnStatusCode: false,
    });
    expect(cycle.status()).toBe(201);
    const cycleId = (await cycle.json()).id;

    exec(
      `INSERT INTO testcases (project_id, external_id, title, status)
       SELECT ${literal(tenant!.mainProjectId)}, 'E2EBULK-' || g, 'E2E ExecOps bulk ' || lpad(g::text, 4, '0'), 'Draft'
         FROM generate_series(1, ${BATCH}) AS g;`,
    );
    const testcaseIds = column(
      `SELECT id FROM testcases WHERE project_id = ${literal(tenant!.mainProjectId)} ` +
        "AND title LIKE 'E2E ExecOps bulk %' ORDER BY title;",
    );
    expect(testcaseIds, "seeding the bulk test cases").toHaveLength(BATCH);
    await approveBulkFixtureCases(testcaseIds);

    const started = Date.now();
    const res = await asOwner.post(`/api/cycles/${cycleId}/testcases`, {
      data: { testcaseIds },
      failOnStatusCode: false,
    });
    const elapsed = Date.now() - started;

    expect(res.status(), `adding ${BATCH} cases answered ${res.status()}: ${await res.text()}`).toBeLessThan(400);

    // Completeness first — the half-imported run is the symptom users actually reported.
    expect(
      scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycleId)};`),
      "the run did not receive the whole selection",
    ).toBe(String(BATCH));
    expect(
      scalar(
        "SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id " +
          `WHERE ci.cycle_id = ${literal(cycleId)};`,
      ),
      "some cycle items were left without an execution",
    ).toBe(String(BATCH));

    // Ordering, over the whole batch. The rows are written by one statement now, so they share a
    // created_at and `position` is the only thing carrying the caller's order — a regression there
    // would leave the run's list shuffled. Asserted here rather than in cycles.spec.ts because these
    // the fixture insertion is shared with the large-selection regression.
    expect(
      column(
        `SELECT testcase_id FROM cycle_items WHERE cycle_id = ${literal(cycleId)} ORDER BY position, created_at;`,
      ),
      "the run's order does not match the order the cases were sent in",
    ).toEqual(testcaseIds);

    /*
     * A generous ceiling, not a benchmark. The add is one statement now, so this lands in well under
     * a second against a local database and a couple of seconds against a hosted one. The old
     * per-case loop needed 3 x 250 = 750 sequential round trips, which blows past 30s on anything
     * with real network latency — the condition that produced the 524. Widening this to make a red
     * run green would be re-admitting exactly that bug.
     */
    expect(elapsed, `adding ${BATCH} cases took ${elapsed}ms`).toBeLessThan(30_000);
  });

  test("EXO-E-02 re-adding a large selection after a partial import does not duplicate it", { tag: '@tesbo.testId("TES-TC-924")' }, async () => {
    const BATCH = 40;
    const cycle = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/cycles`, {
      data: { name: stamp("retry run") },
      failOnStatusCode: false,
    });
    const cycleId = (await cycle.json()).id;

    exec(
      `INSERT INTO testcases (project_id, external_id, title, status)
       SELECT ${literal(tenant!.mainProjectId)}, 'E2ERETRY-' || g, 'E2E ExecOps retry ' || lpad(g::text, 4, '0'), 'Draft'
         FROM generate_series(1, ${BATCH}) AS g;`,
    );
    const testcaseIds = column(
      `SELECT id FROM testcases WHERE project_id = ${literal(tenant!.mainProjectId)} ` +
        "AND title LIKE 'E2E ExecOps retry %' ORDER BY title;",
    );
    await approveBulkFixtureCases(testcaseIds);

    // Stand in for the partial import a timed-out request leaves behind: the first half is already
    // in the run when the user hits "add" again with the full selection.
    await asOwner.post(`/api/cycles/${cycleId}/testcases`, {
      data: { testcaseIds: testcaseIds.slice(0, BATCH / 2) },
      failOnStatusCode: false,
    });
    expect(scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycleId)};`)).toBe(String(BATCH / 2));

    const retry = await asOwner.post(`/api/cycles/${cycleId}/testcases`, {
      data: { testcaseIds },
      failOnStatusCode: false,
    });
    expect(retry.status()).toBeLessThan(400);

    // The retry completes the run instead of doubling the half that was already there.
    expect(
      scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycleId)};`),
      "retrying after a partial import duplicated the cases that had already landed",
    ).toBe(String(BATCH));
    expect(
      scalar(
        "SELECT COUNT(*) FROM (SELECT 1 FROM cycle_items WHERE cycle_id = " +
          `${literal(cycleId)} GROUP BY testcase_id HAVING COUNT(*) > 1) d;`,
      ),
      "the run holds the same test case more than once",
    ).toBe("0");
  });
});
