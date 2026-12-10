import { approveTestcase, createTestcaseFixtureResponse } from "../utils/testcase-approval";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, request as newRequestContext, test, type APIRequestContext } from "@playwright/test";
import { env } from "../utils/env";
import { column, exec, literal, scalar } from "../utils/psql";
import { filesForm, textFile } from "../utils/uploads";

const ctx = JSON.parse(fs.readFileSync(path.join(__dirname, "../.auth/context.json"), "utf-8"));

/** Creates a test case in the shared project and adds it to the run; returns the case id. */
async function addCase(request: any, runId: string): Promise<string> {
  const tc = await (
    await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Run Case ${Date.now()}`, status: "Approved" } })
  ).json();
  const res = await request.post(`/api/cycles/${runId}/testcases`, { data: { testcaseIds: [tc.id] } });
  expect(res.ok()).toBeTruthy();
  return tc.id;
}

test.describe("test cycle / run CRUD", () => {
  test("supports the create -> read -> update -> list -> delete lifecycle", { tag: '@tesbo.testId("TES-TC-170")' }, async ({ request }) => {
    const name = `E2E Cycle ${Date.now()}`;
    let caseId: string | undefined;
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name, description: "Created by the e2e suite", environment: "staging", buildVersion: "1.2.3" },
      })
    ).json();

    try {
      expect(created.id).toBeTruthy();
      expect(created.status).toBe("Planning");
      expect(created.environment).toBe("staging");

      const getRes = await request.get(`/api/cycles/${created.id}`);
      expect(getRes.ok()).toBeTruthy();
      expect((await getRes.json()).buildVersion).toBe("1.2.3");

      // A run can only be started once it has a case to execute.
      caseId = await addCase(request, created.id);

      const updatedName = `${name} (updated)`;
      const patchRes = await request.patch(`/api/cycles/${created.id}`, {
        data: { name: updatedName, status: "In Progress" },
      });
      expect(patchRes.ok()).toBeTruthy();

      const getAfterUpdateRes = await request.get(`/api/cycles/${created.id}`);
      const afterUpdate = await getAfterUpdateRes.json();
      expect(afterUpdate.name).toBe(updatedName);
      expect(afterUpdate.status).toBe("In Progress");

      const listRes = await request.get(`/api/projects/${ctx.projectId}/cycles`);
      const list = await listRes.json();
      expect(list.some((c: { id: string }) => c.id === created.id)).toBeTruthy();
    } finally {
      await request.delete(`/api/cycles/${created.id}`, { failOnStatusCode: false });
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }

    const getAfterDeleteRes = await request.get(`/api/cycles/${created.id}`, { failOnStatusCode: false });
    expect(getAfterDeleteRes.status()).toBe(404);
  });

  test("updateCycle's planId/clearPlan semantics: an omitted planId keeps it, clearPlan:true nulls it", { tag: '@tesbo.testId("TES-TC-171")' }, async ({
    request,
  }) => {
    const plan = await (
      await request.post(`/api/projects/${ctx.projectId}/plans`, {
        data: { name: `E2E Cycle Plan Link ${Date.now()}` },
      })
    ).json();
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name: `E2E Cycle Plan Link Cycle ${Date.now()}`, planId: plan.id },
      })
    ).json();

    try {
      expect(cycle.planId).toBe(plan.id);

      // Updating an unrelated field without sending planId must leave it untouched (unlike
      // updateSuite's parentId, this one IS COALESCE-guarded — legacy.service.ts:1855).
      await request.patch(`/api/cycles/${cycle.id}`, { data: { description: "unrelated update" } });
      const afterUnrelatedUpdate = await (await request.get(`/api/cycles/${cycle.id}`)).json();
      expect(afterUnrelatedUpdate.planId).toBe(plan.id);

      await request.patch(`/api/cycles/${cycle.id}`, { data: { clearPlan: true } });
      const afterClear = await (await request.get(`/api/cycles/${cycle.id}`)).json();
      expect(afterClear.planId).toBeNull();
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/plans/${plan.id}`, { failOnStatusCode: false });
    }
  });

  test("supports adding and removing test cases, auto-creating one execution per added case", { tag: '@tesbo.testId("TES-TC-172")' }, async ({
    request,
  }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name: `E2E Cycle Cases ${Date.now()}` },
      })
    ).json();
    const testcaseA = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E Cycle Case A ${Date.now()}`, status: "Approved" },
      })
    ).json();
    const testcaseB = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E Cycle Case B ${Date.now()}`, status: "Approved" },
      })
    ).json();

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, {
        data: { testcaseIds: [testcaseA.id, testcaseB.id] },
      });

      const executionsRes = await request.get(`/api/cycles/${cycle.id}/executions`);
      const executions = await executionsRes.json();
      expect(executions).toHaveLength(2);
      expect(executions.every((e: { status: string }) => e.status === "Untested")).toBeTruthy();

      await request.delete(`/api/cycles/${cycle.id}/testcases/${testcaseA.id}`);

      const executionsAfterRes = await request.get(`/api/cycles/${cycle.id}/executions`);
      const executionsAfter = await executionsAfterRes.json();
      expect(executionsAfter).toHaveLength(1);
      expect(executionsAfter[0].testcaseId).toBe(testcaseB.id);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, {
        failOnStatusCode: false,
      });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, {
        failOnStatusCode: false,
      });
    }
  });

  test("from-cases seeds the run with its cases; from-plan still only links the plan", { tag: '@tesbo.testId("TES-TC-173")' }, async ({
    request,
  }) => {
    // History: all three cycle-create routes were aliases of plain createCycle() and read neither
    // `planId`'s items nor `testcaseIds` — docs/automation-integration-plan.md trap 3. The alias
    // was pinned here so a fix would be a deliberate, visible change. `from-cases` now uses the
    // same atomic Approved-only writer as the MCP create_cycle_from_testcases tool; `from-plan`
    // deliberately still only records plan_id, because cloning a plan's items is a separate
    // semantic change that no caller has asked for.
    const plan = await (
      await request.post(`/api/projects/${ctx.projectId}/plans`, {
        data: { name: `E2E From-Plan Source ${Date.now()}` },
      })
    ).json();
    const testcase = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E From-Cases Source ${Date.now()}`, status: "Approved" },
      })
    ).json();
    await request.post(`/api/plans/${plan.id}/items`, { data: { testcaseId: testcase.id } });

    const fromPlanCycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles/from-plan`, {
        data: { name: `E2E From-Plan Cycle ${Date.now()}`, planId: plan.id },
      })
    ).json();
    const fromCasesRes = await request.post(`/api/projects/${ctx.projectId}/cycles/from-cases`, {
      data: { name: `E2E From-Cases Cycle ${Date.now()}`, testcaseIds: [testcase.id] },
    });
    expect(fromCasesRes.status(), await fromCasesRes.text()).toBe(201);
    const fromCasesCycle = await fromCasesRes.json();

    try {
      // The counts describe what happened to the request rather than leaving the caller to diff
      // the execution list against what it asked for.
      expect(fromCasesCycle.requested).toBe(1);
      expect(fromCasesCycle.added).toBe(1);
      expect(fromCasesCycle.skipped).toBe(0);

      const fromPlanExecutions = await (
        await request.get(`/api/cycles/${fromPlanCycle.id}/executions`)
      ).json();
      const fromCasesExecutions = await (
        await request.get(`/api/cycles/${fromCasesCycle.id}/executions`)
      ).json();
      expect(fromPlanExecutions).toHaveLength(0);
      expect(fromCasesExecutions).toHaveLength(1);
      expect(fromCasesExecutions[0].testcaseId).toBe(testcase.id);
    } finally {
      await request.delete(`/api/cycles/${fromPlanCycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/cycles/${fromCasesCycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/plans/${plan.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, {
        failOnStatusCode: false,
      });
    }
  });

  test("from-cases refuses a Draft case without leaving a run behind", { tag: '@tesbo.testId("TES-TC-3042")' }, async ({ request }) => {
    // The seed path applies the run-approval invariant at the transaction boundary: if the writer
    // created the run before rejecting the cases, a caller would be left with an orphan run and no
    // way to tell it from an intentional empty one.
    const draft = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E From-Cases Draft ${Date.now()}`, status: "Draft" },
      })
    ).json();

    try {
      const res = await request.post(`/api/projects/${ctx.projectId}/cycles/from-cases`, {
        data: { name: `E2E From-Cases Draft Cycle ${Date.now()}`, testcaseIds: [draft.id] },
        failOnStatusCode: false,
      });
      expect(res.status()).toBe(409);
      const body = await res.json();
      expect(body.error).toContain("Only Approved test cases with a current exact human-review receipt can be added to a test run");

      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      expect(runs.some((run: { name: string }) => run.name.includes("Draft Cycle"))).toBe(false);
    } finally {
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${draft.id}`, {
        failOnStatusCode: false,
      });
    }
  });
});

test.describe("linking test cases to a run at scale", () => {
  // Regression cover for the reported 524: linking used to issue three sequential statements per
  // test case, so a few hundred cases exceeded the edge proxy's timeout and, because each insert
  // autocommitted separately, only part of the selection survived. 300 is the size users reported
  // failing at.
  const CASE_COUNT = 300;

  test("adds 300 cases in one request, reports them consistently, and bulk-removes them", { tag: '@tesbo.testId("TES-TC-905")' }, async ({ request }) => {
    // Comfortably above what the batched path needs (~7s end to end locally) while still
    // failing rather than hanging if the per-row behaviour ever comes back.
    test.setTimeout(180_000);
    const stamp = Date.now();
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Bulk Link ${stamp}` } })
    ).json();

    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: {
          testcases: Array.from({ length: CASE_COUNT }, (_, i) => ({
            title: `E2E Bulk Link Case ${stamp}-${i}`,
            status: "Draft",
          })),
        },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      expect(created.createdCount).toBe(CASE_COUNT);
      // Review the fixture before measuring admission. Creating rows with a status label
      // cannot substitute for current human approval of the exact saved content.
      for (let offset = 0; offset < testcaseIds.length; offset += 8) {
        await Promise.all(testcaseIds.slice(offset, offset + 8).map((id) => approveTestcase(request, ctx.projectId, id)));
      }

      const addRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      expect(addRes.ok()).toBeTruthy();
      expect(await addRes.json()).toMatchObject({ requested: CASE_COUNT, added: CASE_COUNT, skipped: 0 });

      // Every linked case must be visible in the run, not just counted by it.
      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(executions).toHaveLength(CASE_COUNT);
      expect(executions.every((e: { status: string }) => e.status === "Untested")).toBeTruthy();

      // The run card's total is what used to drift from the table above.
      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      const thisRun = runs.find((r: { id: string }) => r.id === cycle.id);
      expect(thisRun.totalCases).toBe(executions.length);
      expect(thisRun.untested).toBe(CASE_COUNT);

      // Re-adding the same selection is a no-op rather than a source of duplicate rows.
      const readdRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      expect(await readdRes.json()).toMatchObject({ requested: CASE_COUNT, added: 0, skipped: CASE_COUNT });
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(CASE_COUNT);

      const removeRes = await request.post(`/api/cycles/${cycle.id}/testcases/bulk-delete`, {
        data: { testcaseIds: testcaseIds.slice(0, 250) },
      });
      expect(await removeRes.json()).toMatchObject({ requested: 250, removed: 250 });
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(CASE_COUNT - 250);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      if (testcaseIds.length) {
        await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
          data: { testcaseIds },
          failOnStatusCode: false,
        });
      }
    }
  });
});

