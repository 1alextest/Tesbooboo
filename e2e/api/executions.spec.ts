import { createTestcaseFixtureResponse } from "../utils/testcase-approval";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { Client } from "pg";
import { env } from "../utils/env";

const ctx = JSON.parse(fs.readFileSync(path.join(__dirname, "../.auth/context.json"), "utf-8"));

async function makeExecutionFixture(request: import("@playwright/test").APIRequestContext) {
  const cycle = await (
    await request.post(`/api/projects/${ctx.projectId}/cycles`, {
      data: { name: `E2E Execution Cycle ${Date.now()}` },
    })
  ).json();
  const testcase = await (
    await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
      data: { title: `E2E Execution Test Case ${Date.now()}`, status: "Approved" },
    })
  ).json();
  await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
  const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
  return { cycle, testcase, execution: executions[0] };
}

async function cleanupExecutionFixture(
  request: import("@playwright/test").APIRequestContext,
  fixture: { cycle: { id: string }; testcase: { id: string } },
) {
  await request.delete(`/api/cycles/${fixture.cycle.id}`, { failOnStatusCode: false });
  await request.delete(`/api/projects/${ctx.projectId}/testcases/${fixture.testcase.id}`, {
    failOnStatusCode: false,
  });
}

// This lock test is restricted to the disposable service declared by the hosted
// lifecycle workflow, not every local E2E target. env.ts has already admitted
// the general API/web pair; origin admission alone does not establish DB isolation.
function executionLockConnection(
  api: string | undefined, web: string, dbValue: string,
  settings: Record<string, string | undefined>,
) {
  const apiOrigin = "http://127.0.0.1:7000";
  const webOrigin = "http://127.0.0.1:3000";
  const denied = () => new Error("Execution lock test requires the exact disposable hosted CI target");
  if (settings.CI !== "true" || settings.GITHUB_ACTIONS !== "true"
    || api !== apiOrigin || settings.API_BASE_URL !== apiOrigin || settings.CI_API_BASE_URL !== apiOrigin
    || web !== webOrigin || settings.WEB_BASE_URL !== webOrigin || settings.CI_WEB_BASE_URL !== webOrigin
    || dbValue !== settings.DATABASE_URL || dbValue.trim() !== dbValue) throw denied();
  // Match the workflow's supported URI syntax before interpreting it. No query,
  // fragment, percent escapes or implicit port can reach the driver. Use explicit
  // parameters so pg's connection-string parser cannot override host/database.
  const match = /^postgresql:\/\/postgres:([A-Za-z0-9_-]+)@(localhost|127\.0\.0\.1):5432\/tesbo_ci$/.exec(dbValue);
  if (!match) throw denied();
  return { host: "127.0.0.1", port: 5432, database: "tesbo_ci", user: "postgres", password: match[1], ssl: false };
}