/*
 * POST /api/cycles/:cycleId/testcases — putting test cases into a run.
 *
 * This endpoint used to loop over the selection, three sequential round trips per case, committing
 * as it went. The UI sends the whole selection in one POST, so a large "select all" ran for minutes
 * and production returned 524 once Cloudflare hit its 100s proxy limit — with whatever had already
 * been written left behind, and a retry duplicating all of it because cycle_items had no unique
 * constraint for the endpoint's `ON CONFLICT DO NOTHING` to fire on.
 *
 * The retry case below is the regression test for that: against the unfixed code it reports two
 * copies of every case. Kept on account A because none of it is destructive — every run and test
 * case is created and torn down inside the test.
 */
test.describe("adding test cases to a run", () => {
  /** A run plus `count` fresh test cases, torn down together. */
  async function seed(
    request: import("@playwright/test").APIRequestContext,
    count: number,
    label: string,
  ): Promise<{ cycleId: string; testcaseIds: string[]; cleanup: () => Promise<void> }> {
    const stamp = `${label} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Run ${stamp}` } })
    ).json();

    /*
     * Serially, on purpose. Creating these with Promise.all put several concurrent creates into the
     * SHARED account-A project, where external ids are allocated as MAX(trailing number)+1 behind a
     * per-project advisory lock with a 5-attempt retry. Five Playwright workers already contend for
     * that project, so a burst from one test exhausted the retry budget; the 23505 then escaped as
     * an unhandled exception, the response was never written, and the caller saw `socket hang up`.
     *
     * Keep the counts here small and let execution-ops.spec.ts carry the large-batch cases, where a
     * disposable tenant allows seeding straight through psql with no id allocation at all.
     */
    const testcaseIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E RunCase ${stamp} #${String(i + 1).padStart(3, "0")}`, status: "Approved" },
      });
      testcaseIds.push((await res.json()).id as string);
    }

    return {
      cycleId: cycle.id,
      testcaseIds,
      cleanup: async () => {
        await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await Promise.all(
          testcaseIds.map((id) =>
            request.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false }),
          ),
        );
      },
    };
  }

  const executionsOf = async (request: import("@playwright/test").APIRequestContext, cycleId: string) =>
    (await (await request.get(`/api/cycles/${cycleId}/executions`)).json()) as {
      id: string;
      testcaseId: string;
      title: string;
      status: string;
    }[];

  test("adds the whole selection in one call, once each, in the order it was sent", { tag: '@tesbo.testId("TES-TC-906")' }, async ({ request }) => {
    // Five cases, created serially — enough to catch a shuffled or reversed result, cheap enough not
    // to depend on how loaded the shared project is. The same ordering is asserted over 250 cases in
    // execution-ops.spec.ts EXO-E-01, where the fixtures cost nothing.
    const { cycleId, testcaseIds, cleanup } = await seed(request, 5, "Order");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(res.ok(), `add answered ${res.status()}: ${await res.text()}`).toBeTruthy();

      const executions = await executionsOf(request, cycleId);
      expect(executions).toHaveLength(testcaseIds.length);
      // Order is the assertion that matters here: the rows are now written by a single statement, so
      // they share one created_at and `position` is the only thing left that can carry the caller's
      // ordering. If position were dropped, this comes back shuffled.
      expect(executions.map((e) => e.testcaseId)).toEqual(testcaseIds);
      expect(new Set(executions.map((e) => e.status))).toEqual(new Set(["Untested"]));
    } finally {
      await cleanup();
    }
  });

  test("re-sending the same selection is idempotent — the retry after a timeout must not duplicate", { tag: '@tesbo.testId("TES-TC-907")' }, async ({
    request,
  }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 5, "Retry");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      const second = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(second.ok(), `the retry answered ${second.status()}: ${await second.text()}`).toBeTruthy();

      // THE regression assertion. Unfixed, this is 10 — the run holds every case twice, each with
      // its own execution and its own status, which is what users saw after retrying a 524.
      const executions = await executionsOf(request, cycleId);
      expect(executions, "re-adding the same cases duplicated them in the run").toHaveLength(5);
      expect(new Set(executions.map((e) => e.testcaseId))).toEqual(new Set(testcaseIds));
    } finally {
      await cleanup();
    }
  });

  test("the same id repeated inside one request is added once", { tag: '@tesbo.testId("TES-TC-908")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 2, "DupIds");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseIds: [testcaseIds[0], testcaseIds[1], testcaseIds[0], testcaseIds[1]] },
      });
      expect(res.ok()).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(2);
    } finally {
      await cleanup();
    }
  });

  test("a case removed from a run can be added back", { tag: '@tesbo.testId("TES-TC-909")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "ReAdd");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      const removed = await request.delete(`/api/cycles/${cycleId}/testcases/${testcaseIds[0]}`, {
        failOnStatusCode: false,
      });
      expect(removed.ok()).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(0);

      // The new unique constraint must not turn "remove then add again" into a permanent refusal.
      const readded = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(readded.ok(), `re-adding answered ${readded.status()}: ${await readded.text()}`).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  test("adding more cases leaves the statuses already recorded in the run alone", { tag: '@tesbo.testId("TES-TC-910")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 4, "Preserve");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds: testcaseIds.slice(0, 2) } });
      const [first] = await executionsOf(request, cycleId);
      await request.patch(`/api/cycles/${cycleId}/executions/${first.id}`, {
        data: { status: "Passed", actualResult: "verified by the e2e suite" },
      });

      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });

      const executions = await executionsOf(request, cycleId);
      expect(executions).toHaveLength(4);
      const passed = executions.find((e) => e.id === first.id);
      expect(passed?.status, "a later add reset an execution that had already been run").toBe("Passed");
    } finally {
      await cleanup();
    }
  });

  test("unknown, malformed and empty selections are refused or skipped, never a 500", { tag: '@tesbo.testId("TES-TC-911")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "BadInput");
    try {
      const cases: { label: string; data: Record<string, unknown> }[] = [
        { label: "empty array", data: { testcaseIds: [] } },
        { label: "missing field", data: {} },
        { label: "null", data: { testcaseIds: null } },
        { label: "unknown uuid", data: { testcaseIds: ["11111111-2222-3333-4444-555555555555"] } },
        // Previously this reached Postgres as `WHERE id = $1` against a uuid column, so a single bad
        // id in a selection failed the entire request with a driver error.
        { label: "malformed id", data: { testcaseIds: ["not-a-uuid"] } },
        { label: "wrong type", data: { testcaseIds: [42] } },
        { label: "mixed good and bad", data: { testcaseIds: [testcaseIds[0], "not-a-uuid"] } },
      ];

      for (const { label, data } of cases) {
        const res = await request.post(`/api/cycles/${cycleId}/testcases`, { data, failOnStatusCode: false });
        expect(res.status(), `${label} answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);
      }

      // Only the one real id in "mixed good and bad" should have landed.
      const executions = await executionsOf(request, cycleId);
      expect(executions.map((e) => e.testcaseId)).toEqual([testcaseIds[0]]);
    } finally {
      await cleanup();
    }
  });

  test("the singular testcaseId body form still works", { tag: '@tesbo.testId("TES-TC-912")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "Singular");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseId: testcaseIds[0] },
      });
      expect(res.ok(), `singular form answered ${res.status()}: ${await res.text()}`).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  test("a test case from another project in the same workspace is not adopted", { tag: '@tesbo.testId("TES-TC-913")' }, async ({ request }) => {
    const other = await (
      await request.post("/api/projects", { data: { name: `E2E Other Project ${Date.now()}` } })
    ).json();
    const { cycleId, cleanup } = await seed(request, 0, "CrossProject");
    let foreignCaseId: string | null = null;
    try {
      foreignCaseId = (
        await (
          await request.post(`/api/projects/${other.id}/testcases`, {
            data: { title: `E2E Foreign Case ${Date.now()}` },
          })
        ).json()
      ).id;

      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseIds: [foreignCaseId] },
        failOnStatusCode: false,
      });
      expect(res.status(), `answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);

      // The run belongs to ctx.projectId; a case from a different project must not end up in it,
      // snapshot_title and all.
      expect(await executionsOf(request, cycleId)).toHaveLength(0);
    } finally {
      await cleanup();
      await request.delete(`/api/projects/${other.id}`, { failOnStatusCode: false });
    }
  });

  test("an anonymous caller cannot add cases to a run", { tag: '@tesbo.testId("TES-TC-914")' }, async ({ playwright }) => {
    const anon = await playwright.request.newContext({ baseURL: env.apiBaseUrl, storageState: undefined });
    try {
      const res = await anon.post(`/api/cycles/${ctx.projectId}/testcases`, {
        data: { testcaseIds: [] },
        failOnStatusCode: false,
      });
      expect([400, 401, 403, 404], `anonymous add answered ${res.status()}`).toContain(res.status());
    } finally {
      await anon.dispose();
    }
  });
});

/*
 * Run start and end timestamps — Basecamp 10221952787 ("[Test Run] history not showing when test
 * was run").
 *
 * `cycles.started_at` and `cycles.ended_at` existed from the first migration and were written by
 * nothing: only read. The runs list renders a clock from formatDuration(startedAt, endedAt), so it
 * showed "—" for every run in the product, completed ones included. The status transition stamps
 * them now, which is what the Start and Mark Completed buttons drive.
 */
test.describe("run timing", () => {
  async function createRun(request: any, name: string) {
    // Starting or completing a run needs at least one case, so every timing run gets one.
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name } })).json();
    run.caseId = await addCase(request, run.id);
    return run;
  }

  async function dropRun(request: any, run: { id: string; caseId?: string }) {
    await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
    if (run.caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${run.caseId}`, { failOnStatusCode: false });
  }

  async function readRun(request: any, id: string) {
    return (await request.get(`/api/cycles/${id}`)).json();
  }

  test("starting a run stamps startedAt, completing it stamps endedAt", { tag: '@tesbo.testId("TES-TC-1163")' }, async ({ request }) => {
    const run = await createRun(request, `E2E Run Timing ${Date.now()}`);
    try {
      // A run is created in Planning and has not started.
      expect(run.startedAt ?? null).toBeNull();
      expect(run.endedAt ?? null).toBeNull();

      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      const started = await readRun(request, run.id);
      expect(started.startedAt, "a run that is In Progress has to know when it started").toBeTruthy();
      expect(started.endedAt ?? null).toBeNull();

      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.endedAt).toBeTruthy();
      // The original start survives completion — otherwise the duration is always zero.
      expect(completed.startedAt).toBe(started.startedAt);
      expect(new Date(completed.endedAt).getTime()).toBeGreaterThanOrEqual(new Date(completed.startedAt).getTime());
    } finally {
      await dropRun(request, run);
    }
  });

  test("reopening a completed run clears its end, and an unrelated edit leaves the clock alone", { tag: '@tesbo.testId("TES-TC-1164")' }, async ({
    request,
  }) => {
    const run = await createRun(request, `E2E Run Reopen ${Date.now()}`);
    try {
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.endedAt).toBeTruthy();

      // Reopened: it is running again, so it has no end.
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      const reopened = await readRun(request, run.id);
      expect(reopened.endedAt ?? null).toBeNull();
      expect(reopened.startedAt).toBe(completed.startedAt);

      // Renaming a run is not a transition and must not touch either timestamp.
      await request.patch(`/api/cycles/${run.id}`, { data: { name: `${run.name} renamed` } });
      const renamed = await readRun(request, run.id);
      expect(renamed.startedAt).toBe(reopened.startedAt);
      expect(renamed.endedAt ?? null).toBeNull();
    } finally {
      await dropRun(request, run);
    }
  });

  test("a run taken straight to Completed still gets a start to measure from", { tag: '@tesbo.testId("TES-TC-1165")' }, async ({ request }) => {
    // The transition Planning -> Completed skips In Progress entirely; without the back-fill the
    // duration would be computed from a null start and read "—" forever.
    const run = await createRun(request, `E2E Run Straight Complete ${Date.now()}`);
    try {
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.startedAt).toBeTruthy();
      expect(completed.endedAt).toBeTruthy();
    } finally {
      await dropRun(request, run);
    }
  });
});

/*
 * "[Test Run] Start Execution and Complete Run buttons should be disabled when no test cases are
 * added". The UI disables both buttons; the API enforces the same rule so it is not a way around.
 */
test.describe("runs with no test cases", () => {
  test("cannot be started or completed until a case is added", { tag: '@tesbo.testId("TES-TC-EMPTYRUN-1")' }, async ({ request }) => {
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Empty Run ${Date.now()}` } })).json();
    let caseId: string | undefined;
    try {
      for (const status of ["In Progress", "Completed"]) {
        const res = await request.patch(`/api/cycles/${run.id}`, { data: { status }, failOnStatusCode: false });
        expect(res.status(), `${status} on an empty run`).toBe(400);
      }
      const unchanged = await (await request.get(`/api/cycles/${run.id}`)).json();
      expect(unchanged.status).toBe("Planning");
      expect(unchanged.startedAt ?? null).toBeNull();

      // Edits that are not a start/complete transition stay allowed on an empty run.
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { name: `${run.name} renamed` } })).ok()).toBeTruthy();
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "Planning" } })).ok()).toBeTruthy();

      caseId = await addCase(request, run.id);
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } })).ok()).toBeTruthy();
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } })).ok()).toBeTruthy();
    } finally {
      await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });

  test("a run emptied of its cases cannot be started again", { tag: '@tesbo.testId("TES-TC-EMPTYRUN-2")' }, async ({ request }) => {
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Emptied Run ${Date.now()}` } })).json();
    const caseId = await addCase(request, run.id);
    try {
      expect((await request.delete(`/api/cycles/${run.id}/testcases/${caseId}`)).ok()).toBeTruthy();
      const res = await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" }, failOnStatusCode: false });
      expect(res.status()).toBe(400);
    } finally {
      await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });
});

test.describe("list-cycles bucket counts", () => {
  // Regression for the Test Runs Pass Rate mismatch: the frontend's summary tile and the run
  // details page each compute their own pass rate from these bucket fields, and both now assume
  // passed + failed + blocked + skipped + untested === totalCases for every status a case can be
  // in. If a new status is ever added to EXECUTION_STATUSES without a matching bucket, this drifts
  // silently and the two pages diverge again exactly as they did before the fix.
  test("passed, failed, blocked, skipped and untested buckets always sum to totalCases", { tag: '@tesbo.testId("TES-TC-1166")' }, async ({ request }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Bucket Sum ${stamp}` } })
    ).json();

    const statuses = ["Passed", "Failed", "Blocked", "Skipped", "Retest", "Untested"];
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: { testcases: statuses.map((_, i) => ({ title: `E2E Bucket Sum Case ${stamp}-${i}`, status: "Draft" })) },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      for (const testcaseId of testcaseIds) await approveTestcase(request, ctx.projectId, testcaseId);
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      for (let i = 0; i < statuses.length; i++) {
        if (statuses[i] === "Untested") continue;
        await request.patch(`/api/cycles/${cycle.id}/executions/${executions[i].id}`, { data: { status: statuses[i] } });
      }

      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      const thisRun = runs.find((r: { id: string }) => r.id === cycle.id);
      expect(thisRun.totalCases).toBe(statuses.length);
      // Retest has no dedicated bucket of its own and is folded into "untested" alongside the
      // literal Untested case, so untested is 2 (Retest + Untested) here, not 1.
      expect(thisRun.passed + thisRun.failed + thisRun.blocked + thisRun.skipped + thisRun.untested).toBe(
        thisRun.totalCases,
      );
      expect(thisRun.untested).toBe(2);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
        data: { testcaseIds },
        failOnStatusCode: false,
      });
    }
  });
});

/*
 * Hard-delete remediation, Phase 1 ("Zyra Workflow Agents/hard-delete-remediation-progress-log.md")
 * — deleteCycle, removeCycleTestCase and removeCycleTestCases used to issue real
 * `DELETE FROM cycles ...` / `DELETE FROM cycle_items ...` statements. Combined with
 * cycle_items.cycle_id and executions.cycle_item_id both being ON DELETE CASCADE
 * (migrations/V3_plans_cycles_executions.sql), that silently hard-deleted every execution in the
 * run — bypassing executions.deleted_at (V60), which existed and was simply never reached from
 * this path.
 *
 * migrations/V111_cycles_soft_delete.sql adds cycles.deleted_at/deleted_by and
 * cycle_items.deleted_at/deleted_by, converts both FKs to RESTRICT, and makes
 * cycle_items_cycle_id_testcase_id_key a partial unique index (WHERE deleted_at IS NULL). The three
 * write paths above now only ever issue UPDATEs, inside a transaction that also stamps
 * executions.deleted_at.
 *
 * FAILING-FIRST, STATED RATHER THAN RE-RUN: as with the suites.spec.ts precedent this phase follows
 * (Zyra context integrity, Phase 3/4), this suite lands in the same change as the fix, so there is
 * no separate "run it against the old code" step available this session (CLAUDE.local.md also
 * suspends automatic e2e runs while iterating locally). The failing direction is not hypothetical,
 * though — it is mechanical: the pre-fix statements this test's assertions would have hit are
 * `DELETE FROM cycles WHERE id = $1`, `DELETE FROM cycle_items WHERE cycle_id = $1 AND
 * testcase_id = $2` and the ANY(...) bulk form (all three quoted verbatim in the progress log's
 * Phase 0 report, and confirmed there as the only call sites for either statement in `src/` before
 * this change). Postgres's own documented FK CASCADE behavior on cycle_items.cycle_id and
 * executions.cycle_item_id means every row this test checks for survival is mechanically destroyed
 * by those statements pre-fix — there is no code path in the old deleteCycle / removeCycleTestCase /
 * removeCycleTestCases that could have left them in place.
 */
test.describe("cycle / cycle_item soft-delete (hard-delete remediation Phase 1)", () => {
  test("deleting a run soft-deletes it and every cycle_item/execution in it, all surviving in the database", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Run ${Date.now()}` } })
    ).json();
    const testcase = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete Run Case ${Date.now()}`, status: "Approved" } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
    const cycleItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
    expect(cycleItemId, "the fixture cycle_item must exist before the run is deleted").toBeTruthy();
    const executionId = scalar(`SELECT id FROM executions WHERE cycle_item_id = ${literal(cycleItemId)};`);
    expect(executionId, "the fixture execution must exist before the run is deleted").toBeTruthy();

    try {
      const deleteRes = await request.delete(`/api/cycles/${cycle.id}`);
      expect(deleteRes.ok(), `deleting the run — ${await deleteRes.text()}`).toBeTruthy();

      // API-visible: gone from the run's own endpoint and from the list — unchanged observable
      // behavior, whether the row was hard- or soft-deleted underneath.
      expect((await request.get(`/api/cycles/${cycle.id}`, { failOnStatusCode: false })).status()).toBe(404);
      const list = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      expect(list.some((c: { id: string }) => c.id === cycle.id)).toBe(false);

      // Database-visible: the rows genuinely still exist, soft-deleted — this is the actual fix,
      // not the API surface (which reads the same whether the rows were hard- or soft-deleted).
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycle.id)};`), "the run row itself must still exist, now soft-deleted").toBe("t");
      expect(scalar(`SELECT deleted_by::text FROM cycles WHERE id = ${literal(cycle.id)};`), "deleted_by must record who deleted it").toBeTruthy();
      expect(scalar(`SELECT COUNT(*) FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must be soft-deleted, not merely orphaned").toBe("t");
      expect(scalar(`SELECT COUNT(*) FROM executions WHERE id = ${literal(executionId)};`), "the execution must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM executions WHERE id = ${literal(executionId)};`), "the execution must be soft-deleted too — this is the V60 column finally being written").toBe("t");
    } finally {
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("removing a single test case from a run soft-deletes its cycle_item and execution, not merely hiding them", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Item ${Date.now()}` } })
    ).json();
    const testcase = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete Item Case ${Date.now()}`, status: "Approved" } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
    const cycleItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
    const executionId = scalar(`SELECT id FROM executions WHERE cycle_item_id = ${literal(cycleItemId)};`);
    expect(cycleItemId && executionId, "the fixture cycle_item/execution must exist before removal").toBeTruthy();

    try {
      const res = await request.delete(`/api/cycles/${cycle.id}/testcases/${testcase.id}`);
      expect(res.ok(), `removing the case — ${await res.text()}`).toBeTruthy();

      // API-visible: the run's execution list no longer shows it.
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(0);

      // Database-visible: both rows survive, soft-deleted.
      expect(scalar(`SELECT COUNT(*) FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(cycleItemId)};`)).toBe("t");
      expect(scalar(`SELECT COUNT(*) FROM executions WHERE id = ${literal(executionId)};`), "the execution must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM executions WHERE id = ${literal(executionId)};`)).toBe("t");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("bulk-removing test cases soft-deletes exactly the selected cycle_item/execution pairs, leaving the rest alone", async ({ request }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Bulk ${stamp}` } })
    ).json();
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: { testcases: [0, 1, 2].map((i) => ({ title: `E2E Soft-Delete Bulk Case ${stamp}-${i}` })) },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      for (const testcaseId of testcaseIds) await approveTestcase(request, ctx.projectId, testcaseId);
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      const cycleItemIds = column(
        `SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} ORDER BY position;`,
      );
      expect(cycleItemIds).toHaveLength(3);

      const toRemove = testcaseIds.slice(0, 2);
      const toKeep = testcaseIds[2];
      const removeRes = await request.post(`/api/cycles/${cycle.id}/testcases/bulk-delete`, {
        data: { testcaseIds: toRemove },
      });
      expect(await removeRes.json()).toMatchObject({ requested: 2, removed: 2 });

      const remaining = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].testcaseId).toBe(toKeep);

      // Database-visible: the two removed pairs are soft-deleted, the one kept is untouched.
      const deletedCount = scalar(
        `SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ANY(ARRAY[${toRemove
          .map((id) => literal(id))
          .join(",")}]::uuid[]) AND deleted_at IS NOT NULL;`,
      );
      expect(deletedCount).toBe("2");
      const executionsDeletedCount = scalar(
        `SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id
          WHERE ci.cycle_id = ${literal(cycle.id)} AND ci.testcase_id = ANY(ARRAY[${toRemove
          .map((id) => literal(id))
          .join(",")}]::uuid[]) AND e.deleted_at IS NOT NULL;`,
      );
      expect(executionsDeletedCount).toBe("2");
      expect(
        scalar(`SELECT deleted_at IS NULL FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(toKeep)};`),
        "the case that was not removed must be untouched",
      ).toBe("t");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
        data: { testcaseIds },
        failOnStatusCode: false,
      });
    }
  });

  test("re-adding a removed test case creates a fresh cycle_item, leaving the removed one as surviving history", async ({ request }) => {
    // The DB-level half of "a case removed from a run can be added back" (TES-TC-909 above), which
    // only checks the API-visible execution count. This is the partial-index decision itself
    // (progress log, 2026-09-16 14:51 IST: partial index over resurrect-on-conflict) — a removed
    // case must come back as a NEW row, not a resurrected one, with the old row kept as history.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete ReAdd ${Date.now()}` } })
    ).json();
    const testcase = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete ReAdd Case ${Date.now()}`, status: "Approved" } })
    ).json();

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
      const firstItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
      expect(firstItemId).toBeTruthy();

      await request.delete(`/api/cycles/${cycle.id}/testcases/${testcase.id}`);
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(firstItemId)};`)).toBe("t");

      const readdRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
      expect(readdRes.ok(), `re-adding answered ${readdRes.status()}: ${await readdRes.text()}`).toBeTruthy();

      const allItemIds = column(
        `SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)} ORDER BY created_at;`,
      );
      expect(allItemIds, "the old (removed) row and a new one must both exist").toHaveLength(2);
      expect(allItemIds[0]).toBe(firstItemId);
      const secondItemId = allItemIds[1];
      expect(secondItemId).not.toBe(firstItemId);

      // The old row is still soft-deleted history; the new one is active and is what the run shows.
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(firstItemId)};`)).toBe("t");
      expect(scalar(`SELECT deleted_at IS NULL FROM cycle_items WHERE id = ${literal(secondItemId)};`)).toBe("t");

      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(executions).toHaveLength(1);
      expect(executions[0].testcaseId).toBe(testcase.id);
      expect(
        scalar(`SELECT COUNT(*) FROM executions WHERE cycle_item_id = ${literal(secondItemId)};`),
        "the new cycle_item must have gotten its own fresh execution, not reused the old one",
      ).toBe("1");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("requireCycleAccess 404s on an already-soft-deleted run — get, patch, share and re-delete alike", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Already Deleted Run ${Date.now()}` } })
    ).json();

    const firstDelete = await request.delete(`/api/cycles/${cycle.id}`);
    expect(firstDelete.ok(), `first delete — ${await firstDelete.text()}`).toBeTruthy();

    // A second delete of the same (now soft-deleted) run must read as "not found" — the same answer
    // a genuinely nonexistent id gets — not a silent success and not a 500 from acting on a row
    // requireCycleAccess should already have refused.
    const secondDelete = await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    expect(secondDelete.status()).toBe(404);

    const getRes = await request.get(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    expect(getRes.status()).toBe(404);

    const patchRes = await request.patch(`/api/cycles/${cycle.id}`, {
      data: { name: "should not apply" },
      failOnStatusCode: false,
    });
    expect(patchRes.status()).toBe(404);

    const shareRes = await request.post(`/api/cycles/${cycle.id}/share`, {
      data: { enabled: true },
      failOnStatusCode: false,
    });
    expect(shareRes.status()).toBe(404);
  });
});