test.describe("test execution updates", () => {
  test("a wrong run URL rejects without changing either execution, and a body run cannot override it", async ({ request }) => {
    const actual = await makeExecutionFixture(request);
    const other = await makeExecutionFixture(request);
    const persisted = async () => Promise.all([actual, other].map(async (fixture) => {
      const response = await request.get(`/api/cycles/${fixture.cycle.id}/executions`);
      expect(response.ok(), await response.text()).toBeTruthy();
      return response.json();
    }));
    try {
      for (const cycleId of [other.cycle.id, "00000000-0000-4000-8000-000000000001", "not-a-run-id"]) {
        const before = await persisted();
        const response = await request.patch(`/api/cycles/${cycleId}/executions/${actual.execution.id}`, {
          data: { status: "Blocked", actualResult: "Must not persist", cycleId: actual.cycle.id }
        });
        expect(response.status(), await response.text()).toBe(404);
        expect(await persisted()).toEqual(before);
      }
      const accepted = await request.patch(`/api/cycles/${actual.cycle.id}/executions/${actual.execution.id}`, { data: { status: "Passed" } });
      expect(accepted.ok(), await accepted.text()).toBeTruthy();
      const [saved, untouched] = await persisted();
      expect(saved[0]).toMatchObject({ id: actual.execution.id, status: "Passed" });
      expect(untouched[0]).toEqual(other.execution);
    } finally {
      await cleanupExecutionFixture(request, actual);
      await cleanupExecutionFixture(request, other);
    }
  });

  test("execution lock preflight rejects non-disposable connection options before connecting", () => {
    const api = "http://127.0.0.1:7000", web = "http://127.0.0.1:3000";
    const db = "postgresql://postgres:synthetic@localhost:5432/tesbo_ci";
    const settings = { CI: "true", GITHUB_ACTIONS: "true", API_BASE_URL: api, CI_API_BASE_URL: api,
      WEB_BASE_URL: web, CI_WEB_BASE_URL: web, DATABASE_URL: db };
    const admitted = executionLockConnection(api, web, db, settings);
    const client = new Client(admitted);
    // Constructor only: verify resolved destination without opening any connection.
    expect({ host: client.host, port: client.port, database: client.database, user: client.user })
      .toEqual({ host: "127.0.0.1", port: 5432, database: "tesbo_ci", user: "postgres" });
    for (const value of [
      db + "?host=remote.invalid", db + "?database=other", db + "#fragment",
      db + "?", db + "#", db + "\n", db.replace(":5432", ""), db.replace(":5432", ":5433"),
      db.replace("postgresql:", "https:"), db.replace("localhost", "remote.invalid"),
      db.replace("tesbo_ci", "other"), db.replace("synthetic", "%73ynthetic"),
      db.replace(":synthetic", ""), db.replace("localhost", "127.0.0.1.example.invalid"),
    ]) {
      expect(() => executionLockConnection(api, web, value, { ...settings, DATABASE_URL: value }))
        .toThrow("Execution lock test requires the exact disposable hosted CI target");
    }
    for (const overrides of [
      { CI: "false" }, { GITHUB_ACTIONS: "false" }, { CI_API_BASE_URL: "http://127.0.0.1:7001" },
      { API_BASE_URL: "http://127.0.0.1:7001" }, { CI_WEB_BASE_URL: "https://127.0.0.1:3000" },
      { WEB_BASE_URL: "http://127.0.0.1:3001" }, { DATABASE_URL: db.replace("synthetic", "other") },
    ]) expect(() => executionLockConnection(api, web, db, { ...settings, ...overrides })).toThrow("Execution lock test requires");
    expect(() => executionLockConnection("http://127.0.0.1:7001", web, db, settings)).toThrow("Execution lock test requires");
    expect(() => executionLockConnection(api, "http://127.0.0.1:3001", db, settings)).toThrow("Execution lock test requires");
    const loopback = db.replace("localhost", "127.0.0.1");
    expect(executionLockConnection(api, web, loopback, { ...settings, DATABASE_URL: loopback }).host).toBe("127.0.0.1");
  });

  test("overlapping execution updates audit the actual accepted predecessor", async ({ request, baseURL }) => {
    test.skip(!process.env.CI, "Requires the disposable hosted PostgreSQL fixture");
    test.setTimeout(60_000);
    const connection = executionLockConnection(baseURL, env.webBaseUrl, env.dbUrl, process.env);
    const holder = new Client(connection);
    const observer = new Client(connection);
    let fixture: Awaited<ReturnType<typeof makeExecutionFixture>> | undefined;
    const pending: Promise<PromiseSettledResult<import("@playwright/test").APIResponse>[]>[] = [];
    try {
      await holder.connect();
      await observer.connect();
      // Read-only preconditions precede this test's fixture writes and parent lock.
      // The workflow supplies the disposable service; prove both sessions see it
      // and the same already-provisioned project identity as the selected API.
      for (const client of [holder, observer]) {
        expect((await client.query("SELECT current_database() AS db, current_user AS username, inet_server_port() AS port")).rows)
          .toEqual([{ db: "tesbo_ci", username: "postgres", port: 5432 }]);
        expect((await client.query("SELECT id FROM projects WHERE id=$1", [ctx.projectId])).rows)
          .toEqual([{ id: ctx.projectId }]);
      }
      const project = await request.get("/api/projects/" + ctx.projectId, { maxRedirects: 0 });
      expect(project.ok()).toBeTruthy();
      expect(await project.json()).toMatchObject({ id: ctx.projectId });
      const created = await makeExecutionFixture(request);
      fixture = created;
      await holder.query("BEGIN");
      const identity = await holder.query("SELECT id FROM cycles WHERE id=$1 AND project_id=$2 FOR UPDATE", [created.cycle.id, ctx.projectId]);
      expect(identity.rowCount).toBe(1);
      const initial = await observer.query("SELECT status FROM executions WHERE id=$1", [created.execution.id]);
      expect(initial.rows).toEqual([{ status: "Untested" }]);
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const endpoint = `/api/cycles/${created.cycle.id}/executions/${created.execution.id}`;
      const audit = async () => (await observer.query(
        "SELECT diff->'before'->>'status' AS predecessor, diff->'after'->>'status' AS successor, diff->'before'->>'id' AS before_id, diff->'after'->>'id' AS after_id FROM audit_logs WHERE project_id=$1 AND entity_id=$2 AND action='execution_updated'",
        [ctx.projectId, created.execution.id])).rows;
      expect(await audit()).toEqual([]);
      // Both requests must reach the actual parent lock before it is released.
      // A recursive blocker chain includes PostgreSQL's queued (soft) blockers.
      const requests = Promise.allSettled(["Passed", "Failed"].map(status =>
        request.patch(endpoint, { data: { status }, timeout: 25_000, failOnStatusCode: false })));
      pending.push(requests);
      await expect.poll(async () => {
        const result = await observer.query(
          `WITH RECURSIVE blocked(pid) AS (
             SELECT $1::int UNION
             SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
           )
           SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE pid IN (SELECT pid FROM blocked) AND pid<>$1
             AND query LIKE 'SELECT source, closed_at FROM cycles WHERE id = % FOR UPDATE'`, [pid]);
        return result.rows[0].n;
      }, { timeout: 12_000 }).toBe(2);
      await holder.query("COMMIT");
      const settled = await requests;
      for (const response of settled) {
        if (response.status === "rejected") throw response.reason;
        expect(response.value.ok(), await response.value.text()).toBeTruthy();
      }
      const read = await request.get(`/api/cycles/${created.cycle.id}/executions`);
      expect(read.ok(), await read.text()).toBeTruthy();
      const saved = (await read.json()).find((row: { id: string }) => row.id === created.execution.id);
      expect(["Passed", "Failed"]).toContain(saved.status);
      const first = saved.status === "Passed" ? "Failed" : "Passed";
      const id = created.execution.id;
      await expect.poll(audit, { timeout: 10_000 }).toEqual(expect.arrayContaining([
        { predecessor: "Untested", successor: first, before_id: id, after_id: id },
        { predecessor: first, successor: saved.status, before_id: id, after_id: id },
      ]));
      expect(await audit()).toHaveLength(2);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await Promise.all(pending);
      await holder.end().catch(() => undefined);
      await observer.end().catch(() => undefined);
      if (fixture) await cleanupExecutionFixture(request, fixture);
    }
  });

  test("adding a test case to a cycle auto-creates an Untested execution with no executedAt", { tag: '@tesbo.testId("TES-TC-191")' }, async ({
    request,
  }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      expect(fixture.execution.status).toBe("Untested");
      expect(fixture.execution.executedAt).toBeFalsy();
      expect(fixture.execution.testcaseId).toBe(fixture.testcase.id);
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("updating status stamps executedAt; updating an unrelated field without status does not", { tag: '@tesbo.testId("TES-TC-192")' }, async ({
    request,
  }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const passRes = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { status: "Passed" } },
      );
      expect(passRes.ok()).toBeTruthy();

      const afterPass = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      const passedExecution = afterPass[0];
      expect(passedExecution.status).toBe("Passed");
      expect(passedExecution.executedAt).toBeTruthy();
      const stampedAt = passedExecution.executedAt;

      // Sending actualResult with no status must leave the existing executedAt stamp untouched
      // (legacy.service.ts:1822's `CASE WHEN $2 IS NULL THEN executed_at ELSE now() END`).
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { actualResult: "Observed behavior differs from expected" },
      });

      const afterUnrelatedUpdate = await (
        await request.get(`/api/cycles/${fixture.cycle.id}/executions`)
      ).json();
      const updatedExecution = afterUnrelatedUpdate[0];
      expect(updatedExecution.actualResult).toBe("Observed behavior differs from expected");
      expect(updatedExecution.status).toBe("Passed");
      expect(updatedExecution.executedAt).toBe(stampedAt);
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("persists assigneeId, defectKey, and defectUrl", { tag: '@tesbo.testId("TES-TC-193")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const meRes = await request.get("/api/auth/me");
      const me = await meRes.json();

      const patchRes = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        {
          data: {
            status: "Failed",
            assigneeId: me.userId,
            defectKey: "BUG-123",
            defectUrl: "https://example.com/BUG-123",
          },
        },
      );
      expect(patchRes.ok()).toBeTruthy();

      const afterUpdate = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      const updatedExecution = afterUpdate[0];
      expect(updatedExecution.assigneeId).toBe(me.userId);
      expect(updatedExecution.defectKey).toBe("BUG-123");
      expect(updatedExecution.defectUrl).toBe("https://example.com/BUG-123");
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  /*
   * "[Test Runs] Unable to assign test cases for execution" — the actual defect.
   *
   * assignee_id used to be written unconditionally as `body.assigneeId ?? null` on every PATCH, so a
   * PATCH that only changed status or actualResult — every inline status change, and every quick-view
   * Save — silently wiped whatever assignee bulk-assign (or a previous PATCH) had just set. This test
   * FAILS against the unfixed code: the assignee is gone after the second, status-only PATCH.
   */
  test("a status-only PATCH does not clear a previously set assignee", { tag: '@tesbo.testId("TES-TC-1900")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const me = await (await request.get("/api/auth/me")).json();
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { assigneeId: me.userId },
      });
      const [assigned] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(assigned.assigneeId).toBe(me.userId);

      // The exact shape of the reported bug: a save that only touches status/actualResult.
      const statusOnly = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { status: "Passed", actualResult: "Looks fine" }, failOnStatusCode: false },
      );
      expect(statusOnly.ok(), await statusOnly.text()).toBeTruthy();

      const [afterStatusOnly] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(afterStatusOnly.assigneeId, "a status-only PATCH must not clear the assignee").toBe(me.userId);
      expect(afterStatusOnly.status).toBe("Passed");
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("assigneeId: null or \"\" explicitly clears the assignee; omitting the key leaves it alone", { tag: '@tesbo.testId("TES-TC-1901")' }, async ({
    request,
  }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const me = await (await request.get("/api/auth/me")).json();
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { assigneeId: me.userId },
      });

      const cleared = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { assigneeId: null }, failOnStatusCode: false },
      );
      expect(cleared.ok(), await cleared.text()).toBeTruthy();
      let [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(row.assigneeId).toBeNull();

      // Re-assign, then clear via an empty string — the same value an HTML <select>'s "Unassigned"
      // option naturally submits.
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { assigneeId: me.userId },
      });
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { assigneeId: "" },
      });
      [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(row.assigneeId, "an empty string must clear the assignee, same as null").toBeNull();

      // And re-assigning twice in a row is idempotent, not an error.
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { assigneeId: me.userId },
      });
      const reassigned = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { assigneeId: me.userId }, failOnStatusCode: false },
      );
      expect(reassigned.ok()).toBeTruthy();
      [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(row.assigneeId).toBe(me.userId);
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("a malformed assigneeId is refused and nothing is stored", { tag: '@tesbo.testId("TES-TC-1902")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const res = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { assigneeId: "not-a-uuid" }, failOnStatusCode: false },
      );
      expect(res.status()).toBe(404);
      const [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(row.assigneeId).toBeNull();
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("supports every status in the EXEC_STATUSES set the UI offers", { tag: '@tesbo.testId("TES-TC-194")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      for (const status of ["Untested", "Passed", "Failed", "Skipped", "Blocked", "Retest"]) {
        const patchRes = await request.patch(
          `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
          { data: { status } },
        );
        expect(patchRes.ok()).toBeTruthy();

        const afterUpdate = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
        expect(afterUpdate[0].status).toBe(status);
      }
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });
});

/*
 * Defect references belong to failures — Basecamp 10221790207 ("Only failed test case should show
 * defect key and Defect URL").
 *
 * The two fields were offered on every status, so a case could pass while still carrying a defect
 * key. That value is not cosmetic: it travels into the run's CSV export and the traceability matrix,
 * where it reads as a bug against a case that passed. The screens hide the inputs unless the status
 * is Failed, and the service clears the stored values when any other status is recorded — hiding
 * alone would have left the stale reference in the database and in every export that reads it.
 */
test.describe("defect fields follow the result", () => {
  test("a defect recorded on a failure is kept while it is still failing", { tag: '@tesbo.testId("TES-TC-1167")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { status: "Failed", defectKey: "PROJ-123", defectUrl: "https://tracker.example/PROJ-123" },
      });
      const [failed] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(failed.status).toBe("Failed");
      expect(failed.defectKey).toBe("PROJ-123");
      expect(failed.defectUrl).toBe("https://tracker.example/PROJ-123");

      // Editing the failure without resending them leaves them alone.
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { status: "Failed", actualResult: "still broken" },
      });
      const [stillFailed] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(stillFailed.defectKey).toBe("PROJ-123");
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("passing the case afterwards clears the defect it used to carry", { tag: '@tesbo.testId("TES-TC-1168")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { status: "Failed", defectKey: "PROJ-456", defectUrl: "https://tracker.example/PROJ-456" },
      });
      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { status: "Passed" },
      });

      const [passed] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(passed.status).toBe("Passed");
      expect(passed.defectKey ?? null, "a passing case must not still point at a defect").toBeNull();
      expect(passed.defectUrl ?? null).toBeNull();
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("the same clearing applies to blocked and skipped, and the export follows", { tag: '@tesbo.testId("TES-TC-1169")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      for (const status of ["Blocked", "Skipped", "Retest", "Untested"]) {
        await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
          data: { status: "Failed", defectKey: "PROJ-789" },
        });
        await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
          data: { status },
        });
        const [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
        expect(row.status).toBe(status);
        expect(row.defectKey ?? null, `${status} should not keep a defect key`).toBeNull();
      }

      // The export reads the same column, which is where a stale key did the real damage.
      const csv = await (await request.get(`/api/cycles/${fixture.cycle.id}/export/csv`)).text();
      expect(csv).not.toContain("PROJ-789");
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });
});


/*
 * Regression: PATCH /api/cycles/:cycleId/executions/:executionId never validated `status`.
 *
 * Found while scoping the automation ingest (Basecamp 10189985971). `EXECUTION_STATUSES` was
 * checked in bulkUpdateExecutionStatus and NOT in updateExecution -- which is the single-result
 * path taken by this route, by the MCP `record_execution_result` tool, and now by the automation
 * ingest. `executions.status` is a bare VARCHAR(32), so before the fix:
 *
 *   - {"status": "pass"} stored the literal string `pass`. Every aggregate in the product counts by
 *     exact match ('Passed', 'Failed', ...), so the case displayed a status while being counted as
 *     neither passed nor executed. Silent corruption, no error -- and the ingest's own draft
 *     contract specified exactly that lowercase vocabulary, so an SDK written to it would have
 *     corrupted every run it reported.
 *   - a 33-character status reached Postgres and failed the length constraint, turning user input
 *     into an unhandled 500.
 *
 * Both cases below FAIL against the unfixed code: the first with 200 instead of 400 (and a `pass`
 * row), the second with 500 instead of 400.
 */
test.describe("execution status validation", () => {
  test("a status outside the allowed set is refused, and nothing is written", { tag: '@tesbo.testId("TES-TC-1170")' }, async ({ request }) => {
    const fixture = await makeExecutionFixture(request);
    try {
      const rejected = ["pass", "passed", "PASSED", "banana", "x".repeat(33)];
      for (const status of rejected) {
        const res = await request.patch(
          `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
          { data: { status }, failOnStatusCode: false },
        );
        expect(res.status(), `status ${JSON.stringify(status)} must be a 400`).toBe(400);
        expect((await res.json()).error).toContain("status must be one of");

        const [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
        expect(row.status, `status ${JSON.stringify(status)} must not have been stored`).toBe("Untested");
      }
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });

  test("every allowed status is still accepted, and an omitted status still means 'no change'", { tag: '@tesbo.testId("TES-TC-1171")' }, async ({
    request,
  }) => {
    // The other direction of the same fix: the validation must not have closed the door on the
    // legitimate values, and a PATCH that only changes another field must not be read as
    // "status: empty string" and refused.
    const fixture = await makeExecutionFixture(request);
    try {
      for (const status of ["Passed", "Failed", "Blocked", "Skipped", "Retest", "Untested"]) {
        const res = await request.patch(
          `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
          { data: { status }, failOnStatusCode: false },
        );
        expect(res.ok(), `status ${status} must be accepted: ${await res.text()}`).toBeTruthy();
        const [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
        expect(row.status).toBe(status);
      }

      await request.patch(`/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`, {
        data: { status: "Passed" },
      });
      const noStatus = await request.patch(
        `/api/cycles/${fixture.cycle.id}/executions/${fixture.execution.id}`,
        { data: { actualResult: "notes only" }, failOnStatusCode: false },
      );
      expect(noStatus.ok(), await noStatus.text()).toBeTruthy();
      const [row] = await (await request.get(`/api/cycles/${fixture.cycle.id}/executions`)).json();
      expect(row.status, "a status-less PATCH must leave the status alone").toBe("Passed");
      expect(row.actualResult).toBe("notes only");
    } finally {
      await cleanupExecutionFixture(request, fixture);
    }
  });
});

/*
 * Regression: cycle_items only ever snapshotted a test case's title at add-time (V3's
 * snapshot_title). Every other field the Runs page, its detail panel and the CSV export show --
 * external id, priority, type, description, preconditions, postconditions, steps, test data,
 * automation status/tags -- was read live via `LEFT JOIN testcases ... AND deleted_at IS NULL`, so
 * deleting the source test case blanked all of it out of every past run's history, even though the
 * execution's own status/actual result/executed_at/defect data (stored on `executions` itself) was
 * untouched. Fixed by snapshotting the rest of those fields onto cycle_items too (V119), the same
 * way title already was, and preferring the snapshot over the live join everywhere a run's history
 * is read -- which also means a run stops drifting when the live test case is edited afterward,
 * matching how title already behaved.
 */
test.describe("run history survives a deleted test case", () => {
  async function fullFieldTestCase(request: import("@playwright/test").APIRequestContext) {
    const steps = [{ stepNumber: 1, action: "Open the page", expectedResult: "Page loads" }];
    return (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
        data: {
          title: `E2E Deleted TC Snapshot ${Date.now()}`,
          status: "Approved",
          description: "Full description",
          preconditions: "Some precondition",
          postconditions: "Some postcondition",
          steps,
          testData: "some test data",
          priority: "P1",
          type: "Regression",
          automationStatus: "Automated",
          automationTags: "smoke,regression",
        },
      })
    ).json();
  }

  test("a run keeps a deleted test case's full detail -- title, external id, priority, type, description, steps and more", async ({
    request,
  }) => {
    const testcase = await fullFieldTestCase(request);
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Deleted TC Run ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });

    const [before] = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
    // A recorded result, so this proves the fix's "history" claim on non-default execution state
    // too, not just the Untested row the delete alone would leave behind.
    await request.patch(`/api/cycles/${cycle.id}/executions/${before.id}`, {
      data: { status: "Failed", actualResult: "Broke on this run", defectKey: "PROJ-1" },
    });

    try {
      const delRes = await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, {
        failOnStatusCode: false,
      });
      expect(delRes.status(), await delRes.text()).toBeLessThan(300);

      const [after] = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(after.title).toBe(testcase.title);
      expect(after.externalId).toBe(testcase.externalId);
      expect(after.priority).toBe("P1");
      expect(after.type).toBe("Regression");
      expect(after.description).toBe("Full description");
      expect(after.preconditions).toBe("Some precondition");
      expect(after.postconditions).toBe("Some postcondition");
      expect(after.testData).toBe("some test data");
      expect(after.automationStatus).toBe("Automated");
      expect(after.automationTags).toBe("smoke,regression");
      expect(after.steps).toEqual([expect.objectContaining({ action: "Open the page" })]);
      // The result recorded before the delete -- the part that was already correct -- must still
      // be unaffected by this fix.
      expect(after.status).toBe("Failed");
      expect(after.actualResult).toBe("Broke on this run");
      expect(after.defectKey).toBe("PROJ-1");

      // The CSV export shares this same query -- the deleted case's row must not blank out there
      // either.
      const csv = await (await request.get(`/api/cycles/${cycle.id}/export/csv`)).text();
      expect(csv).toContain(testcase.externalId);
      expect(csv).toContain("P1");
      expect(csv).toContain("Regression");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    }
  });

  test("a deleted test case is excluded from a run created afterward, and an existing run is unaffected", async ({ request }) => {
    const testcase = await fullFieldTestCase(request);
    const oldCycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Deleted TC Old Run ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${oldCycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });

    await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });

    const newCycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Deleted TC New Run ${Date.now()}` } })
    ).json();
    try {
      const addRes = await request.post(`/api/cycles/${newCycle.id}/testcases`, {
        data: { testcaseIds: [testcase.id] },
        failOnStatusCode: false,
      });
      expect(addRes.ok(), await addRes.text()).toBeTruthy();
      expect(await addRes.json()).toEqual({ requested: 1, added: 0, skipped: 1 });

      const newExecutions = await (await request.get(`/api/cycles/${newCycle.id}/executions`)).json();
      expect(newExecutions, "the deleted test case must not have been added to the new run").toHaveLength(0);

      // The old run, seeded before the delete, is untouched by any of this.
      const oldExecutions = await (await request.get(`/api/cycles/${oldCycle.id}/executions`)).json();
      expect(oldExecutions).toHaveLength(1);
      expect(oldExecutions[0].title).toBe(testcase.title);
    } finally {
      await request.delete(`/api/cycles/${oldCycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/cycles/${newCycle.id}`, { failOnStatusCode: false });
    }
  });

  test("editing a test case after it is already in a run does not change that run's historical snapshot", async ({ request }) => {
    const testcase = await fullFieldTestCase(request);
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Snapshot Freeze Run ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });

    try {
      await request.put(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, {
        data: { title: "Edited after add", priority: "P3", type: "Security" },
      });

      const [execution] = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      // The run is a point-in-time record -- it keeps showing what the test case looked like when
      // it was added, the same way title already did before this fix, not the live edit.
      expect(execution.title).toBe(testcase.title);
      expect(execution.priority).toBe("P1");
      expect(execution.type).toBe("Regression");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });
});