/*
 * Hard-delete remediation Phase 2 — the read-path gap sweep that follows Phase 1's write-path fix.
 * V111 made `cycles`/`cycle_items` soft-deletable, but a run of secondary read sites across
 * legacy.service.ts kept reading them without a `deleted_at IS NULL` filter, so a "deleted" run kept
 * showing up in exports, dashboards and reports it should no longer be reachable through. This
 * describe block covers the two cycles.spec.ts-owned sites from that sweep: exportCycleExecutions
 * (the access-gate bypass — a real security-relevant fix, not merely a stale count) and
 * addCycleTestCases' new EXISTS guard (parity with attachCases in automation.service.ts).
 */
test.describe("cycles read-path gap sweep (hard-delete remediation Phase 2)", () => {
  test("a soft-deleted run's CSV export now 404s instead of continuing to serve its data", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Export Gate ${Date.now()}` } })
    ).json();
    const testcase = await (
      await createTestcaseFixtureResponse(request, `/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Export Gate Case ${Date.now()}`, status: "Approved" } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });

    try {
      // Before the delete: the export works and actually carries the seeded case, so the 404 below
      // is proven to be the delete's effect, not a route that never worked.
      const beforeRes = await request.get(`/api/cycles/${cycle.id}/export/csv`);
      expect(beforeRes.ok(), `export before delete — ${await beforeRes.text()}`).toBeTruthy();
      const beforeCsv = await beforeRes.text();
      expect(beforeCsv).toContain(testcase.externalId);

      const deleteRes = await request.delete(`/api/cycles/${cycle.id}`);
      expect(deleteRes.ok(), `deleting the run — ${await deleteRes.text()}`).toBeTruthy();

      // This is the access-gate bypass itself: exportCycleExecutions used to resolve its own
      // project_id with no deleted_at filter at all, so a project member could keep downloading a
      // "deleted" run's CSV forever even though every other /api/cycles/* route already 404s it
      // (requireCycleAccess, hard-delete remediation Phase 1). The row is confirmed soft-deleted
      // (not merely renamed/moved) so a 404 here is unambiguously the new filter, not some other
      // cause.
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycle.id)};`)).toBe("t");
      const afterRes = await request.get(`/api/cycles/${cycle.id}/export/csv`, { failOnStatusCode: false });
      expect(afterRes.status(), "the export must 404 once the run is soft-deleted").toBe(404);
    } finally {
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("an anonymous caller and a second tenant are both refused the export, soft-deleted or not", async ({ request }) => {
    // Companion to the 404 test above: the export's access gate is a caller check first
    // (requireUser/requireProjectAccess) and a liveness check second. Confirms the delete-driven
    // 404 above isn't hiding a regression in the ordinary auth gate.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Export Gate Auth ${Date.now()}` } })
    ).json();
    const asB = await newRequestContext.newContext({
      baseURL: env.apiBaseUrl,
      storageState: path.join(__dirname, "../.auth/state-b.json"),
    });
    const anon = await newRequestContext.newContext({
      baseURL: env.apiBaseUrl,
      storageState: { cookies: [], origins: [] },
    });
    const exportUrl = `/api/cycles/${cycle.id}/export/csv`;
    try {
      const authorized = await request.get(exportUrl);
      expect(authorized.status(), await authorized.text()).toBe(200);
      expect(authorized.headers()["content-type"]).toContain("text/csv");

      for (const deleted of [false, true]) {
        if (deleted) {
          const removed = await request.delete(`/api/cycles/${cycle.id}`);
          expect(removed.status(), await removed.text()).toBe(200);
          expect((await request.get(exportUrl, { failOnStatusCode: false })).status()).toBe(404);
        }
        const anonymous = await anon.get(exportUrl, { failOnStatusCode: false });
        expect(anonymous.status(), `anonymous export, deleted=${deleted}`).toBe(400);
        expect(await anonymous.json()).toMatchObject({ error: "Authentication required" });
        const foreign = await asB.get(exportUrl, { failOnStatusCode: false });
        expect(foreign.status(), `foreign export, deleted=${deleted}`).toBe(404);
      }
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await asB.dispose();
      await anon.dispose();
    }
  });

  test("addCycleTestCases' EXISTS guard refuses to insert a cycle_item once the run is soft-deleted, closing the same race window as attachCases", async ({
    request,
  }) => {
    // requireCycleAccess already 404s a plain POST against an already-soft-deleted run (see the
    // "requireCycleAccess 404s" test above), so that path never reaches this INSERT at all — the
    // guard exists purely for the window between requireCycleAccess's read and this statement's
    // write, which a normal HTTP request cannot pause mid-flight to race deterministically (the same
    // limitation attachCases' own guard has, noted at its call site in automation.service.ts).
    //
    // So this proves the guard the way the automation-side AUT-72 did for attachCases: by re-running
    // the exact SQL shape directly against a run put into the raced state by hand (soft-deleted
    // between "resolved as live" and "about to insert"), rather than trusting a JSON response that
    // the bug could have made lie.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E AddCases Guard ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E AddCases Guard Case ${Date.now()}` } })
    ).json();

    try {
      // Simulates a concurrent DELETE landing in the gap between addCycleTestCases' own
      // requireCycleAccess read and its INSERT — the same race attachCases' comment describes.
      exec(`UPDATE cycles SET deleted_at = now() WHERE id = ${literal(cycle.id)};`);

      // The guarded statement (mirrors the WITH input/base/ins CTE in
      // legacy.service.ts's addCycleTestCases exactly): with the EXISTS guard in place, zero rows
      // insert against the now-soft-deleted run.
      exec(`
        WITH input AS (
          SELECT id, ord FROM unnest(ARRAY[${literal(testcase.id)}]::uuid[]) WITH ORDINALITY AS u(id, ord)
        ),
        base AS (
          SELECT COALESCE(MAX(position), 0) AS pos FROM cycle_items WHERE cycle_id = ${literal(cycle.id)}
        )
        INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position)
        SELECT ${literal(cycle.id)}, t.id, t.title, base.pos + i.ord
          FROM input i
          JOIN testcases t ON t.id = i.id AND t.deleted_at IS NULL AND t.project_id = ${literal(ctx.projectId)}
          CROSS JOIN base
         WHERE EXISTS (SELECT 1 FROM cycles c WHERE c.id = ${literal(cycle.id)} AND c.deleted_at IS NULL)
        ON CONFLICT (cycle_id, testcase_id) WHERE deleted_at IS NULL DO NOTHING;
      `);
      expect(
        scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`),
        "the EXISTS guard must refuse the insert once the run is soft-deleted",
      ).toBe("0");

      // Control: the same statement MINUS the EXISTS guard — i.e. addCycleTestCases' shape before
      // this fix — does insert against the same soft-deleted run, proving the guard clause above is
      // what's actually doing the work rather than some unrelated constraint.
      exec(`
        WITH input AS (
          SELECT id, ord FROM unnest(ARRAY[${literal(testcase.id)}]::uuid[]) WITH ORDINALITY AS u(id, ord)
        ),
        base AS (
          SELECT COALESCE(MAX(position), 0) AS pos FROM cycle_items WHERE cycle_id = ${literal(cycle.id)}
        )
        INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position)
        SELECT ${literal(cycle.id)}, t.id, t.title, base.pos + i.ord
          FROM input i
          JOIN testcases t ON t.id = i.id AND t.deleted_at IS NULL AND t.project_id = ${literal(ctx.projectId)}
          CROSS JOIN base
        ON CONFLICT (cycle_id, testcase_id) WHERE deleted_at IS NULL DO NOTHING;
      `);
      expect(
        scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`),
        "control: without the guard, the same insert against the same soft-deleted run succeeds — confirming the guard clause is load-bearing",
      ).toBe("1");
    } finally {
      exec(`DELETE FROM executions WHERE cycle_item_id IN (SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)});`);
      exec(`DELETE FROM cycle_items WHERE cycle_id = ${literal(cycle.id)};`);
      exec(`DELETE FROM cycles WHERE id = ${literal(cycle.id)};`);
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });
});

// Historical import: applies a run's and its results' past state from another tool (start/end/close
// times, time spent, tags, per-result executed time, duration, error stack, step results and earlier
// results) onto an EXISTING run. It exists so a migrated run keeps what the source tool recorded,
// including states the normal write paths refuse (In Progress with no cases, an end time on a run
// that is still In Progress) and values they cap (a stack trace over the CI limit).
test.describe("run history import", () => {
  const importUrl = (cycleId: string) => `/api/cycles/${cycleId}/history-import`;

  async function seedRun(request: any, caseCount: number) {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E History ${stamp}` } })).json();
    const caseIds: string[] = [];
    for (let i = 0; i < caseCount; i++) caseIds.push(await addCase(request, cycle.id));
    return { cycleId: cycle.id as string, caseIds };
  }

  async function cleanUp(request: any, cycleId: string, caseIds: string[]) {
    await request.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
    for (const id of caseIds) await request.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false });
  }

  test("sets the run's past times, time spent and tags, and the run and the runs list return them", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const res = await request.post(importUrl(cycleId), {
        data: {
          run: {
            status: "Completed",
            createdAt: "2024-03-07T10:00:00Z",
            startedAt: "2024-03-07T15:25:19Z",
            endedAt: "2024-03-13T15:18:01Z",
            closedAt: "2024-03-13T15:18:01Z",
            closeStatus: "completed",
            timeSpentMs: 220745125,
            elapsedMs: 2668268000, // over 32 bits: the column is BIGINT
            tags: ["learning paths", "  Smoke  ", "SMOKE"],
          },
        },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      expect((await res.json()).runFields).toEqual(
        expect.arrayContaining(["status", "created_at", "started_at", "ended_at", "closed_at", "close_status", "time_spent_ms", "elapsed_ms", "tags"]),
      );

      const run = await (await request.get(`/api/cycles/${cycleId}`)).json();
      expect(run).toMatchObject({
        status: "Completed",
        closeStatus: "completed",
        timeSpentMs: 220745125,
        elapsedMs: 2668268000,
        tags: ["learning paths", "Smoke"],
      });
      expect(new Date(run.startedAt).toISOString()).toBe("2024-03-07T15:25:19.000Z");
      expect(new Date(run.endedAt).toISOString()).toBe("2024-03-13T15:18:01.000Z");
      expect(new Date(run.createdAt).toISOString()).toBe("2024-03-07T10:00:00.000Z");

      const listed = (await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json()).find((c: { id: string }) => c.id === cycleId);
      expect([listed.timeSpentMs, listed.tags]).toEqual([220745125, ["learning paths", "Smoke"]]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("a run with no cases can be In Progress or Completed, and an In Progress run keeps its end time", async ({ request }) => {
    const { cycleId } = await seedRun(request, 0);
    try {
      // The normal route refuses this, which is why the import path exists.
      const refused = await request.patch(`/api/cycles/${cycleId}`, { data: { status: "In Progress" }, failOnStatusCode: false });
      expect(refused.status()).toBe(400);

      const res = await request.post(importUrl(cycleId), {
        data: { run: { status: "In Progress", startedAt: "2024-05-01T08:00:00Z", endedAt: "2024-05-02T08:00:00Z" } },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      const run = await (await request.get(`/api/cycles/${cycleId}`)).json();
      expect(run.status).toBe("In Progress");
      expect(new Date(run.endedAt).toISOString()).toBe("2024-05-02T08:00:00.000Z");

      const done = await request.post(importUrl(cycleId), { data: { run: { status: "Completed" } } });
      expect(done.ok()).toBeTruthy();
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).status).toBe("Completed");
    } finally {
      await cleanUp(request, cycleId, []);
    }
  });

  test("a result takes its own executed time, duration, error text, stack over the CI limit, step results and history", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const stack = `Error: boom\n${"    at frame (file.js:1:1)\n".repeat(5000)}`; // ~130k characters
      const actualResult = "Passed on the third try — 日本語 café 😀; literal \\u0000";
      expect(stack.length).toBeGreaterThan(100_000);
      const res = await request.post(importUrl(cycleId), {
        data: {
          results: [
            {
              testcaseId: caseIds[0],
              status: "Passed",
              actualResult,
              executedAt: "2024-03-08T09:30:00Z",
              durationMs: 2_100_000_000, // 24+ days, still inside the 32-bit column
              errorMessage: "Timeout",
              errorStack: stack,
              reportedBy: "automation",
              stepResults: [
                { position: 2, status: "Failed", comment: "button missing" },
                { position: 1, status: "Passed" },
                { position: 3, status: "Untested" },
              ],
              history: [
                { status: "Failed", executedAt: "2024-03-08T09:00:00Z", durationMs: 1200, comment: "first try", reportedBy: "automation" },
                { status: "Retest", executedAt: "2024-03-08T09:15:00Z" },
              ],
            },
          ],
        },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      expect(await res.json()).toMatchObject({ applied: 1, unmatched: [] });

      const [row] = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(row).toMatchObject({
        status: "Passed",
        actualResult,
        durationMs: 2_100_000_000,
        errorMessage: "Timeout",
        reportedBy: "automation",
      });
      expect(new Date(row.executedAt).toISOString()).toBe("2024-03-08T09:30:00.000Z");
      expect(row.errorStack).toBe(stack); // nothing truncated
      expect(row.stepResults).toEqual([
        { position: 2, status: "Failed", comment: "button missing" },
        { position: 1, status: "Passed" },
        { position: 3, status: "Untested" },
      ]);
      expect(row.history).toHaveLength(2);
      expect(row.history[0]).toMatchObject({ status: "Failed", comment: "first try", durationMs: 1200 });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("is repeatable: the same payload twice leaves the same state, an omitted field is kept, null clears it", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const payload = {
        run: { timeSpentMs: 5000, tags: ["a"] },
        results: [{ testcaseId: caseIds[0], status: "Failed", stepResults: [{ position: 1, status: "Failed" }], history: [{ status: "Retest" }] }],
      };
      const first = await request.post(importUrl(cycleId), { data: payload });
      const second = await request.post(importUrl(cycleId), { data: payload });
      expect(first.ok() && second.ok()).toBeTruthy();
      const read = async () => ({
        run: await (await request.get(`/api/cycles/${cycleId}`)).json(),
        rows: await (await request.get(`/api/cycles/${cycleId}/executions`)).json(),
      });
      const once = await read();
      expect(once.rows).toHaveLength(1); // no second execution, no second history entry
      expect(once.rows[0].history).toHaveLength(1);
      expect(once.run.tags).toEqual(["a"]);

      // Omitted fields stay; null clears just that field.
      await request.post(importUrl(cycleId), { data: { results: [{ testcaseId: caseIds[0], actualResult: "note" }] } });
      let now = await read();
      expect([now.rows[0].status, now.rows[0].actualResult, now.rows[0].stepResults.length]).toEqual(["Failed", "note", 1]);
      await request.post(importUrl(cycleId), {
        data: { run: { timeSpentMs: null, tags: [] }, results: [{ testcaseId: caseIds[0], stepResults: null, history: null, actualResult: null }] },
      });
      now = await read();
      expect([now.run.timeSpentMs, now.run.tags, now.rows[0].stepResults, now.rows[0].history, now.rows[0].actualResult]).toEqual([null, [], null, null, null]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("a case that is not in the run is reported back as unmatched and creates nothing; the rest still apply", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    const stray = await (await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E History Stray ${Date.now()}` } })).json();
    try {
      const ghost = "11111111-1111-4111-8111-111111111111";
      const res = await request.post(importUrl(cycleId), {
        data: {
          results: [
            { testcaseId: caseIds[0], status: "Blocked" },
            { testcaseId: stray.id, status: "Passed" },
            { testcaseId: ghost, status: "Passed" },
          ],
        },
      });
      const body = await res.json();
      expect(res.ok(), JSON.stringify(body)).toBeTruthy();
      expect(body.applied).toBe(1);
      expect([...body.unmatched].sort()).toEqual([stray.id, ghost].sort());
      const rows = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(rows.map((r: { status: string }) => r.status)).toEqual(["Blocked"]);
    } finally {
      await cleanUp(request, cycleId, [...caseIds, stray.id]);
    }
  });

  test("history refresh preserves the recorded definition and its retest source after the current case changes", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 2);
    try {
      const readRows = async () => (await (await request.get(`/api/cycles/${cycleId}/executions`)).json()) as any[];
      const rows = await readRows();
      const original = rows.find(row => row.testcaseId === caseIds[0]);
      expect(original, "the selected native execution exists").toBeTruthy();
      const recorded = await request.patch(`/api/cycles/${cycleId}/executions/${original.id}`, {
        data: { status: "Passed", actualResult: "Observed the original approved definition" }
      });
      expect(recorded.ok(), await recorded.text()).toBeTruthy();
      // A no-op refresh remains a legitimate import operation even after a result exists.
      const same = await request.post(importUrl(cycleId), { data: { refreshSnapshots: true } });
      expect(same.ok(), await same.text()).toBeTruthy();
      expect((await same.json()).refreshedSnapshots).toBe(0);
      const before = await readRows();
      const originalItem = JSON.parse(scalar(`SELECT to_jsonb(ci)::text FROM cycle_items ci WHERE cycle_id=${literal(cycleId)} AND testcase_id=${literal(caseIds[0])} AND deleted_at IS NULL;`));
      const newTitle = `E2E changed definition B ${randomUUID()}`;
      const edited = await request.put(`/api/projects/${ctx.projectId}/testcases/${caseIds[0]}`, {
        data: { title: newTitle, priority: "P3", type: "Usability", description: "Definition B must not relabel result A" }
      });
      expect(edited.ok(), await edited.text()).toBeTruthy();
      await approveTestcase(request, ctx.projectId, caseIds[0]);
      const live = await (await request.get(`/api/projects/${ctx.projectId}/testcases/${caseIds[0]}`)).json();
      expect(live).toMatchObject({ title: newTitle, status: "Approved" });
      for (const data of [
        { refreshSnapshots: true },
        { refreshSnapshots: true, run: { tags: ["must-not-persist"] }, results: [
          { testcaseId: caseIds[0], status: "Untested", executedAt: null, history: null, stepResults: null },
          { testcaseId: caseIds[1], status: "Failed", actualResult: "must-not-persist" }
        ] }
      ]) {
        const rejected = await request.post(importUrl(cycleId), { data, failOnStatusCode: false });
        expect(rejected.status(), await rejected.text()).toBe(409);
        expect((await rejected.json()).code).toBe("RUN_SNAPSHOT_IMMUTABLE");
        expect(await readRows(), "selected and unrelated sibling results remain unchanged").toEqual(before);
        expect(JSON.parse(scalar(`SELECT to_jsonb(ci)::text FROM cycle_items ci WHERE id=${literal(originalItem.id)};`))).toEqual(originalItem);
        expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).tags).not.toContain("must-not-persist");
      }
      const preview = await request.get(`/api/cycles/${cycleId}/retests/preview`, { params: { executionIds: original.id } });
      expect(preview.ok(), await preview.text()).toBeTruthy();
      const basis = await preview.json();
      expect(basis.sourceCycleId).toBe(cycleId);
      expect(basis.occurrences).toHaveLength(1);
      expect(basis.occurrences[0]).toMatchObject({
        sourceExecutionId: original.id, sourceTitle: originalItem.snapshot_title,
        sourceApprovalRevision: originalItem.snapshot_approval_revision,
        sourceDefinition: originalItem.snapshot_reviewed_content,
        sourceDefinitionBasis: "reviewed_snapshot", sourceResult: { status: "Passed" },
        currentCase: { id: caseIds[0], title: newTitle, approvalCurrent: true }, definitionChanged: true
      });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("a combined history import cannot attach observations to a changed snapshot, while result-only migration still works", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const before = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ status: "Untested", executedAt: null });
      const changed = await request.put(`/api/projects/${ctx.projectId}/testcases/${caseIds[0]}`, { data: { title: `E2E pending B ${randomUUID()}` } });
      expect(changed.ok(), await changed.text()).toBeTruthy();
      const incoming = { testcaseId: caseIds[0], status: "Passed", executedAt: "2024-03-08T09:30:00Z", durationMs: 0 };
      const rejected = await request.post(importUrl(cycleId), {
        data: { refreshSnapshots: true, run: { tags: ["must-not-persist"] }, results: [incoming] }, failOnStatusCode: false
      });
      expect(rejected.status(), await rejected.text()).toBe(409);
      expect(await (await request.get(`/api/cycles/${cycleId}/executions`)).json()).toEqual(before);
      const allowed = await request.post(importUrl(cycleId), { data: { results: [incoming] } });
      expect(allowed.ok(), await allowed.text()).toBeTruthy();
      expect(await allowed.json()).toMatchObject({ applied: 1, unmatched: [], refreshedSnapshots: 0 });
      const [after] = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(after).toMatchObject({ id: before[0].id, title: before[0].title, status: "Passed", durationMs: 0 });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("it does not touch who the result is assigned to or who recorded it", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      await request.post(importUrl(cycleId), { data: { results: [{ testcaseId: caseIds[0], status: "Passed", reportedBy: "human" }] } });
      const [row] = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(row.assigneeId).toBeNull();
      // Ordinary editing keeps working on an imported result.
      const edit = await request.patch(`/api/cycles/${cycleId}/executions/${row.id}`, { data: { status: "Failed" } });
      expect(edit.ok()).toBeTruthy();
      const after = (await (await request.get(`/api/cycles/${cycleId}/executions`)).json())[0];
      expect([after.status, after.stepResults]).toEqual(["Failed", null]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("bad input is a 400 that names the field, and a payload with one bad row applies nothing", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 2);
    try {
      const bad = async (data: unknown, pattern: RegExp) => {
        const res = await request.post(importUrl(cycleId), { data: data as object, failOnStatusCode: false });
        expect(res.status(), JSON.stringify(data).slice(0, 120)).toBe(400);
        expect((await res.json()).error).toMatch(pattern);
      };
      const ok = { testcaseId: caseIds[0], status: "Passed" };
      await bad({ run: "x" }, /run must be an object/);
      await bad({ run: [] }, /run must be an object/);
      await bad({ run: { status: "Done" } }, /run\.status/);
      await bad({ run: { startedAt: "not a date" } }, /run\.startedAt/);
      // Date.parse alone would read "1" as the year 2001.
      await bad({ run: { startedAt: "1" } }, /run\.startedAt/);
      await bad({ run: { endedAt: "2024-13-45" } }, /run\.endedAt/);
      await bad({ results: [{ testcaseId: caseIds[0], executedAt: "2024" }] }, /executedAt/);
      await bad({ run: { createdAt: null } }, /createdAt cannot be null/);
      await bad({ run: { timeSpentMs: -1 } }, /timeSpentMs/);
      await bad({ run: { timeSpentMs: 1.5 } }, /timeSpentMs/);
      await bad({ run: { elapsedMs: "5" } }, /elapsedMs/);
      await bad({ run: { closeStatus: "weird" } }, /closeStatus/);
      await bad({ run: { tags: "a" } }, /tags/);
      await bad({ run: { tags: ["x".repeat(41)] } }, /1 to 40/);
      await bad({ run: { tags: [""] } }, /1 to 40/);
      await bad({ run: { tags: ["bad\u0000tag"] } }, /run\.tags\[0\].*U\+0000/);
      await bad({ run: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) } }, /at most 20/);
      await bad({ results: {} }, /results must be an array/);
      await bad({ results: Array.from({ length: 501 }, () => ok) }, /at most 500/);
      await bad({ results: [{ status: "Passed" }] }, /testcaseId/);
      await bad({ results: [{ testcaseId: "nope", status: "Passed" }] }, /testcaseId/);
      await bad({ results: [ok, ok] }, /appears twice/);
      await bad({ results: [{ ...ok, status: "pass" }] }, /status must be one of/);
      await bad({ results: [{ ...ok, executedAt: "yesterday" }] }, /executedAt/);
      await bad({ results: [{ ...ok, durationMs: 2_147_483_648 }] }, /durationMs/);
      await bad({ results: [{ ...ok, errorStack: "x".repeat(1_000_001) }] }, /too long/);
      for (const field of ["actualResult", "errorMessage", "errorStack"]) {
        await bad({ results: [{ ...ok, [field]: "bad\u0000text" }] }, new RegExp(`results\\[0\\]\\.${field}.*U\\+0000`));
      }
      await bad({ results: [{ ...ok, stepResults: [{ position: 1, status: "Passed", comment: "bad\u0000step" }] }] }, /stepResults\[0\]\.comment.*U\+0000/);
      for (const field of ["comment", "errorStack"]) {
        await bad({ results: [{ ...ok, history: [{ status: "Passed", [field]: "bad\u0000history" }] }] }, new RegExp(`history\\[0\\]\\.${field}.*U\\+0000`));
      }
      await bad({ results: [{ ...ok, reportedBy: "bot" }] }, /reportedBy/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 0, status: "Passed" }] }] }, /position/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 1, status: "Passed" }, { position: 1, status: "Failed" }] }] }, /appears twice/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 1, status: "Great" }] }] }, /status must be one of/);
      await bad({ results: [{ ...ok, stepResults: Array.from({ length: 501 }, (_, i) => ({ position: i + 1, status: "Passed" })) }] }, /at most 500/);
      await bad({ results: [{ ...ok, history: [{ comment: "no status" }] }] }, /history\[0\]\.status/);
      await bad({ results: [{ ...ok, history: Array.from({ length: 101 }, () => ({ status: "Passed" })) }] }, /at most 100/);

      // One good row next to one bad row: nothing lands.
      await bad({ run: { tags: ["leak"] }, results: [ok, { testcaseId: caseIds[1], status: "nope" }] }, /status must be one of/);
      const rows = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(rows.map((r: { status: string }) => r.status)).toEqual(["Untested", "Untested"]);
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).tags).toEqual([]);

      // 500 rows is the allowed maximum, and an empty body is a valid no-op.
      const empty = await request.post(importUrl(cycleId), { data: {} });
      expect(await empty.json()).toMatchObject({ applied: 0, unmatched: [], refreshedSnapshots: 0, runFields: [] });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("another account, no session, an unknown run and a deleted run are all refused", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    const asB = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: path.join(__dirname, "../.auth/state-b.json") });
    const anon = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: { cookies: [], origins: [] } });
    try {
      const data = { run: { tags: ["intruder"] } };
      const other = await asB.post(importUrl(cycleId), { data, failOnStatusCode: false });
      expect([400, 401, 403, 404]).toContain(other.status());
      const none = await anon.post(importUrl(cycleId), { data, failOnStatusCode: false });
      expect([400, 401, 403, 404]).toContain(none.status());
      expect((await request.post(importUrl("not-a-uuid"), { data, failOnStatusCode: false })).status()).toBe(404);
      expect((await request.post(importUrl("11111111-1111-4111-8111-111111111111"), { data, failOnStatusCode: false })).status()).toBe(404);
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).tags).toEqual([]);

      await request.delete(`/api/cycles/${cycleId}`);
      expect((await request.post(importUrl(cycleId), { data, failOnStatusCode: false })).status()).toBe(404);
    } finally {
      await cleanUp(request, cycleId, caseIds);
      await asB.dispose();
      await anon.dispose();
    }
  });
});

test.describe("native Run retest — distinct reviewed occurrences", () => {
  async function seed(api: APIRequestContext) {
    const caseResponse = await createTestcaseFixtureResponse(api, `/api/projects/${ctx.projectId}/testcases`, {
      data: { title: `Manual retest ${randomUUID()}`, status: "Approved", preconditions: "A signed-in test operator has one draft order",
        testData: "Disposable order, quantity 1", steps: [{ action: "Submit the draft order once", expected: "Exactly one order is accepted and its identifier is shown" }] }
    });
    expect(caseResponse.status(), await caseResponse.text()).toBe(201);
    const testcase = await caseResponse.json();
    const response = await api.post(`/api/projects/${ctx.projectId}/cycles/from-cases`, {
      data: { name: `Original manual observation ${randomUUID()}`, environment: "synthetic", buildVersion: "build-before", testcaseIds: [testcase.id] }
    });
    expect(response.status(), await response.text()).toBe(201);
    const cycle = await response.json();
    const list = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
    expect(list).toHaveLength(1);
    const executionId = list[0].id as string;
    const result = await api.patch(`/api/cycles/${cycle.id}/executions/${executionId}`, {
      data: { status: "Failed", actualResult: "The synthetic fixture returned two order identifiers" }
    });
    expect(result.ok(), await result.text()).toBeTruthy();
    const created: string[] = [];
    return { cycleId: cycle.id as string, testcaseId: testcase.id as string, executionId, created,
      cleanup: async () => {
        for (const id of created) await api.delete(`/api/cycles/${id}`, { failOnStatusCode: false });
        await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
      }
    };
  }
  async function preview(api: APIRequestContext, cycleId: string, ids: string[]) {
    const response = await api.get(`/api/cycles/${cycleId}/retests/preview`, { params: { executionIds: ids.join(",") } });
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  }
  const intent = (executionId: string, digest: string) => ({ requestKey: randomUUID(), executionIds: [executionId],
    expectedPreviewDigest: digest, name: `Independent retest ${randomUUID()}`, environment: "synthetic", buildVersion: "build-after" });

  test("source-free manual observation, evidence and Bug remain original while a new retest records its own result", async ({ request }) => {
    const f = await seed(request);
    let bugId: string | undefined;
    try {
      const originalBytes = "Original synthetic observation\r\nUnicode: café\r\n";
      const uploaded = await request.post(`/api/cycles/${f.cycleId}/executions/${f.executionId}/attachments`, {
        multipart: filesForm([textFile("original.txt", originalBytes)])
      });
      expect(uploaded.status(), await uploaded.text()).toBe(201);
      const evidence = (await uploaded.json()).list[0];
      const bug = await request.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: { title: `Synthetic duplicate order ${randomUUID()}`, links: [{ testcaseId: f.testcaseId, cycleId: f.cycleId, executionId: f.executionId }] }
      });
      expect(bug.status(), await bug.text()).toBe(201); bugId = (await bug.json()).id;
      const before = await (await request.get(`/api/cycles/${f.cycleId}/executions`)).json();
      const reviewed = await preview(request, f.cycleId, [f.executionId]);
      expect(reviewed.occurrences[0]).toMatchObject({ eligible: true, sourceExecutionId: f.executionId, definitionChanged: false });
      const body = intent(f.executionId, reviewed.previewDigest);
      const response = await request.post(`/api/cycles/${f.cycleId}/retests`, { data: body });
      expect(response.status(), await response.text()).toBe(201);
      const receipt = await response.json(); f.created.push(receipt.cycleId);
      expect(receipt.cycleId).not.toBe(f.cycleId);
      const occurrence = receipt.manifest.occurrences[0];
      expect(occurrence).toMatchObject({ sourceExecutionId: f.executionId, testcaseId: f.testcaseId,
        sourceResult: { status: "Failed", actual_result: "The synthetic fixture returned two order identifiers" } });
      expect(occurrence.sourceEvidence).toEqual(expect.arrayContaining([expect.objectContaining({ id: evidence.id })]));
      expect(occurrence.sourceBugLinks).toEqual(expect.arrayContaining([expect.objectContaining({ bugId })]));
      const fresh = await (await request.get(`/api/cycles/${receipt.cycleId}/executions`)).json();
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({ status: "Untested", executedAt: null, evidenceCount: 0 });
      expect(fresh[0].id).not.toBe(f.executionId);
      expect(fresh[0].actualResult).toBeFalsy();
      expect((await request.patch(`/api/cycles/${receipt.cycleId}/executions/${fresh[0].id}`, {
        data: { status: "Passed", actualResult: "The fixed synthetic fixture returned exactly one order identifier" }
      })).ok()).toBeTruthy();
      expect(await (await request.get(`/api/cycles/${f.cycleId}/executions`)).json()).toEqual(before);
      const downloaded = await request.get(`/api/cycles/${f.cycleId}/executions/${f.executionId}/attachments/${evidence.id}/download`);
      expect(downloaded.status(), await downloaded.text()).toBe(200);
      expect(await downloaded.body()).toEqual(Buffer.from(originalBytes));
      const targetRun = await (await request.get(`/api/cycles/${receipt.cycleId}`)).json();
      expect(targetRun).toMatchObject({ source: "manual", retestSourceCycleId: f.cycleId, buildVersion: "build-after" });
      expect(targetRun.retestManifest).toEqual(receipt.manifest);
      expect((await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).map((row: { id: string }) => row.id)).toContain(receipt.cycleId);
      const model = await request.get(`/api/projects/${ctx.projectId}/model-studio/runs/by-cycle/${receipt.cycleId}`);
      expect(model.status(), await model.text()).toBe(200);
      expect(await model.json()).toEqual({ provenance: null });
    } finally {
      if (bugId) await request.delete(`/api/bugs/${bugId}`, { failOnStatusCode: false });
      await f.cleanup();
    }
  });

  test("native manual retest refuses generic automation replay, result, evidence and close without changing reviewed occurrences", async ({ request }) => {
    const f = await seed(request);
    const project = `/api/projects/${ctx.projectId}`;
    const automation = project + "/automation";
    let extraCaseId: string | undefined;
    let tokenId: string | undefined;
    let machine: APIRequestContext | undefined;
    try {
      const reviewed = await preview(request, f.cycleId, [f.executionId]);
      const response = await request.post(`/api/cycles/${f.cycleId}/retests`, { data: intent(f.executionId, reviewed.previewDigest) });
      expect(response.status()).toBe(201);
      const receipt = await response.json();
      f.created.push(receipt.cycleId);
      const retest = receipt.cycleId as string;
      const originalCaseResponse = await request.get(project + "/testcases/" + f.testcaseId);
      expect(originalCaseResponse.ok()).toBe(true);
      const originalCase = await originalCaseResponse.json();
      const extra = await createTestcaseFixtureResponse(request, project + "/testcases", {
        data: { title: "Unselected approved case " + randomUUID(), status: "Approved" }
      });
      expect(extra.status()).toBe(201);
      const other = await extra.json();
      extraCaseId = other.id;
      const issued = await request.post(project + "/apikeys", {
        data: { name: "Retest admission control " + randomUUID(), scopes: ["read", "write"] }
      });
      expect(issued.ok()).toBe(true);
      const credential = await issued.json();
      tokenId = credential.id;
      machine = await newRequestContext.newContext({ baseURL: env.apiBaseUrl,
        storageState: { cookies: [], origins: [] }, extraHTTPHeaders: { Authorization: "Bearer " + credential.token } });

      // Synthetic collision with the generic automation external-ID namespace.
      // Only this freshly created disposable Run is changed. The ordinary native
      // retest writer does not assign an SDK external ID itself.
      const externalId = "retest-fixture-" + randomUUID();
      exec(`UPDATE cycles SET external_id=${literal(externalId)}
        WHERE project_id=${literal(ctx.projectId)} AND id=${literal(retest)};`);
      const snapshot = async () => {
        const read = async (url: string) => {
          const r = await request.get(url);
          expect(r.ok()).toBe(true);
          return r.json();
        };
        return {
          source: await read("/api/cycles/" + f.cycleId),
          sourceExecutions: await read("/api/cycles/" + f.cycleId + "/executions"),
          destination: await read("/api/cycles/" + retest),
          executions: await read("/api/cycles/" + retest + "/executions"),
          automation: await read(automation + "/runs/" + retest),
          matchingRuns: scalar(`SELECT count(*)::int FROM cycles WHERE project_id=${literal(ctx.projectId)}
            AND external_id=${literal(externalId)} AND deleted_at IS NULL;`)
        };
      };
      const before = await snapshot();
      expect(before.destination).toMatchObject({ source: "manual", retestSourceCycleId: f.cycleId, retestManifest: receipt.manifest });
      expect(before.executions).toHaveLength(1);
      expect(before.executions[0]).toMatchObject({ status: "Untested", evidenceCount: 0, executedAt: null });
      const runPath = automation + "/runs/" + retest;
      for (const caller of [request, machine]) {
        const read = await caller.get(runPath);
        expect(read.status()).toBe(200); // scoped inspection is still allowed
        const writes: Array<() => Promise<import("@playwright/test").APIResponse>> = [
          () => caller.post(automation + "/runs", { data: { name: "SDK replay", externalId, caseIds: [] }, failOnStatusCode: false }),
          () => caller.post(automation + "/runs", { data: { name: "SDK replay", externalId, caseIds: [other.externalId] }, failOnStatusCode: false }),
          () => caller.post(runPath + "/results", { data: { caseId: originalCase.externalId, status: "pass", retryCount: 0 }, failOnStatusCode: false }),
          () => caller.post(runPath + "/results", { data: { caseId: other.externalId, status: "pass", retryCount: 0 }, failOnStatusCode: false }),
          () => caller.post(runPath + "/results/" + originalCase.externalId + "/evidence", {
            multipart: { kind: "log", files: { name: "unreviewed.txt", mimeType: "text/plain", buffer: Buffer.from("Controlled refused evidence") } },
            failOnStatusCode: false
          }),
          () => caller.patch(runPath + "/close", { data: { status: "completed" }, failOnStatusCode: false }),
        ];
        for (const write of writes) {
          const refused = await write();
          expect(refused.status()).toBe(409);
          expect(await refused.json()).toMatchObject({ code: "RETEST_AUTOMATION_REVIEW_REQUIRED" });
          expect(await snapshot()).toEqual(before);
        }
      }
      // Neighboring legitimate use: the reviewed human can still record a
      // separate native observation; the source and its receipt stay intact.
      const saved = await request.patch("/api/cycles/" + retest + "/executions/" + before.executions[0].id, {
        data: { status: "Passed", actualResult: "Controlled manual verification" }
      });
      expect(saved.ok()).toBe(true);
      const after = await snapshot();
      expect(after.executions).toHaveLength(1);
      expect(after.executions[0]).toMatchObject({ id: before.executions[0].id, status: "Passed", actualResult: "Controlled manual verification" });
      expect(after.destination.retestManifest).toEqual(receipt.manifest);
      expect(after.sourceExecutions).toEqual(before.sourceExecutions);
      expect(after.source).toEqual(before.source);
    } finally {
      await machine?.dispose();
      if (tokenId) await request.delete(project + "/apikeys/" + tokenId, { failOnStatusCode: false });
      if (extraCaseId) await request.delete(project + "/testcases/" + extraCaseId, { failOnStatusCode: false });
      await f.cleanup();
    }
  });

  test("concurrent exact retries and readback resolve one committed retest; changed reuse conflicts", async ({ request }) => {
    const f = await seed(request);
    let secondCaseId: string | undefined;
    try {
      secondCaseId = await addCase(request,f.cycleId);
      const original = await (await request.get(`/api/cycles/${f.cycleId}/executions`)).json();
      expect(original).toHaveLength(2);
      const selectedIds = original.map((row: { id: string }) => row.id);
      const reviewed = await preview(request, f.cycleId, selectedIds);
      const body = { ...intent(f.executionId,reviewed.previewDigest), executionIds:selectedIds };
      const responses = await Promise.all([request.post(`/api/cycles/${f.cycleId}/retests`, { data: body }),request.post(`/api/cycles/${f.cycleId}/retests`, { data: { ...body,executionIds:[...selectedIds].reverse() } })]);
      for (const response of responses) expect(response.status(), await response.text()).toBe(201);
      const receipts = await Promise.all(responses.map((response) => response.json())); f.created.push(receipts[0].cycleId);
      expect(receipts[0].cycleId).toBe(receipts[1].cycleId);
      expect(receipts.map((receipt) => receipt.replayed).sort()).toEqual([false,true]);
      const fresh = await (await request.get(`/api/cycles/${receipts[0].cycleId}/executions`)).json();
      expect(fresh).toHaveLength(2);
      expect(receipts[0].manifest.occurrences).toHaveLength(2);
      for (const source of original) {
        const entry = receipts[0].manifest.occurrences.find((row: { sourceExecutionId: string }) => row.sourceExecutionId === source.id);
        expect(entry).toMatchObject({ testcaseId:source.testcaseId,sourceCycleItemId:source.cycleItemId });
        expect(selectedIds).not.toContain(entry.executionId);
        expect(fresh.find((row: { id: string }) => row.id === entry.executionId))
          .toMatchObject({ testcaseId:source.testcaseId,status:"Untested",evidenceCount:0 });
        expect(entry.targetApprovalRevision).toBe(reviewed.occurrences.find((row: { sourceExecutionId: string }) => row.sourceExecutionId === source.id).currentCase.approvalRevision);
      }
      expect(await (await request.get(`/api/cycles/${f.cycleId}/executions`)).json()).toEqual(original);
      const readback = await request.get(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}`);
      expect(readback.status()).toBe(200); expect((await readback.json()).manifest).toEqual(receipts[0].manifest);
      const reconcile = await request.post(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}/cancel`,{data:body});
      expect(reconcile.status(),await reconcile.text()).toBe(201);
      expect(await reconcile.json()).toEqual({...receipts[0],outcome:"created",replayed:true});
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`, { data: { ...body, buildVersion: "unreviewed replacement" }, failOnStatusCode: false })).status()).toBe(409);
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toHaveLength(1);
      const current = await (await request.get(`/api/projects/${ctx.projectId}/testcases/${secondCaseId}`)).json();
      const edited = await request.put(`/api/projects/${ctx.projectId}/testcases/${secondCaseId}`,{data:{title:`Unreviewed selected definition ${randomUUID()}`,expectedRevision:current.editRevision}});
      expect(edited.ok(),await edited.text()).toBeTruthy();
      const invalidated = await preview(request,f.cycleId,selectedIds);
      expect(invalidated.occurrences.map((row: { eligible: boolean }) => row.eligible).sort()).toEqual([false,true]);
      const rejectedKey = randomUUID();
      const rejected = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,requestKey:rejectedKey,expectedPreviewDigest:invalidated.previewDigest},failOnStatusCode:false});
      expect(rejected.status()).toBe(409);
      expect(await rejected.json()).toMatchObject({code:"TESTCASE_APPROVAL_REQUIRED"});
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toHaveLength(1);
      expect((await request.get(`/api/cycles/${f.cycleId}/retests/requests/${rejectedKey}`,{failOnStatusCode:false})).status()).toBe(404);
    } finally {
      await f.cleanup();
      if (secondCaseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${secondCaseId}`,{failOnStatusCode:false});
    }
  });

  test("stale source or definition refuses creation, and a fresh reviewed revision pins the new definition", async ({ request }) => {
    const f = await seed(request);
    try {
      const reviewed = await preview(request, f.cycleId, [f.executionId]);
      const body = intent(f.executionId, reviewed.previewDigest);
      await request.patch(`/api/cycles/${f.cycleId}/executions/${f.executionId}`, { data: { actualResult: "Additional source detail" } });
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`, { data: body, failOnStatusCode: false })).status()).toBe(409);
      const second = await preview(request, f.cycleId, [f.executionId]);
      const current = await (await request.get(`/api/projects/${ctx.projectId}/testcases/${f.testcaseId}`)).json();
      const changedTitle = `Revised expected behavior ${randomUUID()}`;
      const edit = await request.put(`/api/projects/${ctx.projectId}/testcases/${f.testcaseId}`, { data: { title: changedTitle, expectedRevision: current.editRevision } });
      expect(edit.ok(), await edit.text()).toBeTruthy();
      const pending = await preview(request, f.cycleId, [f.executionId]); expect(pending.occurrences[0].eligible).toBe(false);
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`, { data: { ...body,expectedPreviewDigest:pending.previewDigest },failOnStatusCode:false })).status()).toBe(409);
      await approveTestcase(request,ctx.projectId,f.testcaseId);
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`, { data: { ...body,expectedPreviewDigest:second.previewDigest },failOnStatusCode:false })).status()).toBe(409);
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toEqual([]);
      const finalReview = await preview(request,f.cycleId,[f.executionId]); expect(finalReview.occurrences[0].definitionChanged).toBe(true);
      const created = await request.post(`/api/cycles/${f.cycleId}/retests`, { data: { ...body,expectedPreviewDigest:finalReview.previewDigest } });
      expect(created.status(), await created.text()).toBe(201);
      const receipt = await created.json(); f.created.push(receipt.cycleId);
      expect(receipt.manifest.occurrences[0].targetDefinition.case.title).toBe(changedTitle);
      expect(receipt.manifest.occurrences[0].sourceDefinition.case.title).toBe(current.title);
      expect((await (await request.get(`/api/cycles/${f.cycleId}/executions`)).json())[0].title).toBe(current.title);
    } finally { await f.cleanup(); }
  });

  test("a deleted destination remains an unavailable committed receipt and cannot be recreated by an exact retry", async ({ request }) => {
    const f = await seed(request);
    try {
      const reviewed = await preview(request,f.cycleId,[f.executionId]), body = intent(f.executionId,reviewed.previewDigest);
      const created = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:body});
      expect(created.status(),await created.text()).toBe(201);
      const receipt = await created.json(); f.created.push(receipt.cycleId);
      expect((await request.delete(`/api/cycles/${receipt.cycleId}`)).ok()).toBeTruthy();
      const readback = await request.get(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}`);
      expect(readback.status()).toBe(200);
      expect(await readback.json()).toEqual({...receipt,available:false,replayed:true});
      const retried = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:body});
      expect(retried.status(),await retried.text()).toBe(201);
      expect(await retried.json()).toEqual({...receipt,available:false,replayed:true});
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toEqual([]);
    } finally { await f.cleanup(); }
  });

  test("readback and exact retry recover a committed retest after its source is deleted, with no fresh creation or foreign disclosure", async ({ request }) => {
    const f = await seed(request);
    const asB = await newRequestContext.newContext({baseURL:env.apiBaseUrl,storageState:path.join(__dirname,"../.auth/state-b.json")});
    const anon = await newRequestContext.newContext({baseURL:env.apiBaseUrl,storageState:{cookies:[],origins:[]}});
    try {
      const reviewed = await preview(request,f.cycleId,[f.executionId]), body = intent(f.executionId,reviewed.previewDigest);
      const committed = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:body});
      expect(committed.status()).toBe(201);
      // Recover by the retained request key without consuming the original POST's receipt.
      expect((await request.delete(`/api/cycles/${f.cycleId}`)).ok()).toBeTruthy();
      expect((await request.get(`/api/cycles/${f.cycleId}`,{failOnStatusCode:false})).status()).toBe(404);
      const recovered = await request.get(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}`);
      expect(recovered.status(),await recovered.text()).toBe(200);
      const receipt = await recovered.json(); f.created.push(receipt.cycleId);
      expect(receipt).toMatchObject({sourceCycleId:f.cycleId,requestKey:body.requestKey,available:true,replayed:true});
      expect(receipt.manifest.occurrences[0].sourceResult.status).toBe("Failed");
      const retry = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:body});
      expect(retry.status(),await retry.text()).toBe(201); expect(await retry.json()).toEqual(receipt);
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,name:"Different request"},failOnStatusCode:false})).status()).toBe(409);
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,requestKey:randomUUID()},failOnStatusCode:false})).status()).toBe(404);
      for (const [denied,status] of [[asB,404],[anon,400]] as const) {
        for (const response of await Promise.all([
          denied.get(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}`,{failOnStatusCode:false}),
          denied.post(`/api/cycles/${f.cycleId}/retests`,{data:body,failOnStatusCode:false})
        ])) {
          expect(response.status()).toBe(status);
          expect(await response.text()).not.toContain(receipt.cycleId);
        }
      }
      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      expect(runs.filter((row: { retestSourceCycleId?: string }) => row.retestSourceCycleId === f.cycleId)).toHaveLength(1);
    } finally { await asB.dispose(); await anon.dispose(); await f.cleanup(); }
  });

  test("an unresolved stale request is terminally cancelled before a fresh reviewed request creates one Run", async ({ request }) => {
    const f = await seed(request);
    try {
      const reviewed = await preview(request,f.cycleId,[f.executionId]), saved = intent(f.executionId,reviewed.previewDigest);
      // Model a lost request before server receipt: the exact saved body remains, while the
      // source changes. Readback 404 is an unknown outcome, never permission to discard the key.
      const changed = await request.patch(`/api/cycles/${f.cycleId}/executions/${f.executionId}`,{data:{actualResult:"Additional observation before the delayed request arrived"}});
      expect(changed.ok(),await changed.text()).toBeTruthy();
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:saved,failOnStatusCode:false})).status()).toBe(409);
      expect((await request.get(`/api/cycles/${f.cycleId}/retests/requests/${saved.requestKey}`,{failOnStatusCode:false})).status()).toBe(404);
      const cancelUrl = `/api/cycles/${f.cycleId}/retests/requests/${saved.requestKey}/cancel`;
      const cancellation = await request.post(cancelUrl,{data:saved});
      expect(cancellation.status(),await cancellation.text()).toBe(201);
      // Ignore the cancellation body and recover the durable noncommit fact by its original key.
      const recovered = await request.get(`/api/cycles/${f.cycleId}/retests/requests/${saved.requestKey}`);
      expect(recovered.status(),await recovered.text()).toBe(200);
      const terminal = await recovered.json();
      expect(terminal).toMatchObject({outcome:"cancelled",projectId:ctx.projectId,sourceCycleId:f.cycleId,requestKey:saved.requestKey});
      expect(terminal.requestDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(Number.isNaN(Date.parse(terminal.cancelledAt))).toBe(false);
      expect(terminal.cycleId).toBeUndefined();
      expect(await (await request.post(cancelUrl,{data:saved})).json()).toEqual(terminal);
      const late = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:saved,failOnStatusCode:false});
      expect(late.status()).toBe(409);
      expect(await late.json()).toMatchObject({code:"RETEST_REQUEST_CANCELLED",disposition:terminal});
      expect((await request.post(cancelUrl,{data:{...saved,name:"Changed intent"},failOnStatusCode:false})).status()).toBe(409);
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toEqual([]);
      const fresh = await preview(request,f.cycleId,[f.executionId]);
      const created = await request.post(`/api/cycles/${f.cycleId}/retests`,{data:intent(f.executionId,fresh.previewDigest)});
      expect(created.status(),await created.text()).toBe(201);
      const receipt = await created.json(); f.created.push(receipt.cycleId);
      expect(receipt.outcome).toBe("created");
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toHaveLength(1);
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests/requests/${saved.requestKey}`)).json()).toEqual(terminal);
    } finally { await f.cleanup(); }
  });

  test("invalid and cross-run selections fail atomically instead of silently dropping requested occurrences", async ({ request }) => {
    const f = await seed(request), sibling = await seed(request);
    try {
      const reviewed = await preview(request,f.cycleId,[f.executionId]), body = intent(f.executionId,reviewed.previewDigest);
      for (const executionIds of [[],[f.executionId,f.executionId],[f.executionId,"bad-id"]]) {
        expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,executionIds},failOnStatusCode:false})).status()).toBe(400);
      }
      for (const executionIds of [[sibling.executionId],[f.executionId,sibling.executionId],[randomUUID()]]) {
        expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,executionIds},failOnStatusCode:false})).status()).toBe(404);
      }
      expect((await request.post(`/api/cycles/${f.cycleId}/retests`,{data:{...body,name:"   "},failOnStatusCode:false})).status()).toBe(400);
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toEqual([]);
    } finally { await sibling.cleanup(); await f.cleanup(); }
  });

  test("anonymous and foreign accounts cannot preview, create or recover another project's retest", async ({ request }) => {
    const f = await seed(request);
    const asB = await newRequestContext.newContext({baseURL:env.apiBaseUrl,storageState:path.join(__dirname,"../.auth/state-b.json")});
    const anon = await newRequestContext.newContext({baseURL:env.apiBaseUrl,storageState:{cookies:[],origins:[]}});
    try {
      const reviewed = await preview(request,f.cycleId,[f.executionId]), body = intent(f.executionId,reviewed.previewDigest);
      for (const [denied,status] of [[asB,404],[anon,400]] as const) {
        const responses = await Promise.all([
          denied.get(`/api/cycles/${f.cycleId}/retests/preview`,{params:{executionIds:f.executionId},failOnStatusCode:false}),
          denied.post(`/api/cycles/${f.cycleId}/retests`,{data:body,failOnStatusCode:false}),
          denied.post(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}/cancel`,{data:body,failOnStatusCode:false}),
          denied.get(`/api/cycles/${f.cycleId}/retests/requests/${body.requestKey}`,{failOnStatusCode:false}),
          denied.get(`/api/cycles/${f.cycleId}/retests`,{failOnStatusCode:false})
        ]);
        for (const response of responses) expect(response.status()).toBe(status);
      }
      expect(await (await request.get(`/api/cycles/${f.cycleId}/retests`)).json()).toEqual([]);
    } finally { await asB.dispose(); await anon.dispose(); await f.cleanup(); }
  });

  test("sharing the new Run does not publish the source receipt, prior observations or private evidence", async ({ request }) => {
    const f = await seed(request);
    const anon = await newRequestContext.newContext({baseURL:env.apiBaseUrl,storageState:{cookies:[],origins:[]}});
    try {
      const reviewed=await preview(request,f.cycleId,[f.executionId]);
      const created=await request.post(`/api/cycles/${f.cycleId}/retests`,{data:intent(f.executionId,reviewed.previewDigest)});
      expect(created.status(),await created.text()).toBe(201);
      const receipt=await created.json(); f.created.push(receipt.cycleId);
      const share=await request.post(`/api/cycles/${receipt.cycleId}/share`,{data:{enabled:true}});
      expect(share.ok(),await share.text()).toBeTruthy();
      const {shareToken}=await share.json();
      const published=await anon.get(`/api/public/shared-runs/${shareToken}`);
      expect(published.status()).toBe(200);
      const value=await published.json();
      expect(value.retestManifest).toBeUndefined(); expect(value.retestSourceCycleId).toBeUndefined();
      expect(JSON.stringify(value)).not.toContain(f.executionId);
      expect(JSON.stringify(value)).not.toContain("two order identifiers");
    } finally { await anon.dispose(); await f.cleanup(); }
  });
});
