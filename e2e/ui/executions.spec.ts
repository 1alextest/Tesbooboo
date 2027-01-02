import fs from "node:fs";
import path from "node:path";
import { expect, request as pwRequest, test, type Locator, type Page } from "@playwright/test";
import { env } from "../utils/env";
import { createApprovedTestcase } from "../utils/testcase-approval";
import { literal, scalar } from "../utils/psql";

const ctx = JSON.parse(fs.readFileSync(path.join(__dirname, "../.auth/context.json"), "utf-8"));
const STATE_PATH = path.join(__dirname, "../.auth/state.json");

/** The row's inline status select; the run page renders its filter selects above the table. */
function executionStatus(page: Page, title: string): Locator {
  return page.getByRole("row", { name: title }).getByRole("combobox");
}

/** Drawer renders a presentation panel; its testcase heading distinguishes it from the table. */
function executionDrawer(page: Page, title: string): Locator {
  return page.locator('div[role="presentation"] > div[role="presentation"]').filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  });
}

async function setUpCycleWithOneCase(title: string) {
  const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Bug Dialog Cycle ${Date.now()}` } });
  expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
  const cycle = await cycleResponse.json();
  // The inline status <select> only renders when the run's own status is "In Progress"
  // (page.tsx: `const isInProgress = run.status === "In Progress"`) — cycles are created in
  // "Planning" by default (migrations/V9_cycle_status.sql), so this must be set explicitly.
  const testcase = await createApprovedTestcase(api, ctx.projectId, { title });
  const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
  expect(attached.ok(), await attached.text()).toBe(true);
  const started = await api.patch(`/api/cycles/${cycle.id}`, { data: { status: "In Progress" } });
  expect(started.ok(), await started.text()).toBeTruthy();
  await api.dispose();
  return { cycle, testcase };
}

async function cleanUp(cycleId: string, testcaseId: string) {
  const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  try {
    const bugsRes = await api.get(`/api/projects/${ctx.projectId}/bugs`);
    const bugs = await bugsRes.json();
    for (const bug of bugs) {
      if (bug.links?.some((l: { testcaseId: string }) => l.testcaseId === testcaseId)) {
        await api.delete(`/api/bugs/${bug.id}`);
      }
    }
    await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
    await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseId}`, { failOnStatusCode: false });
  } finally {
    await api.dispose();
  }
}

// Independent QA #407 / FR-126 T-463 AC-095. The execution notes are the
// user's observation, not a placeholder or the automation failure message.
test("execution notes are correctly labelled and survive drawer and full-page saves", {
  tag: ["@ui", "@accessibility", "@regression", "@integration", "@data-integrity"],
}, async ({ page }, testInfo) => {
  const { cycle, testcase } = await setUpCycleWithOneCase("UI execution notes " + Date.now());
  const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  try {
    const listPath = "/api/cycles/" + cycle.id + "/executions";
    const initial = await api.get(listPath);
    expect(initial.status(), await initial.text()).toBe(200);
    const rows = await initial.json();
    expect(rows).toHaveLength(1);
    const [execution] = rows;
    expect(execution).toMatchObject({ testcaseId: testcase.id, status: "Untested", assigneeId: null });
    const endpoint = listPath + "/" + execution.id;
    const runPath = "/projects/" + ctx.projectId + "/cycles/" + cycle.id;
    const labelName = "Actual Result / Notes";
    const placeholder = "Describe what actually happened…";
    const rowButton = page.getByRole("button", { name: testcase.title, exact: true });

    async function verifyNotes(scope: Locator, surface: string, value: string) {
      // The placeholder locates the existing functional control even on the failing
      // baseline; the independent label checks remain failures, not fallback passes.
      const notes = scope.getByPlaceholder(placeholder, { exact: true });
      await expect(notes).toBeVisible();
      await expect(notes).toHaveValue(value);
      const label = scope.locator("label").filter({ hasText: /^Actual Result \/ Notes$/ });
      await expect.soft(label, surface + ": one visible label").toHaveCount(1);
      await expect.soft(scope.getByRole("textbox", { name: labelName, exact: true }),
        surface + ": one correctly named textbox").toHaveCount(1, { timeout: 1500 });
      await expect.soft(notes, surface + ": correct accessible name").toHaveAccessibleName(labelName, { timeout: 1500 });
      expect.soft(await notes.evaluate(el => {
        const input = el as HTMLTextAreaElement;
        return input.tagName === "TEXTAREA" && !input.required &&
          Array.from(input.labels ?? []).some(l => l.textContent?.trim() === "Actual Result / Notes");
      }), surface + ": native label association and optional textarea").toBe(true);
      if (await label.count() === 1) {
        await scope.getByRole("button", { name: "Save", exact: true }).focus();
        await label.click();
        await expect.soft(notes, surface + ": clicking label focuses notes").toBeFocused({ timeout: 1500 });
      }
      return notes;
    }

    async function saveAndRead(scope: Locator, value: string, status: string, assigneeId: string | null) {
      const [saved] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === endpoint),
        scope.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      expect(saved.ok(), await saved.text()).toBe(true);
      expect(saved.request().postDataJSON()).toMatchObject({ actualResult: value, status });
      await readBack(value, status, assigneeId);
    }

    async function readBack(value: string, status: string, assigneeId: string | null) {
      const observed = await api.get(listPath);
      expect(observed.status(), await observed.text()).toBe(200);
      const current = await observed.json();
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({ id: execution.id, testcaseId: testcase.id,
        status, assigneeId, actualResult: value });
      // Read the independent stored row, not only the optimistic client or API projection.
      const stored = scalar("SELECT jsonb_build_object('actualResult', e.actual_result, 'status', e.status, 'assigneeId', e.assignee_id)::text " +
        "FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id WHERE e.id = " +
        literal(execution.id) + " AND ci.cycle_id = " + literal(cycle.id) + ";");
      expect(JSON.parse(stored)).toEqual({ actualResult: value, status, assigneeId });
    }

    const first = "Drawer observation: α & <literal>\nSecond line.";
    const second = "Full page observation: β\nDifferent result, same occurrence.";
    await test.step("Open the exact occurrence from the Run; identify the notes and save the first observation", async () => {
      await page.goto(runPath);
      await rowButton.click();
      const drawer = executionDrawer(page, testcase.title);
      const notes = await verifyNotes(drawer, "drawer", execution.actualResult ?? "");
      await testInfo.attach("execution-notes-drawer", { body: await drawer.screenshot(), contentType: "image/png" });
      await notes.fill(first);
      await saveAndRead(drawer, first, "Untested", null);
      await expect(drawer).toBeHidden();
    });
    // An Untested/unassigned fixture cannot detect a silent reset to either default.
    // Keep the original control, then establish a non-default verdict and assignee
    // on the same disposable occurrence before exercising the second notes save.
    const identity = await api.get("/api/auth/me");
    expect(identity.status(), await identity.text()).toBe(200);
    const ownerId = (await identity.json()).userId as string;
    expect(ownerId).toEqual(expect.any(String));
    expect(ownerId).not.toBe("");
    await test.step("Prepare and verify a Passed, assigned occurrence while retaining the first observation", async () => {
      const seeded = await api.patch(endpoint, { data: { status: "Passed", assigneeId: ownerId, actualResult: first } });
      expect(seeded.ok(), await seeded.text()).toBe(true);
      await readBack(first, "Passed", ownerId);
    });
    await test.step("Reopen the assigned Passed occurrence and follow its full-page link; preserve the first observation and save a distinct second one", async () => {
      await page.reload();
      await rowButton.click();
      const drawer = executionDrawer(page, testcase.title);
      await expect(drawer.getByPlaceholder(placeholder, { exact: true })).toHaveValue(first);
      await drawer.getByRole("link", { name: "Open full page", exact: true }).click();
      await expect(page.getByRole("heading", { name: testcase.title, exact: true })).toBeVisible();
      const form = page.locator("form").filter({ has: page.getByPlaceholder(placeholder, { exact: true }) });
      const notes = await verifyNotes(form, "full page", first);
      await testInfo.attach("execution-notes-full-page", { body: await form.screenshot(), contentType: "image/png" });
      await notes.fill(second);
      await saveAndRead(form, second, "Passed", ownerId);
      await expect(rowButton).toBeVisible();
    });
    await test.step("Reload the Run and reopen the same result in both surfaces", async () => {
      await page.reload();
      await rowButton.click();
      const drawer = executionDrawer(page, testcase.title);
      await expect(drawer.getByPlaceholder(placeholder, { exact: true })).toHaveValue(second);
      await drawer.getByRole("link", { name: "Open full page", exact: true }).click();
      await expect(page.getByPlaceholder(placeholder, { exact: true })).toHaveValue(second);
      await readBack(second, "Passed", ownerId);
    });
  } finally {
    await api.dispose();
    await cleanUp(cycle.id, testcase.id);
  }
});


for (const surface of ["drawer", "full page"] as const) {
  test("execution instructions disclose partial snapshots and recover in the " + surface, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase("Instruction integrity " + surface + " " + Date.now());
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const endpoint = "/api/cycles/" + cycle.id + "/executions";
      const response = await api.get(endpoint);
      expect(response.ok(), await response.text()).toBeTruthy();
      const rows = await response.json();
      expect(rows).toHaveLength(1);
      const execution = rows[0];
      expect(execution.testcaseId).toBe(testcase.id);
      let damaged = true, reads = 0, writes = 0;
      await page.route("**" + endpoint + "**", async route => {
        if (route.request().method() === "PATCH") writes++;
        if (route.request().method() !== "GET" || new URL(route.request().url()).pathname !== endpoint) return route.continue();
        reads++;
        const steps = [
          { action: "Open record", expected: "Record visible" },
          damaged ? null : { action: "Check record", expected: "Record checked" },
          { action: "Verify result", expected: "Correct result" },
        ];
        await route.fulfill({ status: 200, json: [{ ...execution, steps }] });
      });
      const runPath = "/projects/" + ctx.projectId + "/cycles/" + cycle.id;
      const url = surface === "drawer" ? runPath : runPath + "/execute/" + execution.id;
      const warning = "Some test instructions are unavailable. Review the test case before recording a result.";
      async function open() {
        await page.goto(url);
        if (surface === "drawer") await page.getByRole("button", { name: testcase.title, exact: true }).click();
      }
      await open();
      await expect(page.getByText(warning, { exact: true })).toBeVisible();
      await expect(page.getByText("1. Open record", { exact: true })).toBeVisible();
      await expect(page.getByText("3. Verify result", { exact: true })).toBeVisible();
      await expect(page.getByText("2. Check record", { exact: true })).toHaveCount(0);
      await expect(page.getByText("No additional test case details were captured for this execution.", { exact: true })).toHaveCount(0);
      await expect(page.getByPlaceholder("Describe what actually happened…", { exact: true })).toBeVisible();
      damaged = false;
      await open();
      await expect(page.getByText("2. Check record", { exact: true })).toBeVisible();
      await expect(page.getByText(warning, { exact: true })).toHaveCount(0);
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(writes).toBe(0);
      const current = await api.get(endpoint);
      expect(current.ok(), await current.text()).toBeTruthy();
      expect(await current.json()).toEqual(rows);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });
}

test("full-page execution admits one save, preserves the draft after refusal and allows a deliberate retry", async ({ page }) => {
  const { cycle, testcase } = await setUpCycleWithOneCase("Save admission " + Date.now());
  const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let refused = true, writes = 0;
  try {
    const listPath = "/api/cycles/" + cycle.id + "/executions";
    const beforeResponse = await api.get(listPath);
    expect(beforeResponse.ok(), await beforeResponse.text()).toBeTruthy();
    const before = await beforeResponse.json();
    expect(before).toHaveLength(1);
    const execution = before[0];
    expect(execution.testcaseId).toBe(testcase.id);
    await page.route("**" + listPath + "/" + execution.id, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      writes++;
      if (!refused) return route.continue();
      await gate;
      await route.fulfill({ status: 500, json: { error: "fixture save refused" } });
    });
    const runPath = "/projects/" + ctx.projectId + "/cycles/" + cycle.id;
    await page.goto(runPath + "/execute/" + execution.id);
    const notes = page.getByPlaceholder("Describe what actually happened…", { exact: true });
    const form = page.locator("form").filter({ has: notes });
    const observation = "Retain this observation after a refused save";
    await notes.fill(observation);
    await form.getByRole("button", { name: "Passed", exact: true }).click();
    // Synchronous duplicate submission probes the handler, not only the disabled button.
    await form.evaluate((node: HTMLFormElement) => { node.requestSubmit(); node.requestSubmit(); });
    await expect.poll(() => writes).toBe(1);
    await expect(form.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
    await expect(notes).toBeDisabled();
    await expect(form.getByRole("button", { name: "Passed", exact: true })).toBeDisabled();
    await expect(form.getByRole("combobox", { name: "Assigned to" })).toBeDisabled();
    release();
    await expect(form.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(notes).toHaveValue(observation);
    await expect(notes).toBeEnabled();
    await expect(form.getByRole("button", { name: "Passed", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(writes).toBe(1);
    const unchanged = await api.get(listPath);
    expect(unchanged.ok(), await unchanged.text()).toBeTruthy();
    expect(await unchanged.json()).toEqual(before);
    refused = false;
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: testcase.title, exact: true })).toBeVisible();
    const saved = await api.get(listPath);
    expect(saved.ok(), await saved.text()).toBeTruthy();
    const current = (await saved.json()).find((row: { id: string }) => row.id === execution.id);
    expect(current).toMatchObject({ id: execution.id, testcaseId: testcase.id, status: "Passed", actualResult: observation });
    expect(writes).toBe(2);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await api.dispose();
    await cleanUp(cycle.id, testcase.id);
  }
});

for (const reopen of [false, true]) {
  test(`drawer save completion preserves ${reopen ? "a reopened occurrence" : "a newer occurrence's draft"}`, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase("Drawer save continuity A " + Date.now());
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    let second: { id: string; title: string } | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    try {
      if (!reopen) {
        const created = await createApprovedTestcase(api, ctx.projectId, { title: "Drawer save continuity B " + Date.now() });
        expect(typeof created.id).toBe("string");
        expect(typeof created.title).toBe("string");
        second = { id: created.id, title: created.title };
        const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [second.id] } });
        expect(attached.ok(), await attached.text()).toBeTruthy();
      }
      const listPath = "/api/cycles/" + cycle.id + "/executions";
      const beforeResponse = await api.get(listPath);
      expect(beforeResponse.ok(), await beforeResponse.text()).toBeTruthy();
      const before = await beforeResponse.json();
      const execution = before.find((row: { testcaseId: string }) => row.testcaseId === testcase.id);
      expect(execution).toBeTruthy();
      const endpoint = listPath + "/" + execution.id;
      await page.route("**" + endpoint, async route => {
        if (route.request().method() !== "PATCH") return route.continue();
        writes++;
        await gate;
        await route.continue();
      });
      await page.goto("/projects/" + ctx.projectId + "/cycles/" + cycle.id);
      await page.getByRole("button", { name: testcase.title, exact: true }).click();
      const first = executionDrawer(page, testcase.title);
      const submitted = "First occurrence submitted result";
      await first.getByPlaceholder("Describe what actually happened…").fill(submitted);
      await first.getByRole("button", { name: "Failed", exact: true }).click();
      await first.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(() => writes).toBe(1);
      await expect(first.getByPlaceholder("Describe what actually happened…")).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(first).toBeHidden();
      const target = second ?? testcase;
      await page.getByRole("button", { name: target.title, exact: true }).click();
      const current = executionDrawer(page, target.title);
      const notes = current.getByPlaceholder("Describe what actually happened…");
      const laterDraft = "Newer occurrence unsaved observation";
      if (reopen) {
        await expect(notes).toBeDisabled();
      } else {
        await expect(notes).toBeEnabled();
        await notes.fill(laterDraft);
        await current.getByRole("button", { name: "Blocked", exact: true }).click();
      }
      const response = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "PATCH");
      release();
      expect((await response).ok()).toBeTruthy();
      await expect(executionStatus(page, testcase.title)).toHaveValue("Failed");
      await expect(current).toBeVisible();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();
      await expect(notes).toHaveValue(reopen ? submitted : laterDraft);
      await expect(notes).toBeEnabled();
      await expect(current.getByRole("button", { name: reopen ? "Failed" : "Blocked", exact: true })).toHaveAttribute("aria-pressed", "true");
      const persisted = await api.get(listPath);
      expect(persisted.ok(), await persisted.text()).toBeTruthy();
      const saved = await persisted.json();
      expect(saved.find((row: { id: string }) => row.id === execution.id)).toMatchObject({ id: execution.id, status: "Failed", actualResult: submitted });
      if (second) {
        expect(saved.find((row: { testcaseId: string }) => row.testcaseId === second!.id)).toEqual(before.find((row: { testcaseId: string }) => row.testcaseId === second!.id));
      }
      expect(writes).toBe(1);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
      if (second) await cleanUp(cycle.id, second.id);
    }
  });
}

test.describe("auto bug-filing on Failed", () => {
  test("marking an execution Failed opens the bug dialog, and filing creates a linked bug", { tag: '@tesbo.testId("TES-TC-667")' }, async ({
    page,
  }) => {
    const title = `UI Bug Dialog Test Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await executionStatus(page, title).selectOption("Failed");

      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      const titleInput = page.getByPlaceholder("Brief summary of the bug…");
      await expect(titleInput).toHaveValue(`Failed: ${title}`);

      // Severity opens on "Not selected" rather than a preselected value nobody chose.
      const severitySelect = page.getByRole("combobox", { name: "Severity" });
      await expect(severitySelect).toHaveValue("");
      await severitySelect.selectOption("Critical");

      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugsRes = await api.get(`/api/projects/${ctx.projectId}/bugs`);
        const bugs = await bugsRes.json();
        const filedBug = bugs.find((b: { title: string }) => b.title === `Failed: ${title}`);
        expect(filedBug).toBeTruthy();
        expect(filedBug.severity).toBe("Critical");
        expect(filedBug.links.some((l: { testcaseId: string; cycleId: string }) =>
          l.testcaseId === testcase.id && l.cycleId === cycle.id,
        )).toBeTruthy();
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("the severity dropdown offers Not selected plus the four valid values, resets, and is not required", { tag: '@tesbo.testId("TES-TC-1333")' }, async ({
    page,
  }) => {
    const stamp = Date.now();
    const titleA = `UI Bug Severity Reset A ${stamp}`;
    const titleB = `UI Bug Severity Reset B ${stamp}`;
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Bug Severity Reset Cycle ${stamp}` } });
    expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
    const cycle = await cycleResponse.json();
    const testcaseA = await createApprovedTestcase(api, ctx.projectId, { title: titleA });
    const testcaseB = await createApprovedTestcase(api, ctx.projectId, { title: titleB });
    const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcaseA.id, testcaseB.id] } });
    expect(attached.ok(), await attached.text()).toBeTruthy();
    const started = await api.patch(`/api/cycles/${cycle.id}`, { data: { status: "In Progress" } });
    expect(started.ok(), await started.text()).toBeTruthy();
    await api.dispose();

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);

      // Fail the first case, pick a non-default severity, and skip — the dialog must not carry
      // that choice over into the next execution's report.
      await executionStatus(page, titleA).selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      const severitySelect = page.getByRole("combobox", { name: "Severity" });

      // Optional dropdown: "Not selected", then exactly the four backend-accepted values.
      const optionValues = await severitySelect.locator("option").allTextContents();
      expect(optionValues).toEqual(["Not selected", "Critical", "High", "Medium", "Low"]);

      await severitySelect.selectOption("Low");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // Fail the second case — its dialog must reset to Not selected, not inherit "Low". Severity is not
      // required, so File Bug works without picking one.
      await executionStatus(page, titleB).selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Severity" })).toHaveValue("");
      await expect(page.getByRole("button", { name: "Report Bug", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const verifyApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugsRes = await verifyApi.get(`/api/projects/${ctx.projectId}/bugs`);
        const bugs = await bugsRes.json();
        const filedBug = bugs.find((b: { title: string }) => b.title === `Failed: ${titleB}`);
        expect(filedBug).toBeTruthy();
        // Left unselected, so it is stored as not selected (V130), the same as priority.
        expect(filedBug.severity).toBeNull();
        expect(filedBug.priority ?? null).toBeNull();
      } finally {
        await verifyApi.dispose();
      }
    } finally {
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugsRes = await cleanupApi.get(`/api/projects/${ctx.projectId}/bugs`);
        const bugs = await bugsRes.json();
        for (const bug of bugs) {
          if (bug.links?.some((l: { testcaseId: string }) => l.testcaseId === testcaseA.id || l.testcaseId === testcaseB.id)) {
            await cleanupApi.delete(`/api/bugs/${bug.id}`, { failOnStatusCode: false });
          }
        }
        await cleanupApi.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await cleanupApi.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
        await cleanupApi.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
      } finally {
        await cleanupApi.dispose();
      }
    }
  });

  test("skipping the dialog leaves the execution Failed with no bug filed", { tag: '@tesbo.testId("TES-TC-668")' }, async ({ page }) => {
    const title = `UI Bug Dialog Declined Test Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await executionStatus(page, title).selectOption("Failed");

      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugsRes = await api.get(`/api/projects/${ctx.projectId}/bugs`);
        const bugs = await bugsRes.json();
        expect(bugs.some((b: { title: string }) => b.title === `Failed: ${title}`)).toBeFalsy();

        const executionsRes = await api.get(`/api/cycles/${cycle.id}/executions`);
        const executions = await executionsRes.json();
        expect(executions[0].status).toBe("Failed");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Root-cause regression for "duplicate bug records created when saving a bug with more than 10
   * attachments": createBug() succeeded, the attachments request that followed it failed (originally
   * because more than ten files hit the server's per-request cap in one shot; here forced directly so
   * the test doesn't depend on file-count timing), and the dialog stayed open with no error shown at
   * all (handleBugSubmit had no catch block) — inviting a retry that called createBug() again and
   * produced a duplicate. LogBugDialog.tsx now shows the failure and remembers the bug id from the
   * failed attempt, so File Bug clicked again resumes the upload instead of filing a second bug.
   */
  test("a retry after a failed attachment upload does not create a duplicate bug", async ({ page }) => {
    const title = `UI Bug Dialog Duplicate Guard ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    let attempt = 0;
    await page.route("**/bugs/*/attachments", (route) => {
      attempt += 1;
      // The first attachment request fails; the retry's requests go through for real.
      if (attempt === 1) {
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Simulated upload failure" }),
        });
      }
      return route.continue();
    });

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await executionStatus(page, title).selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      // Ten: the most a bug takes (it used to be twelve, before a bug was capped at ten files).
      await page.locator('input[type="file"]').setInputFiles(
        Array.from({ length: 10 }, (_, i) => ({
          name: `evidence-${i}.png`,
          mimeType: "image/png",
          buffer: Buffer.from(`file contents ${i}`),
        })),
      );

      const submit = page.getByRole("button", { name: "Report Bug", exact: true });
      await submit.click();
      await expect(page.getByTestId("log-bug-error")).toBeVisible();
      // The dialog stays open with the same staged files — exactly what invited the original defect.
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await submit.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const matches = bugs.filter((b: { title: string }) => b.title === `Failed: ${title}`);
        expect(matches, "the retry must reuse the bug from the failed attempt, not create a second one").toHaveLength(1);

        const bug = await (await api.get(`/api/bugs/${matches[0].id}`)).json();
        expect(bug.attachments, "the retry must still deliver every staged file").toHaveLength(10);
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Regression: "Yes, link existing" -> search and pick a real Jira/Linear ticket used to be a
   * dead end. The dialog echoed the picked ticket back as a chip ("PROJ-123 — summary"), but
   * handleBugSubmit() never read it — it always sent integrationIssueKey: null, silently
   * discarding the exact ticket the user just searched for and selected.
   */
  test("linking an already-logged Jira ticket carries its real key/url into the created bug", async ({ page }) => {
    const title = `UI Bug Jira Link ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: false } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) =>
      route.fulfill({
        json: {
          list: [
            { provider: "JIRA", key: "PROJ-4242", summary: "Login button does nothing", status: "Open", url: "https://e2e.atlassian.net/browse/PROJ-4242" },
          ],
        },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      // Scoped to the row, not page.getByRole("combobox").first() — the page's own "Filter by
      // priority" combobox sits above the table and is always first in DOM order, so an
      // unscoped .first() silently grabs that instead of this row's status <select>.
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      // exact: true — "Jira ticket" is otherwise a substring match of "Search Jira tickets…" too.
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();

      // Linking a real ticket needs nothing else — the ticket already carries its own title,
      // description and status, so the new-bug-only fields must not appear alongside it.
      await expect(page.getByText("Bug Title", { exact: true })).toBeHidden();
      await expect(page.getByText("Description", { exact: true })).toBeHidden();
      await expect(page.getByLabel("Severity")).toBeHidden();
      await expect(page.getByLabel("Bug priority")).toBeHidden();
      await expect(page.getByText("Evidence", { exact: true })).toBeHidden();

      await page.getByRole("button", { name: "Search Jira tickets…" }).click();

      // The picker is multi-select (checkbox rows + a confirm step), same pattern as the Tesbo
      // existing-bug picker -- picking one ticket here exercises that control's single-pick path.
      await expect(page.getByRole("heading", { name: "Link Jira tickets" })).toBeVisible();
      const picker = page.getByTestId("issue-picker");
      await picker.locator("label", { hasText: "PROJ-4242 — Login button does nothing" }).click();
      await picker.getByRole("button", { name: "Add Selected (1)" }).click();

      await expect(page.getByText("PROJ-4242 — Login button does nothing")).toBeVisible();
      await page.getByRole("button", { name: "Link Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const filedBug = bugs.find((b: { title: string }) => b.title === "Login button does nothing");
        expect(filedBug, "the bug must persist the selected Jira summary, not the testcase default").toBeTruthy();
        expect(filedBug.integrationProvider).toBe("JIRA");
        expect(filedBug.integrationIssueKey).toBe("PROJ-4242");
        expect(filedBug.externalUrl).toBe("https://e2e.atlassian.net/browse/PROJ-4242");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * The OTHER path into Jira/Linear from this same dialog: "No, log a new one" -> "I'll log it in
   * my task management system myself" -> Jira/Linear used to be a plain URL text box with no
   * search, and handleBugSubmit() always sent integrationIssueKey: null regardless of what was
   * typed there. This applies the same searchable-picker fix already covered for Edit/Create Bug
   * (e2e/ui/bugs.spec.ts) to the run drawer's Log Bug modal's self-logged fields.
   */
  test("the self-logged Jira system in Log Bug offers a searchable picker, and requires a pick before saving", async ({ page }) => {
    const title = `UI Log Bug Self Jira ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) => route.fulfill({ json: { connected: true } }));
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) => route.fulfill({ json: { connected: false } }));
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) =>
      route.fulfill({
        json: { list: [{ provider: "JIRA", key: "SELF-1", summary: "Self logged pick", status: "Open", url: "https://e2e.atlassian.net/browse/SELF-1" }] },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "No, log a new one" }).click();
      await page.getByRole("button", { name: /log it in my task management system myself/i }).click();

      // Jira is already the active system (connected, Linear isn't) — the field must be the
      // picker, not the plain URL box.
      await expect(page.getByPlaceholder("https://example.com/browse/BUG-123")).toBeHidden();
      await expect(page.getByText("No issue selected.", { exact: true })).toBeVisible();

      const submit = page.getByRole("button", { name: "Report Bug", exact: true });
      await expect(submit).toBeDisabled();
      await expect(page.getByText("Select a Jira ticket before saving.", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Select issue" }).click();
      await expect(page.getByRole("heading", { name: "Select Jira ticket" })).toBeVisible();
      const picker = page.getByTestId("issue-picker");
      await picker.locator("label", { hasText: "Self logged pick" }).click();
      await picker.getByRole("button", { name: "Select" }).click();

      await expect(page.getByText("Select a Jira ticket before saving.", { exact: true })).toHaveCount(0);
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const filedBug = bugs.find((b: { title: string }) => b.title === `Failed: ${title}`);
        expect(filedBug, "the bug filed against this execution").toBeTruthy();
        expect(filedBug.integrationProvider).toBe("JIRA");
        expect(filedBug.integrationIssueKey).toBe("SELF-1");
        expect(filedBug.externalUrl).toBe("https://e2e.atlassian.net/browse/SELF-1");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Regression: IssuePickerModal used to own its own Jira/Linear toggle and default to whichever
   * tracker connected first (Jira), ignoring the tracker the user had just picked on the Report a
   * Bug form ("Jira ticket" vs "Linear ticket"). With both trackers connected, choosing "Linear
   * ticket" and opening the search still searched — and could be switched back to — Jira. The picker
   * must now be locked to the provider already chosen, with no toggle back to the other one, and
   * "File Bug" must stay disabled until a ticket has actually been picked.
   */
  test("choosing Linear ticket only ever searches Linear, even with Jira also connected", async ({ page }) => {
    const title = `UI Bug Linear Link ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    let jiraSearched = false;
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) => {
      jiraSearched = true;
      return route.fulfill({ json: { list: [] } });
    });
    await page.route(`**/api/projects/${ctx.projectId}/linear/search-issues**`, (route) =>
      route.fulfill({
        json: {
          list: [
            { provider: "LINEAR", key: "ENG-77", summary: "Dropdown closes on scroll", status: "Todo", url: "https://linear.app/e2e/issue/ENG-77" },
          ],
        },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      // exact: true — "Linear ticket" is otherwise a substring match of "Search Linear tickets…" too.
      await page.getByRole("button", { name: "Linear ticket", exact: true }).click();

      // Same new-bug-only fields must stay hidden for the Linear branch too.
      await expect(page.getByText("Bug Title", { exact: true })).toBeHidden();
      await expect(page.getByText("Evidence", { exact: true })).toBeHidden();

      const linkBtn = page.getByRole("button", { name: "Link Bug", exact: true });
      await expect(linkBtn, "must not be linkable before a ticket is picked").toBeDisabled();

      await page.getByRole("button", { name: "Search Linear tickets…" }).click();

      await expect(page.getByRole("heading", { name: "Link Linear tickets" })).toBeVisible();
      // No toggle back to Jira must exist — the choice already made on the Report a Bug form is final.
      await expect(page.getByRole("button", { name: "Jira", exact: true })).toBeHidden();
      const picker = page.getByTestId("issue-picker");
      const resultRow = picker.locator("label", { hasText: "ENG-77 — Dropdown closes on scroll" });
      await expect(resultRow).toBeVisible();
      await resultRow.click();
      expect(jiraSearched, "picking Linear must never hit the Jira search endpoint").toBe(false);
      await picker.getByRole("button", { name: "Add Selected (1)" }).click();

      await expect(page.getByText("ENG-77 — Dropdown closes on scroll")).toBeVisible();
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const filedBug = bugs.find((b: { title: string }) => b.title === "Dropdown closes on scroll");
        expect(filedBug, "the bug must persist the selected Linear summary, not the testcase default").toBeTruthy();
        expect(filedBug.integrationProvider).toBe("LINEAR");
        expect(filedBug.integrationIssueKey).toBe("ENG-77");
        expect(filedBug.externalUrl).toBe("https://linear.app/e2e/issue/ENG-77");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Multi-select generalized from the Tesbo existing-bug picker to Jira: picking several tickets
   * at once must create one bug per ticket (each carrying its own real key/url/provider) and link
   * every one of them to this execution, none dropped and none duplicated.
   */
  test("selecting multiple Jira tickets links every one of them as its own bug", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Jira Multi Link ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: false } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) =>
      route.fulfill({
        json: {
          list: [
            { provider: "JIRA", key: `PROJ-${stamp}A`, summary: "First ticket", status: "Open", url: `https://e2e.atlassian.net/browse/PROJ-${stamp}A` },
            { provider: "JIRA", key: `PROJ-${stamp}B`, summary: "Second ticket", status: "Open", url: `https://e2e.atlassian.net/browse/PROJ-${stamp}B` },
          ],
        },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Jira tickets…" }).click();

      const picker = page.getByTestId("issue-picker");
      await expect(page.getByRole("heading", { name: "Link Jira tickets" })).toBeVisible();
      await picker.locator("label", { hasText: "First ticket" }).click();
      await picker.locator("label", { hasText: "Second ticket" }).click();
      await picker.getByRole("button", { name: "Add Selected (2)" }).click();

      await expect(page.getByText("First ticket", { exact: false })).toBeVisible();
      await expect(page.getByText("Second ticket", { exact: false })).toBeVisible();

      const linkBtn = page.getByRole("button", { name: "Link 2 Bugs", exact: true });
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const linkedToThisCase = bugs.filter((b: { links: Array<{ testcaseId: string }> }) =>
          b.links.some((l) => l.testcaseId === testcase.id),
        );
        expect(linkedToThisCase, "one bug per selected ticket, none duplicated").toHaveLength(2);
        const keys = linkedToThisCase.map((b: { integrationIssueKey: string }) => b.integrationIssueKey).sort();
        expect(keys).toEqual([`PROJ-${stamp}A`, `PROJ-${stamp}B`]);
        for (const bug of linkedToThisCase) {
          expect(bug.integrationProvider).toBe("JIRA");
        }
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * A ticket already carried by a bug linked to this exact testcase+cycle must not be offered
   * again in the picker -- the duplicate-prevention guard generalized from the Tesbo picker.
   */
  test("a Jira ticket already linked to this testcase is not offered again in the picker", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Jira Dup Guard ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    await api.post(`/api/projects/${ctx.projectId}/bugs`, {
      data: {
        title: `Already-linked Jira bug ${stamp}`,
        severity: "Medium",
        integrationProvider: "JIRA",
        integrationIssueKey: `PROJ-${stamp}ALREADY`,
        links: [{ testcaseId: testcase.id, cycleId: cycle.id }],
      },
    });
    await api.dispose();

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: false } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) =>
      route.fulfill({
        json: {
          list: [
            { provider: "JIRA", key: `PROJ-${stamp}ALREADY`, summary: "Already linked ticket", status: "Open", url: "https://e2e.atlassian.net/browse/x" },
            { provider: "JIRA", key: `PROJ-${stamp}NEW`, summary: "Not yet linked ticket", status: "Open", url: "https://e2e.atlassian.net/browse/y" },
          ],
        },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Jira tickets…" }).click();

      const picker = page.getByTestId("issue-picker");
      await expect(page.getByRole("heading", { name: "Link Jira tickets" })).toBeVisible();
      await expect(picker.getByRole("checkbox", { name: `PROJ-${stamp}ALREADY — Already linked ticket Open`, exact: true })).toHaveCount(0);
      await expect(picker.getByRole("checkbox", { name: `PROJ-${stamp}NEW — Not yet linked ticket Open`, exact: true })).toBeVisible();
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Same multi-select generalization exercised for Linear -- IssuePickerModal is shared between
   * both providers, so this confirms the Linear branch got it too, not just Jira.
   */
  test("selecting multiple Linear tickets links every one of them as its own bug", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Linear Multi Link ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: false } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/search-issues**`, (route) =>
      route.fulfill({
        json: {
          list: [
            { provider: "LINEAR", key: `ENG-${stamp}A`, summary: "First linear ticket", status: "Todo", url: `https://linear.app/e2e/issue/ENG-${stamp}A` },
            { provider: "LINEAR", key: `ENG-${stamp}B`, summary: "Second linear ticket", status: "Todo", url: `https://linear.app/e2e/issue/ENG-${stamp}B` },
          ],
        },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Linear ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Linear tickets…" }).click();

      const picker = page.getByTestId("issue-picker");
      await expect(page.getByRole("heading", { name: "Link Linear tickets" })).toBeVisible();
      await picker.locator("label", { hasText: "First linear ticket" }).click();
      await picker.locator("label", { hasText: "Second linear ticket" }).click();
      await picker.getByRole("button", { name: "Add Selected (2)" }).click();

      await expect(page.getByText("First linear ticket", { exact: false })).toBeVisible();
      await expect(page.getByText("Second linear ticket", { exact: false })).toBeVisible();

      const linkBtn = page.getByRole("button", { name: "Link 2 Bugs", exact: true });
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const linkedToThisCase = bugs.filter((b: { links: Array<{ testcaseId: string }> }) =>
          b.links.some((l) => l.testcaseId === testcase.id),
        );
        expect(linkedToThisCase, "one bug per selected ticket, none duplicated").toHaveLength(2);
        const keys = linkedToThisCase.map((b: { integrationIssueKey: string }) => b.integrationIssueKey).sort();
        expect(keys).toEqual([`ENG-${stamp}A`, `ENG-${stamp}B`]);
        expect(linkedToThisCase.map((b: { title: string }) => b.title).sort()).toEqual(["First linear ticket", "Second linear ticket"]);
        for (const bug of linkedToThisCase) {
          expect(bug.integrationProvider).toBe("LINEAR");
        }
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * "Yes, link existing" -> "Existing Tesbo bug" had no coverage at all before this change (only
   * the Jira/Linear branches above did) and only ever supported picking one bug. This is the
   * single-bug baseline: picking one already-existing Tesbo bug and confirming must link it to
   * this execution, and must not create a brand-new bug the way "No, log a new one" would.
   */
  test("choosing a single existing Tesbo bug links it to the execution instead of creating a new one", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Tesbo Single Link ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const existingBug = await (
      await api.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: { title: `Pre-existing Tesbo Bug ${stamp}`, severity: "High", links: [] },
      })
    ).json();
    await api.dispose();

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();

      const picker = page.getByTestId("existing-bug-picker");
      await expect(page.getByRole("heading", { name: "Link existing bugs" })).toBeVisible();
      await picker.locator("label", { hasText: existingBug.title }).click();
      await picker.getByRole("button", { name: "Add Selected (1)" }).click();

      // Confirming closes the picker and echoes the pick back as a chip on the Report a Bug modal.
      await expect(page.getByRole("heading", { name: "Link existing bugs" })).toBeHidden();
      await expect(page.getByText(existingBug.title, { exact: true })).toBeVisible();

      const linkBtn = page.getByRole("button", { name: "Link Bug", exact: true });
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const verifyApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bug = await (await verifyApi.get(`/api/bugs/${existingBug.id}`)).json();
        expect(
          bug.links.some((l: { testcaseId: string; executionId: string | null }) => l.testcaseId === testcase.id && l.executionId),
        ).toBeTruthy();

        const bugs = await (await verifyApi.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        expect(bugs.filter((b: { title: string }) => b.title === `Failed: ${title}`)).toHaveLength(0);
      } finally {
        await verifyApi.dispose();
      }
    } finally {
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      await cleanupApi.delete(`/api/bugs/${existingBug.id}`, { failOnStatusCode: false });
      await cleanupApi.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Multi-select for the "Existing Tesbo bug" picker (this change). Covers, in one flow: several
   * bugs stay visibly checked at once, re-opening the picker to add another keeps prior picks
   * checked, clicking an already-checked bug again deselects it, confirming replaces the picker's
   * working set (not merges it) so a deselected bug never reaches the "Link Bug" step, a bug
   * already linked to this exact execution is not offered again (duplicate-link guard), and none
   * of this disturbs a different bug's pre-existing link.
   */
  test("selecting multiple existing Tesbo bugs links every one, without duplicating or replacing", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Tesbo Multi Link ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const [bugA, bugB, bugC, bugD] = await Promise.all(
      ["A", "B", "C", "D"].map((letter) =>
        api
          .post(`/api/projects/${ctx.projectId}/bugs`, {
            data: { title: `UI Bug Tesbo Multi ${letter} ${stamp}`, severity: "Medium", links: [] },
          })
          .then((r) => r.json()),
      ),
    );
    // Bug D is already linked to this exact testcase before the picker ever opens -- the picker
    // must exclude it (nothing to select twice) and its link must survive the whole flow untouched.
    await api.post(`/api/bugs/${bugD.id}/links`, { data: { testcaseId: testcase.id, cycleId: cycle.id } });
    await api.dispose();

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();

      const picker = page.getByTestId("existing-bug-picker");
      await expect(page.getByRole("heading", { name: "Link existing bugs" })).toBeVisible();
      await expect(picker.getByText(bugD.title, { exact: true })).toBeHidden();

      const rowA = picker.locator("label", { hasText: bugA.title });
      const rowB = picker.locator("label", { hasText: bugB.title });
      const rowC = picker.locator("label", { hasText: bugC.title });

      await rowA.click();
      await rowB.click();
      // Selecting B must not have unchecked or hidden A -- both stay visibly checked together.
      await expect(rowA.locator('input[type="checkbox"]')).toBeChecked();
      await expect(rowB.locator('input[type="checkbox"]')).toBeChecked();

      await picker.getByRole("button", { name: "Add Selected (2)" }).click();
      await expect(page.getByText(bugA.title, { exact: true })).toBeVisible();
      await expect(page.getByText(bugB.title, { exact: true })).toBeVisible();

      // Re-opening the picker to add a third bug must not have lost A and B's checked state.
      await page.getByRole("button", { name: "Add another bug…" }).click();
      await expect(page.getByRole("heading", { name: "Link existing bugs" })).toBeVisible();
      await expect(rowA.locator('input[type="checkbox"]')).toBeChecked();
      await expect(rowB.locator('input[type="checkbox"]')).toBeChecked();

      // Pick C, then click A again -- clicking an already-selected bug deselects it.
      await rowC.click();
      await rowA.click();
      await expect(rowA.locator('input[type="checkbox"]')).not.toBeChecked();
      await expect(rowB.locator('input[type="checkbox"]')).toBeChecked();
      await expect(rowC.locator('input[type="checkbox"]')).toBeChecked();

      await picker.getByRole("button", { name: "Add Selected (2)" }).click();

      // Confirming replaces the working set with exactly what's checked now (B, C) -- A, deselected
      // before confirming, must not reach the Report a Bug modal as a chip at all.
      await expect(page.getByText(bugA.title, { exact: true })).toBeHidden();
      await expect(page.getByText(bugB.title, { exact: true })).toBeVisible();
      await expect(page.getByText(bugC.title, { exact: true })).toBeVisible();

      const linkBtn = page.getByRole("button", { name: "Link 2 Bugs", exact: true });
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const verifyApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const [freshA, freshB, freshC, freshD] = await Promise.all(
          [bugA, bugB, bugC, bugD].map((b) => verifyApi.get(`/api/bugs/${b.id}`).then((r) => r.json())),
        );
        const linksToThisCase = (bug: { links: Array<{ testcaseId: string }> }) =>
          bug.links.filter((l) => l.testcaseId === testcase.id);

        expect(linksToThisCase(freshA), "deselected before confirming -- must stay unlinked").toHaveLength(0);
        expect(linksToThisCase(freshB)).toHaveLength(1);
        expect(linksToThisCase(freshC)).toHaveLength(1);
        expect(linksToThisCase(freshD), "D's pre-existing link must not be duplicated or replaced").toHaveLength(1);
      } finally {
        await verifyApi.dispose();
      }
    } finally {
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        for (const bug of [bugA, bugB, bugC, bugD]) {
          await cleanupApi.delete(`/api/bugs/${bug.id}`, { failOnStatusCode: false });
        }
      } finally {
        await cleanupApi.dispose();
      }
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Regression: the run-drawer panel and the standalone execute page both read the linked bug(s)
   * via listBugs(testcaseId, cycleId) then kept only `bugs[0]`, so a second or third bug linked to
   * the same execution was silently dropped from the Bug Key/Bug Title display even though the
   * bug_links data was already correct. Fixed by rendering every bug linked to THIS execution
   * instead of just the first. This test links one bug of each kind (Tesbo, Jira, Linear) to the
   * same execution via three separate "Log bug" passes and checks the run-drawer panel shows all
   * three -- proving the display fix holds for the mixed case, not just three Tesbo bugs.
   */
  test("the run drawer panel shows every linked bug, including a mix of Tesbo, Jira and Linear", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Mixed Types ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const existingBug = await (
      await api.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: { title: `Mixed Tesbo Bug ${stamp}`, severity: "Medium", links: [] },
      })
    ).json();
    await api.dispose();

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) =>
      route.fulfill({
        json: { list: [{ provider: "JIRA", key: `PROJ-${stamp}MIX`, summary: "Mixed Jira ticket", status: "Open", url: "https://e2e.atlassian.net/browse/x" }] },
      }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/search-issues**`, (route) =>
      route.fulfill({
        json: { list: [{ provider: "LINEAR", key: `ENG-${stamp}MIX`, summary: "Mixed Linear ticket", status: "Todo", url: "https://linear.app/e2e/issue/x" }] },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

      // Pass 1: link the pre-existing Tesbo bug. Both trackers are connected here, so the
      // TESBO choice must be picked explicitly rather than relying on the JIRA/LINEAR default.
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();
      await page.getByTestId("existing-bug-picker").locator("label", { hasText: existingBug.title }).click();
      await page.getByTestId("existing-bug-picker").getByRole("button", { name: "Add Selected (1)" }).click();
      await page.getByRole("button", { name: "Link Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // Linking reopens this execution's drawer; the table row is behind its backdrop.
      const drawer = executionDrawer(page, title);
      await expect(drawer).toBeVisible();
      await expect(page.getByLabel("Bug Key")).toHaveValue(existingBug.externalId);
      await expect(page.getByLabel("Bug Title")).toHaveValue(existingBug.title);

      // Pass 2: from inside the panel, "Log bug" reopens Report a Bug for the same execution --
      // link a Jira ticket without ever leaving the panel.
      await drawer.getByRole("button", { name: "Log bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Jira tickets…" }).click();
      await page.getByTestId("issue-picker").locator("label", { hasText: "Mixed Jira ticket" }).click();
      await page.getByTestId("issue-picker").getByRole("button", { name: "Add Selected (1)" }).click();
      await page.getByRole("button", { name: "Link Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // Pass 3: same again for Linear.
      await drawer.getByRole("button", { name: "Log bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Linear ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Linear tickets…" }).click();
      await page.getByTestId("issue-picker").locator("label", { hasText: "Mixed Linear ticket" }).click();
      await page.getByTestId("issue-picker").getByRole("button", { name: "Add Selected (1)" }).click();
      await page.getByRole("button", { name: "Link Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // All three now linked to the same execution -- the panel must show a numbered pair per
      // bug, not just the first (order is whatever the API returns, so compare as sets).
      const keyInputs = page.locator('input[aria-label^="Bug "][aria-label$=" Key"]');
      const titleInputs = page.locator('input[aria-label^="Bug "][aria-label$=" Title"]');
      await expect(keyInputs).toHaveCount(3);
      await expect(titleInputs).toHaveCount(3);
      const keyValues = await keyInputs.evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
      const titleValues = await titleInputs.evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
      expect(keyValues.sort()).toEqual([existingBug.externalId, `PROJ-${stamp}MIX`, `ENG-${stamp}MIX`].sort());
      expect(titleValues.sort()).toEqual([existingBug.title, "Mixed Jira ticket", "Mixed Linear ticket"].sort());

      // And it survives a real reload, not just the in-memory refresh after each link.
      await page.reload();
      await page.getByRole("button", { name: title }).click();
      const reloadedKeyInputs = page.locator('input[aria-label^="Bug "][aria-label$=" Key"]');
      const reloadedTitleInputs = page.locator('input[aria-label^="Bug "][aria-label$=" Title"]');
      await expect(reloadedKeyInputs).toHaveCount(3);
      await expect(reloadedTitleInputs).toHaveCount(3);
      expect((await reloadedKeyInputs.evaluateAll((els) =>
        els.map((el) => (el as HTMLInputElement).value))).sort())
        .toEqual([existingBug.externalId, `PROJ-${stamp}MIX`, `ENG-${stamp}MIX`].sort());
      expect((await reloadedTitleInputs.evaluateAll((els) =>
        els.map((el) => (el as HTMLInputElement).value))).sort())
        .toEqual([existingBug.title, "Mixed Jira ticket", "Mixed Linear ticket"].sort());
    } finally {
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      await cleanupApi.delete(`/api/bugs/${existingBug.id}`, { failOnStatusCode: false });
      await cleanupApi.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Regression, two related gaps found in manual verification of the multi-select work above:
   *
   * 1. IssuePickerModal only ever rendered whatever the live search's CURRENT results contained.
   *    Reopening the picker resets the search box to "", which re-runs the search with an empty
   *    term -- if that default result set doesn't happen to include a ticket picked earlier under
   *    a different search term, the ticket vanished from the list entirely, with no way to uncheck
   *    it. Fixed by unioning the working `picked` selection back into the displayed list.
   *
   * 2. selectedIssues got wiped (`setSelectedIssues([])`) every time the "Jira ticket"/"Linear
   *    ticket" tab was clicked, and the two providers had no way to coexist with Tesbo bugs either
   *    -- so building a combined selection across all three sources was impossible. Fixed by never
   *    clearing on tab switch and keeping one combined chip list at the parent level.
   */
  test("switching between Tesbo/Jira/Linear tabs keeps every selection, and reopening a picker keeps a picked ticket visible and uncheckable", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Cross Provider ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const existingBug = await (
      await api.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: { title: `Cross Provider Tesbo Bug ${stamp}`, severity: "Medium", links: [] },
      })
    ).json();
    await api.dispose();

    await page.route(`**/api/projects/${ctx.projectId}/jira/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route(`**/api/projects/${ctx.projectId}/linear/status`, (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    // The default (empty-term) search result set deliberately does NOT include "Cross ticket B"
    // -- it's only findable by searching for it -- so reopening the picker after picking it (which
    // resets the search box to "" and re-runs the empty-term search) reproduces the exact
    // disappearing-selection bug: without the fix, the empty-term results replace the list wholesale
    // and B falls out of it.
    await page.route(`**/api/projects/${ctx.projectId}/jira/search-issues**`, (route) => {
      const term = new URL(route.request().url()).searchParams.get("search") || "";
      const list = term
        ? [{ provider: "JIRA", key: `PROJ-${stamp}B`, summary: "Cross ticket B", status: "Open", url: "https://e2e.atlassian.net/browse/b" }]
        : [{ provider: "JIRA", key: `PROJ-${stamp}A`, summary: "Cross ticket A", status: "Open", url: "https://e2e.atlassian.net/browse/a" }];
      return route.fulfill({ json: { list } });
    });
    await page.route(`**/api/projects/${ctx.projectId}/linear/search-issues**`, (route) =>
      route.fulfill({
        json: { list: [{ provider: "LINEAR", key: `ENG-${stamp}`, summary: "Cross linear ticket", status: "Todo", url: "https://linear.app/e2e/issue/x" }] },
      }),
    );

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("row", { name: title }).getByRole("combobox").selectOption("Failed");
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.getByRole("button", { name: "Yes, link existing" }).click();

      // Pick Jira ticket B by searching for it (the empty-term default list never contains it).
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();
      await page.getByRole("button", { name: "Search Jira tickets…" }).click();
      let picker = page.getByTestId("issue-picker");
      await page.getByPlaceholder("Search by key or summary…").fill("cross ticket b");
      await picker.locator("label", { hasText: "Cross ticket B" }).click();
      await picker.getByRole("button", { name: "Add Selected (1)" }).click();
      await expect(page.getByText("Cross ticket B", { exact: false })).toBeVisible();

      // Switch to Linear and pick one -- must not have cleared the Jira pick.
      await page.getByRole("button", { name: "Linear ticket", exact: true }).click();
      await expect(page.getByText("Cross ticket B", { exact: false }), "switching tabs must not clear the Jira pick").toBeVisible();
      await page.getByRole("button", { name: "Search Linear tickets…" }).click();
      picker = page.getByTestId("issue-picker");
      await picker.locator("label", { hasText: "Cross linear ticket" }).click();
      await picker.getByRole("button", { name: "Add Selected (1)" }).click();

      // Switch to Existing Tesbo bug and pick one -- both prior picks must still be showing.
      await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
      await expect(page.getByText("Cross ticket B", { exact: false })).toBeVisible();
      await expect(page.getByText("Cross linear ticket", { exact: false })).toBeVisible();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();
      const bugPicker = page.getByTestId("existing-bug-picker");
      await bugPicker.locator("label", { hasText: existingBug.title }).click();
      await bugPicker.getByRole("button", { name: "Add Selected (1)" }).click();

      // All three, from three different sources, visible together.
      await expect(page.getByText("Cross ticket B", { exact: false })).toBeVisible();
      await expect(page.getByText("Cross linear ticket", { exact: false })).toBeVisible();
      await expect(page.getByText(existingBug.title, { exact: true })).toBeVisible();

      // Reopen the Jira picker: the empty-term default list (which never contains ticket B) must
      // not have caused it to disappear -- it stays visible and checked, and can be unchecked.
      await page.getByRole("button", { name: "Jira ticket", exact: true }).click();
      await page.getByRole("button", { name: "Add another Jira ticket…" }).click();
      picker = page.getByTestId("issue-picker");
      const rowB = picker.locator("label", { hasText: "Cross ticket B" });
      await expect(rowB).toBeVisible();
      await expect(rowB.locator('input[type="checkbox"]')).toBeChecked();
      await rowB.click();
      // B no longer belongs to either the empty-query result or the working picks. Search it
      // again to inspect the unchecked state, then confirm the same two remaining selections.
      await picker.getByPlaceholder("Search by key or summary…").fill("cross ticket b");
      await expect(rowB.locator('input[type="checkbox"]')).not.toBeChecked();
      await picker.getByRole("button", { name: "Add Selected" }).click();

      // Unchecking B before confirming removed it -- only Linear + Tesbo remain.
      await expect(page.getByText("Cross ticket B", { exact: false })).toBeHidden();
      await expect(page.getByText("Cross linear ticket", { exact: false })).toBeVisible();
      await expect(page.getByText(existingBug.title, { exact: true })).toBeVisible();

      const linkBtn = page.getByRole("button", { name: "Link 2 Bugs", exact: true });
      await expect(linkBtn).toBeEnabled();
      await linkBtn.click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      const verifyApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const bugs = await (await verifyApi.get(`/api/projects/${ctx.projectId}/bugs`)).json();
        const linkedToThisCase = bugs.filter((b: { links: Array<{ testcaseId: string }> }) =>
          b.links.some((l) => l.testcaseId === testcase.id),
        );
        // The pre-existing Tesbo bug (addBugLink) + one new bug for the Linear ticket (createBug).
        // Jira ticket B was deselected before confirming, so no Jira-provider bug was ever created.
        expect(linkedToThisCase, "exactly the two remaining selections, B excluded").toHaveLength(2);
        expect(linkedToThisCase.some((b: { id: string }) => b.id === existingBug.id)).toBeTruthy();
        expect(linkedToThisCase.some((b: { integrationProvider: string }) => b.integrationProvider === "LINEAR")).toBeTruthy();
        expect(linkedToThisCase.some((b: { integrationProvider: string }) => b.integrationProvider === "JIRA")).toBeFalsy();
      } finally {
        await verifyApi.dispose();
      }
    } finally {
      // cleanUp() scans every project bug for a link to this testcase and deletes it, which
      // catches existingBug once it's actually linked plus whichever ticket(s) got turned into
      // new bugs -- but existingBug is deleted explicitly too, in case the test fails before ever
      // confirming a link, when it would otherwise have no link for that scan to find.
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      await cleanupApi.delete(`/api/bugs/${existingBug.id}`, { failOnStatusCode: false });
      await cleanupApi.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Unlink action on the run-drawer panel's linked-bug rows (this change). Unlinking must remove
   * only that bug's bug_links row for this execution -- never the bug itself, and never a
   * Jira/Linear-originated bug's external ticket, since that bug is just a Tesbo bug row carrying
   * integrationProvider/IssueKey. Covers a Tesbo-origin bug and a Jira-origin bug side by side.
   */
  test("unlinking one bug removes only that link, leaves the others, and the bug remains linkable again", async ({ page }) => {
    const stamp = Date.now();
    const title = `UI Bug Unlink ${stamp}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const executionResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
    expect(executionResponse.ok(), await executionResponse.text()).toBeTruthy();
    const executions = await executionResponse.json();
    expect(executions).toHaveLength(1);
    const execution = executions[0];
    const keepResponse = await api.post(`/api/projects/${ctx.projectId}/bugs`, {
      data: { title: `Keep Me Tesbo Bug ${stamp}`, severity: "Medium", links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }] },
    });
    expect(keepResponse.ok(), await keepResponse.text()).toBeTruthy();
    const bugToKeep = await keepResponse.json();
    const unlinkResponse = await api.post(`/api/projects/${ctx.projectId}/bugs`, {
      data: {
        title: `Remove Me Jira Bug ${stamp}`,
        severity: "Medium",
        integrationProvider: "JIRA",
        integrationIssueKey: `PROJ-${stamp}UNLINK`,
        links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }],
      },
    });
    expect(unlinkResponse.ok(), await unlinkResponse.text()).toBeTruthy();
    const bugToUnlink = await unlinkResponse.json();
    await api.dispose();

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      // Fail the row first (via the API, cheaper than driving the dialog) so both pre-linked bugs
      // are already attached before the panel is ever opened.
      const failApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      const failed = await failApi.patch(`/api/cycles/${cycle.id}/executions/${execution.id}`, { data: { status: "Failed" } });
      expect(failed.ok(), await failed.text()).toBeTruthy();
      await failApi.dispose();
      await page.reload();

      await page.getByRole("button", { name: title }).click();
      await expect(page.locator('input[aria-label^="Bug "][aria-label$=" Key"]')).toHaveCount(2);

      // The Unlink button's own aria-label names the bug, so it's addressable directly without
      // having to locate which grid row it sits in.
      await page.getByRole("button", { name: `Unlink ${bugToUnlink.title}` }).click();

      await expect(page.getByRole("heading", { name: "Unlink bug" })).toBeVisible();
      await expect(page.getByText(`Remove "${bugToUnlink.title}" from this test case?`, { exact: false })).toBeVisible();
      await page.getByRole("button", { name: "Unlink", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Unlink bug" })).toBeHidden();

      // Removed immediately from the panel; the other bug's row is untouched. Back down to one
      // bug, the numbered "Bug 1/2" labels revert to the plain single-bug "Bug Key"/"Bug Title".
      await expect(page.locator('input[aria-label^="Bug "][aria-label$=" Key"]')).toHaveCount(1);
      await expect(page.getByLabel("Bug Key")).toHaveValue(bugToKeep.integrationIssueKey || bugToKeep.externalId);
      await expect(page.getByLabel("Bug Title")).toHaveValue(bugToKeep.title);

      // Survives a real reload.
      await page.reload();
      await page.getByRole("button", { name: title }).click();
      await expect(page.getByLabel("Bug Title")).toHaveValue(bugToKeep.title);

      const verifyApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        // The unlinked bug (and its Jira identity) still exist -- only the link is gone.
        const fresh = await (await verifyApi.get(`/api/bugs/${bugToUnlink.id}`)).json();
        expect(fresh.id).toBe(bugToUnlink.id);
        expect(fresh.integrationProvider).toBe("JIRA");
        expect(fresh.integrationIssueKey).toBe(`PROJ-${stamp}UNLINK`);
        expect(fresh.links.some((l: { testcaseId: string }) => l.testcaseId === testcase.id), "the link to this testcase is gone").toBeFalsy();

        const keptFresh = await (await verifyApi.get(`/api/bugs/${bugToKeep.id}`)).json();
        expect(keptFresh.links.some((l: { testcaseId: string }) => l.testcaseId === testcase.id), "the other bug's link is untouched").toBeTruthy();
      } finally {
        await verifyApi.dispose();
      }

      // Available again in the picker (no longer excluded as "already linked").
      await executionDrawer(page, title).getByRole("button", { name: "Log bug", exact: true }).click();
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();
      await expect(page.getByTestId("existing-bug-picker").getByText(bugToUnlink.title, { exact: true })).toBeVisible();
    } finally {
      const cleanupApi = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      await cleanupApi.delete(`/api/bugs/${bugToKeep.id}`, { failOnStatusCode: false });
      await cleanupApi.delete(`/api/bugs/${bugToUnlink.id}`, { failOnStatusCode: false });
      await cleanupApi.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });
});

/*
 * Regression: the inline status <select> in the run's execution table used to stay disabled and
 * showing the OLD value for the full PATCH round trip (page.tsx's handleStatusChange awaited
 * updateExecution before touching local state at all) — reported as a "noticeable delay" on every
 * status change. It's now optimistic: the new value renders the instant it's picked, and only
 * rolls back (with an inline error indicator) if the PATCH actually fails.
 */
test.describe("inline status change is optimistic", () => {
  test("the status dropdown shows the new value immediately, before the PATCH response arrives", { tag: '@tesbo.testId("TES-TC-2060")' }, async ({ page }) => {
    const title = `UI Optimistic Status Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);

      // Hold the PATCH open indefinitely so the assertion below can only pass if the dropdown's
      // displayed value changed WITHOUT waiting for a response — the exact failure mode reported.
      let releaseResponse: (() => void) | undefined;
      const held = new Promise<void>((resolve) => (releaseResponse = resolve));
      await page.route(/\/api\/cycles\/[0-9a-f-]{36}\/executions\/[0-9a-f-]{36}$/, async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        await held;
        await route.continue();
      });

      const row = page.getByRole("row", { name: title });
      const select = row.getByRole("combobox");
      await select.selectOption("Blocked");
      try {
        await expect(select).toHaveValue("Blocked");
        // Keep the optimistic result visible, but prevent another write on the same row
        // while the first request is unsettled.
        await expect(select).toBeDisabled({ timeout: 2000 });
        await expect(select).toHaveAttribute("aria-busy", "true");
      } catch (error) {
        releaseResponse?.();
        throw error;
      }

      // Register the response listener before releasing the intercepted PATCH. The optimistic
      // select value alone cannot establish that persistence has completed.
      const saved = page.waitForResponse((response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname.startsWith(`/api/cycles/${cycle.id}/executions/`) &&
        /\/executions\/[0-9a-f-]{36}$/.test(new URL(response.url()).pathname),
      );
      releaseResponse?.();
      const response = await saved;
      expect(response.ok()).toBe(true);
      await expect(select).toHaveValue("Blocked");
      await expect(select).toBeEnabled();
      await expect(select).toHaveAttribute("aria-busy", "false");

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const executions = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
        expect(executions.find((e: { testcaseId: string }) => e.testcaseId === testcase.id)?.status).toBe("Blocked");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("a failed status PATCH rolls the dropdown back to the last saved value and shows an error indicator", { tag: '@tesbo.testId("TES-TC-2061")' }, async ({ page }) => {
    const title = `UI Optimistic Status Rollback Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);

      await page.route(/\/api\/cycles\/[0-9a-f-]{36}\/executions\/[0-9a-f-]{36}$/, (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Internal error" }) });
      });

      const row = page.getByRole("row", { name: title });
      const select = row.getByRole("combobox");
      await expect(select).toHaveValue("Untested");
      await select.selectOption("Blocked");

      // Rolls back once the failed PATCH resolves, and an error indicator appears on that row.
      // IconAlertCircle renders its `title` prop as an SVG <title> child (see @tabler/icons-react's
      // createReactComponent), not a `title` attribute on the element — so this locates that child
      // node directly rather than an attribute selector, which would never match here.
      await expect(select).toHaveValue("Untested");
      await expect(select).toBeEnabled();
      await expect(row.locator("svg title")).toHaveText("Internal error");

      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const executions = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
        // Nothing was actually persisted by the mocked-failed request — the rollback matches reality.
        expect(executions.find((e: { testcaseId: string }) => e.testcaseId === testcase.id)?.status).toBe("Untested");
      } finally {
        await api.dispose();
      }
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });
});

/*
 * "[Test Runs] Unable to assign test cases for execution" — the editable "Assign to" control.
 *
 * Before this change, assignee was read-only everywhere in the UI, and even when set through the
 * API it was silently wiped by the next status change or Save (see api/executions.spec.ts). These
 * cover the same regression at the UI layer, through the controls a person actually uses.
 */
test.describe("assigning a test execution", () => {
  test("assigning via the run drawer persists, and a status-only Save does not clear it", { tag: '@tesbo.testId("TES-TC-1915")' }, async ({ page }) => {
    const title = `UI Assignee Drawer Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByText(testcase.title).first().click();

      const drawer = executionDrawer(page, testcase.title);
      const assignSelect = drawer.getByRole("combobox", { name: "Assigned to" });
      await expect(assignSelect).toBeVisible();
      await assignSelect.selectOption(me.userId);
      await drawer.getByRole("button", { name: "Save", exact: true }).click();
      await expect(drawer).toBeHidden({ timeout: 10_000 });

      const [afterAssign] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(afterAssign.assigneeId).toBe(me.userId);

      // Re-open and Save again with only a status change — the drawer always resends the
      // current selection, but this pins that a plain status edit elsewhere in the product
      // (the inline dropdown) must not silently clear what was just assigned.
      await page.getByText(testcase.title).first().click();
      await expect(assignSelect).toHaveValue(me.userId);
      await drawer.getByRole("group", { name: "Execution status" }).getByRole("button", { name: "Passed", exact: true }).click();
      await drawer.getByRole("button", { name: "Save", exact: true }).click();
      await expect(drawer).toBeHidden({ timeout: 10_000 });

      const [afterStatus] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(afterStatus.status).toBe("Passed");
      expect(afterStatus.assigneeId, "a status change from the drawer must not clear the assignee").toBe(me.userId);

      // Unassign via the drawer's "Unassigned" option.
      await page.getByText(testcase.title).first().click();
      await assignSelect.selectOption("");
      await drawer.getByRole("button", { name: "Save", exact: true }).click();
      await expect(drawer).toBeHidden({ timeout: 10_000 });

      const [afterUnassign] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(afterUnassign.assigneeId).toBeNull();
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("the full-page execute view also offers Assigned to, and persists it", { tag: '@tesbo.testId("TES-TC-1916")' }, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Assignee Full Page ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
      const assignSelect = page.getByRole("combobox", { name: "Assigned to" });
      await expect(assignSelect).toBeVisible();
      await assignSelect.selectOption(me.userId);
      await page.getByRole("button", { name: "Save" }).first().click();
      await page.waitForURL(`**/projects/${ctx.projectId}/cycles/${cycle.id}`);

      const [after] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(after.assigneeId).toBe(me.userId);
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("the full-page execute view uses the page width, with no empty gutters either side", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Execute Width ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();

      // Wide enough that a centred narrow column leaves obvious blank space on both sides — the
      // reported layout was a 672px (max-w-2xl) column centred in a ~1500px content area.
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);

      // Geometry rather than a class name: the breadcrumb header spans the full content region, so
      // the details card should span it too, minus only the main's own horizontal padding.
      const header = page.locator("header").filter({ has: page.getByRole("link", { name: "Run Detail" }) });
      const details = page.locator("section").filter({ has: page.getByRole("heading", { name: "Test case details" }) });
      await expect(details).toBeVisible();
      const headerBox = await header.boundingBox();
      const detailsBox = await details.boundingBox();
      expect(headerBox, "the breadcrumb header did not render").not.toBeNull();
      expect(detailsBox, "the test case details card did not render").not.toBeNull();

      expect(
        detailsBox!.x - headerBox!.x,
        "the details card starts well right of the header — there is an empty left gutter",
      ).toBeLessThan(60);
      expect(
        headerBox!.x + headerBox!.width - (detailsBox!.x + detailsBox!.width),
        "the details card ends well left of the header — there is an empty right gutter",
      ).toBeLessThan(60);
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });
});

test.describe("bulk assignment (run detail)", () => {
  async function setUpCycleWithTwoCases(prefix: string) {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = Date.now();
    const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Bulk Assign Cycle ${stamp}` } });
    expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
    const cycle = await cycleResponse.json();
    const testcaseA = await createApprovedTestcase(api, ctx.projectId, { title: `${prefix} A ${stamp}` });
    const testcaseB = await createApprovedTestcase(api, ctx.projectId, { title: `${prefix} B ${stamp}` });
    const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcaseA.id, testcaseB.id] } });
    expect(attached.ok(), await attached.text()).toBeTruthy();
    const started = await api.patch(`/api/cycles/${cycle.id}`, { data: { status: "In Progress" } });
    expect(started.ok(), await started.text()).toBeTruthy();
    await api.dispose();
    return { cycle, testcaseA, testcaseB };
  }

  /*
   * Before this: the run detail's bulk-selection toolbar offered only "Remove from run" — no way to
   * assign several selected test cases to one person at once, despite the backend's bulk-assign
   * route (executions/bulk-assign, covered at the API level in execution-ops.spec.ts EXO-A-04)
   * already existing and working. This is the UI half: select several rows, assign them together,
   * and the table reflects the new assignee immediately without a reload.
   */
  test("selecting several test cases and assigning them to a member updates all of them at once", async ({ page }) => {
    const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases("UI Bulk Assign Case");
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("checkbox", { name: `Select ${testcaseA.title}` }).check();
      await page.getByRole("checkbox", { name: `Select ${testcaseB.title}` }).check();
      await expect(page.getByText("2 selected")).toBeVisible();

      await page.getByRole("button", { name: "Assign to" }).click();
      await page.getByRole("combobox", { name: "Assign selected test cases to" }).selectOption(me.userId);
      await page.getByRole("button", { name: "Assign 2" }).click();

      // Selection clears and the modal closes on success, with no page reload in between.
      await expect(page.getByText("2 selected")).toBeHidden();
      // Scoped to each case's own row, not a bare page-wide text search — the run's own owner badge
      // in the header can carry the same display name (this account both created and is assigned
      // the run), which would otherwise make a page-wide count a false positive.
      const displayName = me.name || me.email;
      await expect(page.getByRole("row").filter({ hasText: testcaseA.title })).toContainText(displayName);
      await expect(page.getByRole("row").filter({ hasText: testcaseB.title })).toContainText(displayName);

      const executions = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(executions.every((e: { assigneeId: string }) => e.assigneeId === me.userId)).toBeTruthy();
    } finally {
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });

  for (const kind of ["assign", "status"] as const) {
    test(`bulk ${kind} admits one submission, retains selection after refusal, and retries`, async ({ page }) => {
      const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases(`UI Bulk Admission ${kind}`);
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let requests = 0;
      try {
        const me = await (await api.get("/api/auth/me")).json();
        const beforeResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
        expect(beforeResponse.ok()).toBeTruthy();
        const before = await beforeResponse.json();
        // Require both exact fixture occurrences before checking refusal or retry effects.
        expect(before.map((e: { testcaseId: string }) => e.testcaseId).sort()).toEqual([testcaseA.id, testcaseB.id].sort());
        expect(before.every((e: { id: string }) => typeof e.id === "string" && e.id.length > 0)).toBeTruthy();
        expect(new Set(before.map((e: { id: string }) => e.id)).size).toBe(2);
        await page.route(`**/api/cycles/${cycle.id}/executions/bulk-${kind}`, async route => {
          if (route.request().method() !== "POST") { await route.continue(); return; }
          requests++;
          if (requests === 1) {
            await held;
            await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "Bulk update refused" }) });
          } else {
            await route.continue();
          }
        });
        await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
        await page.getByRole("checkbox", { name: `Select ${testcaseA.title}` }).check();
        await page.getByRole("checkbox", { name: `Select ${testcaseB.title}` }).check();
        await page.getByTestId(`run-bulk-${kind}`).click();
        const choice = page.getByRole("combobox", { name: kind === "assign" ? "Assign selected test cases to" : "Status for selected test cases" });
        await choice.selectOption(kind === "assign" ? me.userId : "Passed");
        const submit = page.getByRole("button", { name: kind === "assign" ? "Assign 2" : "Set status for 2", exact: true });
        await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
        await expect.poll(() => requests).toBe(1);
        await expect(choice).toBeDisabled();
        release();
        await expect(submit).toBeEnabled();
        expect(requests).toBe(1);
        // The status modal also contains "2 selected" in its explanatory copy.
        await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
        await expect(page.getByRole("checkbox", { name: `Select ${testcaseA.title}` })).toBeChecked();
        await expect(page.getByRole("checkbox", { name: `Select ${testcaseB.title}` })).toBeChecked();
        const refusedResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
        expect(refusedResponse.ok()).toBeTruthy();
        const refused = await refusedResponse.json();
        expect(refused.map((e: { id: string }) => e.id).sort()).toEqual(before.map((e: { id: string }) => e.id).sort());
        const field = kind === "assign" ? "assigneeId" : "status";
        for (const original of before) expect(refused.find((e: { id: string }) => e.id === original.id)?.[field]).toBe(original[field]);
        await submit.click();
        await expect(page.getByText("2 selected", { exact: true })).toBeHidden();
        expect(requests).toBe(2);
        const resultResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
        expect(resultResponse.ok()).toBeTruthy();
        const result = await resultResponse.json();
        expect(result.map((e: { id: string }) => e.id).sort()).toEqual(before.map((e: { id: string }) => e.id).sort());
        for (const original of before) expect(result.find((e: { id: string }) => e.id === original.id)?.[field]).toBe(kind === "assign" ? me.userId : "Passed");
      } finally {
        release();
        await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
        await api.dispose();
      }
    });
  }

  for (const kind of ["single", "bulk"] as const) {
    test(`Run ${kind} removal admits one request, preserves unrelated selection and retries after refusal`, async ({ page }) => {
      const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases(`UI Remove Admission ${kind}`);
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      const listPath = `/api/cycles/${cycle.id}/executions`;
      const removePath = kind === "single"
        ? `**/api/cycles/${cycle.id}/testcases/${testcaseA.id}`
        : `**/api/cycles/${cycle.id}/testcases/bulk-delete`;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let requests = 0;
      const readBack = async () => {
        const res = await api.get(listPath);
        expect(res.ok(), await res.text()).toBeTruthy();
        return await res.json() as { id: string; testcaseId: string; status: string }[];
      };
      try {
        const before = await readBack();
        expect(before.map(row => row.testcaseId).sort()).toEqual([testcaseA.id, testcaseB.id].sort());
        expect(new Set(before.map(row => row.id)).size).toBe(2);
        const retained = before.find(row => row.testcaseId === testcaseB.id)!;
        await page.route(removePath, async route => {
          if (route.request().method() !== (kind === "single" ? "DELETE" : "POST")) {
            await route.continue(); return;
          }
          requests++;
          if (requests === 1) {
            await held;
            await route.fulfill({ status: 500, json: { message: "Removal refused" } });
          } else {
            await route.continue();
          }
        });
        await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
        const rowA = page.getByRole("row").filter({ hasText: testcaseA.title });
        const rowB = page.getByRole("row").filter({ hasText: testcaseB.title });
        const selectedA = page.getByRole("checkbox", { name: `Select ${testcaseA.title}` });
        const selectedB = page.getByRole("checkbox", { name: `Select ${testcaseB.title}` });
        await selectedA.check();
        let submit = rowA.getByTitle("Remove from test run");
        if (kind === "bulk") {
          await page.getByTestId("run-bulk-remove").click();
          submit = page.getByRole("button", { name: /^(Remove 1|Removing…)$/ });
        }
        await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
        await expect.poll(() => requests).toBe(1);
        await expect(submit).toBeDisabled();
        await expect(executionStatus(page, testcaseA.title)).toBeDisabled();
        if (kind === "single") {
          await selectedB.check();
          await expect(executionStatus(page, testcaseB.title)).toBeEnabled();
          await executionStatus(page, testcaseB.title).selectOption("Passed");
          await expect.poll(async () => (await readBack()).find(row => row.id === retained.id)?.status).toBe("Passed");
        }
        release();
        await expect(submit).toBeEnabled();
        expect(requests).toBe(1);
        await expect(rowA).toBeVisible();
        await expect(selectedA).toBeChecked();
        await expect(page.getByText("Removal refused", { exact: false })).toBeVisible();
        const refused = await readBack();
        expect(refused.map(row => row.id).sort()).toEqual(before.map(row => row.id).sort());
        await submit.click();
        await expect(rowA).toBeHidden();
        expect(requests).toBe(2);
        await expect(rowB).toBeVisible();
        if (kind === "single") await expect(selectedB).toBeChecked();
        const after = await readBack();
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ id: retained.id, testcaseId: retained.testcaseId,
          status: kind === "single" ? "Passed" : retained.status });
      } finally {
        release();
        await page.unroute(removePath);
        await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
        await api.dispose();
      }
    });
  }

  test("an unconfirmed bulk removal requires a fresh Run inventory before retry", async ({ page }) => {
    const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases("UI Unconfirmed Removal");
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const removePath = `**/api/cycles/${cycle.id}/testcases/bulk-delete`;
    const listPath = `/api/cycles/${cycle.id}/executions`;
    const readBack = async () => {
      const result = await api.get(listPath);
      expect(result.ok(), await result.text()).toBeTruthy();
      return await result.json() as { id: string; testcaseId: string }[];
    };
    let requests = 0;
    try {
      const before = await readBack();
      expect(before.map(row => row.testcaseId).sort()).toEqual([testcaseA.id, testcaseB.id].sort());
      expect(new Set(before.map(row => row.id)).size).toBe(2);
      await page.route(removePath, async route => {
        if (route.request().method() !== "POST") { await route.continue(); return; }
        requests++;
        if (requests === 1) await route.fulfill({ json: { requested: 1, removed: 0 } });
        else await route.continue();
      });
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      const rowA = page.getByRole("row").filter({ hasText: testcaseA.title });
      const selected = page.getByRole("checkbox", { name: `Select ${testcaseA.title}` });
      await selected.check();
      await page.getByTestId("run-bulk-remove").click();
      await page.getByRole("button", { name: "Remove 1", exact: true }).click();
      await expect(page.getByText("Not all selected removals could be confirmed.", { exact: false })).toBeVisible();
      expect(requests).toBe(1);
      await expect(rowA).toBeVisible();
      await expect(page.getByTestId("run-bulk-remove")).toBeDisabled();
      expect((await readBack()).map(row => row.id).sort()).toEqual(before.map(row => row.id).sort());
      await page.getByRole("button", { name: "Retry Run", exact: true }).click();
      await expect(page.getByTestId("run-bulk-remove")).toBeEnabled();
      await expect(selected).toBeChecked();
      await page.getByTestId("run-bulk-remove").click();
      await page.getByRole("button", { name: "Remove 1", exact: true }).click();
      await expect(rowA).toBeHidden();
      expect(requests).toBe(2);
      const after = await readBack();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: before.find(row => row.testcaseId === testcaseB.id)!.id, testcaseId: testcaseB.id });
    } finally {
      await page.unroute(removePath);
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });

  test("a delayed defect readback cannot overwrite a separately saved Run result", async ({ page }) => {
    const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases("UI Stale Inventory Race");
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const listPath = `/api/cycles/${cycle.id}/executions`;
    const readBack = async () => {
      const response = await api.get(listPath);
      expect(response.ok(), await response.text()).toBeTruthy();
      return await response.json() as { id: string; testcaseId: string; status: string }[];
    };
    let releaseWrite!: () => void;
    const writeHeld = new Promise<void>(resolve => { releaseWrite = resolve; });
    let releaseRead!: () => void;
    const readHeld = new Promise<void>(resolve => { releaseRead = resolve; });
    let writeCaptured = false;
    let readCaptured = false;
    let endpoint = "";
    try {
      const before = await readBack();
      expect(before.map(row => row.testcaseId).sort()).toEqual([testcaseA.id, testcaseB.id].sort());
      expect(new Set(before.map(row => row.id)).size).toBe(2);
      const changed = before.find(row => row.testcaseId === testcaseB.id)!;
      expect(changed.status).toBe("Untested");
      endpoint = `**${listPath}/${changed.id}`;
      await page.route(endpoint, async route => {
        if (route.request().method() !== "PATCH") { await route.continue(); return; }
        writeCaptured = true;
        await writeHeld;
        await route.continue();
      });
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      const inline = executionStatus(page, testcaseB.title);
      await inline.selectOption("Passed");
      await expect.poll(() => writeCaptured).toBe(true);
      await expect(inline).toHaveValue("Passed");
      await page.getByRole("button", { name: testcaseA.title, exact: true }).click();
      const drawer = executionDrawer(page, testcaseA.title);
      const notes = drawer.getByPlaceholder("Describe what actually happened…");
      const draft = `Preserve separate observation ${Date.now()}`;
      await notes.fill(draft);
      await drawer.getByRole("button", { name: "Log bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.route(`**${listPath}`, async route => {
        const response = await route.fetch();
        const snapshot = await response.json();
        expect(snapshot.find((row: { id: string }) => row.id === changed.id)?.status).toBe("Untested");
        readCaptured = true;
        await readHeld;
        await route.fulfill({ response });
      });
      await page.getByPlaceholder("Brief summary of the bug…").fill(`Stale readback finding ${Date.now()}`);
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect.poll(() => readCaptured).toBe(true);
      expect((await readBack()).find(row => row.id === changed.id)?.status).toBe("Untested");
      releaseWrite();
      await expect.poll(async () => (await readBack()).find(row => row.id === changed.id)?.status).toBe("Passed");
      // The old inventory response is still held, with the prior Untested status.
      releaseRead();
      await expect(drawer.getByRole("alert").filter({ hasText: "current saved result could not be checked" })).toBeVisible();
      await expect(inline).toHaveValue("Passed");
      await expect(notes).toHaveValue(draft);
      await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await page.unroute(`**${listPath}`);
      await drawer.getByRole("button", { name: "Retry result check" }).click();
      await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
      await expect(notes).toHaveValue(draft);
      await expect(inline).toHaveValue("Passed");
      const after = await readBack();
      expect(after.map(row => row.id).sort()).toEqual(before.map(row => row.id).sort());
      expect(after.find(row => row.id === changed.id)?.status).toBe("Passed");
      expect(after.find(row => row.testcaseId === testcaseA.id)?.status).toBe("Untested");
    } finally {
      releaseWrite();
      releaseRead();
      await page.unroute(`**${listPath}`);
      if (endpoint) await page.unroute(endpoint);
      await api.dispose();
      await cleanUp(cycle.id, testcaseA.id);
      const cleanup = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        await cleanup.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
      } finally {
        await cleanup.dispose();
      }
    }
  });

  test("individual assignment still works after a bulk assignment on the same run", async ({ page }) => {
    const { cycle, testcaseA, testcaseB } = await setUpCycleWithTwoCases("UI Mixed Assign Case");
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByRole("checkbox", { name: `Select ${testcaseA.title}` }).check();
      await page.getByRole("checkbox", { name: `Select ${testcaseB.title}` }).check();
      await page.getByRole("button", { name: "Assign to" }).click();
      await page.getByRole("combobox", { name: "Assign selected test cases to" }).selectOption(me.userId);
      await page.getByRole("button", { name: "Assign 2" }).click();
      await expect(page.getByText("2 selected")).toBeHidden();

      // Unassign just one of the two rows through the existing per-row drawer. Waiting on the
      // save request itself (not on the drawer closing/the row text hiding, which is a separate,
      // pre-existing flake unrelated to bulk assignment) keeps this test scoped to what it's
      // actually verifying: that per-row assignment still works the same after a bulk assignment.
      await page.getByText(testcaseA.title).first().click();
      await expect(page.getByRole("combobox", { name: "Assigned to" })).toHaveValue(me.userId);
      await page.getByRole("combobox", { name: "Assigned to" }).selectOption("");
      const [patchRes] = await Promise.all([
        page.waitForResponse((res) => /\/executions\/[0-9a-f-]{36}$/.test(res.url()) && res.request().method() === "PATCH"),
        page.getByRole("button", { name: "Save" }).first().click(),
      ]);
      expect(patchRes.ok()).toBeTruthy();

      const executions = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      const execA = executions.find((e: { testcaseId: string }) => e.testcaseId === testcaseA.id);
      const execB = executions.find((e: { testcaseId: string }) => e.testcaseId === testcaseB.id);
      expect(execA.assigneeId, "the bulk-then-individual case is cleared").toBeNull();
      expect(execB.assigneeId, "the untouched bulk-assigned case keeps its assignee").toBe(me.userId);
    } finally {
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });
});

test.describe("removing cases from a run", () => {
  /*
   * Basecamp 10199377404 — "[Test Run] Count does not match when deleted test cases from run". The
   * reported screen showed "Total 10" and "Test Cases 10" in the run body while the left panel's badge
   * for that same run still read 11.
   *
   * The API was already right — listCycles counts live execution rows, and api/cycles.spec.ts pins
   * `totalCases === executions.length`. The bug was entirely in the screen: the removal handlers
   * filtered the local `executions` array (which drives the body) but `allRuns` (which drives the
   * panel badge) was only ever fetched by load() on mount, so the badge kept the pre-delete number.
   *
   * The panel has since been removed from the run detail screen altogether: it duplicated navigation
   * the screen already has (the "Test Runs" breadcrumb, the sidebar's Runs entry) while taking ~220px
   * of width from the table the screen exists to show. So this test was updated rather than replaced —
   * it now owns both ends of that change. The badge half became its opposite (the panel and its
   * controls must be absent, and the table must occupy the width they held), and the half that still
   * has a UI — the run body's own count following a removal, and the server agreeing — is unchanged.
   */
  async function setUpCycleWithCases(count: number) {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = Date.now();
    const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Run Count ${stamp}` } });
    expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
    const cycle = await cycleResponse.json();
    const testcaseIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const tc = await createApprovedTestcase(api, ctx.projectId, { title: `UI Run Count case ${i + 1} ${stamp}` });
      testcaseIds.push(tc.id);
    }
    const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
    expect(attached.ok(), await attached.text()).toBeTruthy();
    const started = await api.patch(`/api/cycles/${cycle.id}`, { data: { status: "In Progress" } });
    expect(started.ok(), await started.text()).toBeTruthy();
    await api.dispose();
    return { cycle, testcaseIds };
  }

  test("the run detail shows no runs switcher panel, and its own count follows a removal", { tag: '@tesbo.testId("TES-TC-999")' }, async ({
    page,
  }) => {
    const { cycle, testcaseIds } = await setUpCycleWithCases(3);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);

      // The count beside the "Test Cases" heading — the run body's own number.
      const bodyCount = page.getByRole("heading", { name: "Test Cases" }).locator("+ span");

      await expect(bodyCount).toHaveText("3");

      // ── The runs switcher panel is gone ──
      // Its per-run count badge (this testid only ever existed inside it), its "All runs" back-link
      // and its collapse toggle are all absent.
      await expect(page.locator('[data-testid="run-list-count"]')).toHaveCount(0);
      await expect(page.getByRole("button", { name: "All runs" })).toHaveCount(0);
      await expect(page.getByTitle("Collapse runs")).toHaveCount(0);
      await expect(page.getByTitle("Show runs")).toHaveCount(0);

      // And the table has the width the panel held. Asserted as geometry rather than a class name
      // because ~220px of horizontal space is precisely what was removed: the run's h1 marks the left
      // edge of the content region, and with the panel present the table started past the panel's full
      // width. Now only the card's own padding separates them.
      const titleBox = await page.getByRole("heading", { level: 1 }).boundingBox();
      const tableBox = await page.getByRole("table").boundingBox();
      expect(titleBox, "the run title did not render").not.toBeNull();
      expect(tableBox, "the test cases table did not render").not.toBeNull();
      expect(
        tableBox!.x - titleBox!.x,
        "the test cases table still starts well right of the run header — a left panel is taking that width",
      ).toBeLessThan(80);

      // Remove one case through the row's own control, the way the reporter did. The control only
      // appears on hover (opacity-0 until group-hover), so the row is hovered first.
      const firstRow = page.getByRole("row").filter({ hasText: "UI Run Count case 1" });
      await expect(firstRow).toBeVisible();
      await firstRow.hover();
      await firstRow.getByTitle("Remove from test run").click();

      // The body drops to 2.
      await expect(bodyCount).toHaveText("2", { timeout: 15_000 });

      // Persisted, not just repainted: the server agrees the run now holds 2.
      const listed = await (await api.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      const thisRun = listed.find((r: { id: string }) => r.id === cycle.id);
      expect(thisRun.totalCases, "the server still reports the pre-delete count").toBe(2);
    } finally {
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      for (const id of testcaseIds) {
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false });
      }
      await api.dispose();
    }
  });
});

/*
 * The run detail screen's progress bar, its defect fields and its Log Bug modal.
 *
 * Three cards: 10221778177 ("Progress not showing correct colours or progress" — blocked, skipped
 * and pending were summed into one amber segment, so a run with 100 of 109 still pending was 92%
 * "blocked"), 10221790207 ("Only failed test case should show defect key and Defect URL") and
 * 10226268634 ("The Log Bug UI should be consistent across both Test Run → Log Bug and Bug Page →
 * Log Bug" — the run's modal collected no severity at all, so every bug filed from a run took the
 * column default).
 */
test.describe("run detail — progress, defects and the bug modal", () => {
  test("EXE-U-30 every status gets its own colour in the run progress bar", { tag: '@tesbo.testId("TES-TC-1334")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Progress Run ${Date.now()}` } });
    expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
    const cycle = await cycleResponse.json();
    const cases: string[] = [];
    try {
      // One case per status, so every segment has to be painted and none can hide behind another.
      for (const label of ["pass", "fail", "block", "skip", "pending"]) {
        const tc = await createApprovedTestcase(api, ctx.projectId, { title: `UI Progress ${label} ${Date.now()}` });
        cases.push(tc.id);
      }
      const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: cases } });
      expect(attached.ok(), await attached.text()).toBeTruthy();
      const executionResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
      expect(executionResponse.ok(), await executionResponse.text()).toBeTruthy();
      const executions = await executionResponse.json();
      expect(executions).toHaveLength(cases.length);
      const statuses = ["Passed", "Failed", "Blocked", "Skipped"];
      for (let i = 0; i < statuses.length; i++) {
        const updated = await api.patch(`/api/cycles/${cycle.id}/executions/${executions[i].id}`, { data: { status: statuses[i] } });
        expect(updated.ok(), await updated.text()).toBeTruthy();
      }

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await expect(page.getByText("Execution Progress", { exact: true })).toBeVisible();

      const segments = page.locator("div.flex.h-2 > div");
      await expect(segments, "one segment per status present in the run").toHaveCount(5);
      const colors = await segments.evaluateAll((els) =>
        els.map((el) => getComputedStyle(el).backgroundColor),
      );
      // Five distinct colours: the defect was three statuses sharing the blocked amber.
      expect(new Set(colors).size, `segments repeated a colour: ${colors.join(", ")}`).toBe(5);

      const summary = page.getByRole("region", { name: "Run summary" });
      const results = summary.getByRole("group", { name: "Filter cases by result" });
      await expect(results.getByRole("button")).toHaveCount(6);
      await expect(summary).toContainText("4 executed");
      await expect(summary).toContainText("including skipped cases");
      await expect(summary).toContainText("1 of 3 cases with a verdict passed.");
      // Filtering changes the work list without recalculating the run-wide denominator.
      const pending = results.getByRole("button", { name: /^Pending\s*1$/ });
      await pending.press("Enter");
      await expect(pending).toHaveAttribute("aria-pressed", "true");
      await expect(summary).toContainText("awaiting a retest");
      await expect(page.locator("tbody tr")).toHaveCount(1);
      await expect(page.getByText("1 matching", { exact: true })).toBeVisible();
      await expect(summary).toContainText("80% executed");
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => results.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await results.getByRole("button", { name: "All", exact: true }).click();
      await expect(page.locator("tbody tr")).toHaveCount(5);
      await expect(page.getByText("1 matching", { exact: true })).toHaveCount(0);
    } finally {
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      for (const id of cases) {
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false });
      }
      await api.dispose();
    }
  });

  test("EXE-U-31 authorized Bug Key/Bug Title associations remain visible for every execution result", { tag: '@tesbo.testId("TES-TC-1335")' }, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Defect Visibility ${Date.now()}`);
    // Driven from the full-page execute screen rather than the run's side panel: the panel opens
    // from a row interaction this file has no established pattern for, and the same rule governs
    // both screens. The execute screen renders its statuses as buttons.
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    let bugId = "";
    try {
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
      await expect(page.getByText(testcase.title).first()).toBeVisible();

      // There is no association yet, so no bug detail is invented from the status alone.
      await expect(page.getByText("Bug Key")).toBeHidden();

      // Marking Failed changes only the execution's status. It must not, on its own, imply a bug
      // exists — the fields stay hidden until a bug is actually logged/linked and persisted.
      await page.getByRole("button", { name: "Failed", exact: true }).first().click();
      await expect(page.getByText("Bug Key")).toBeHidden();
      await expect(page.getByText("Bug Title")).toBeHidden();

      // Persist a real bug link — what a successful "Log bug" / "Link Bug" does server-side. Only
      // now, with an actual bugs/bug_links row behind it, must the fields appear.
      const bugTitle = `E2E Defect Visibility ${Date.now()}`;
      const bug = await (
        await api.post(`/api/projects/${ctx.projectId}/bugs`, {
          data: {
            title: bugTitle,
            integrationProvider: "JIRA",
            integrationIssueKey: "PROJ-4471",
            externalUrl: "https://example.atlassian.net/browse/PROJ-4471",
            links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }],
          },
        })
      ).json();
      bugId = bug.id;

      await page.reload();
      await expect(page.getByText("Bug Key")).toBeVisible();
      await expect(page.getByText("Bug Title")).toBeVisible();

      const observed = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(observed.find((row: { id: string }) => row.id === execution.id).status).toBe("Untested");
      // Only explicit result requests change the outcome. The accepted relationship remains
      // visible after each persisted result, including Passed and an incidental finding.
      for (const status of ["Passed", "Blocked", "Skipped", "Failed"]) {
        const saved = await api.patch(`/api/cycles/${cycle.id}/executions/${execution.id}`, { data: { status } });
        expect(saved.ok(), await saved.text()).toBe(true);
        await page.reload();
        await expect(page.getByLabel("Bug Key", { exact: true })).toHaveValue("PROJ-4471");
        await expect(page.getByLabel("Bug Title", { exact: true })).toHaveValue(bugTitle);
      }
    } finally {
      if (bugId) await api.delete(`/api/bugs/${bugId}`, { failOnStatusCode: false });
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Bug Key/Bug Title used to be free-text "Defect Key"/"Defect URL" inputs bound only to
   * executions.defect_key/defect_url — typing a value there never touched an actual bug, so a bug
   * filed via "Log bug" on this exact screen never showed up here. They now read the real
   * bugs/bug_links relationship (the same one the Test Case Detail Bugs tab reads), and are
   * read-only: there's nothing to type into a field that mirrors an existing bug's own data.
   */
  /*
   * Test-case titles here deliberately avoid the substring "Bug Key" — the run table's row
   * checkbox carries aria-label="Select {title}", and a title containing that phrase makes
   * getByLabel("Bug Key") ambiguously match both the checkbox and the actual input (strict-mode
   * violation). Read-only-ness is asserted purely via the `readonly` attribute rather than by
   * attempting `.fill()` against the field: Playwright's fill() waits for the target to become
   * editable, which a readonly input never does, so it hangs for the whole test timeout instead
   * of failing fast — the attribute check already proves the point.
   */
  test("EXE-U-31b Bug Key and Bug Title reflect the actual linked bug, and are read-only", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Linked Bug Fields ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      await api.patch(`/api/cycles/${cycle.id}/executions/${execution.id}`, { data: { status: "Failed" } });
      const bugTitle = `E2E Execute Linked Bug ${Date.now()}`;
      await api.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: {
          title: bugTitle,
          integrationProvider: "JIRA",
          integrationIssueKey: "PROJ-5566",
          externalUrl: "https://example.atlassian.net/browse/PROJ-5566",
          links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }],
        },
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
      const bugKeyInput = page.getByLabel("Bug Key");
      const bugTitleInput = page.getByLabel("Bug Title");
      // The execute page's own listBugs fetch fires after several other requests on this page
      // (auth, executions, members, jira/linear status) resolve first, so it can genuinely take
      // longer than the default 10s expect timeout under load — confirmed via a direct network
      // trace (the same request returned correct data at 933ms standalone, but took over 6s and
      // under 20s through this page under heavy local load). Longer timeout here, not everywhere.
      await expect(bugKeyInput).toHaveValue("PROJ-5566", { timeout: 20_000 });
      await expect(bugTitleInput).toHaveValue(bugTitle, { timeout: 20_000 });
      await expect(bugKeyInput).toHaveAttribute("readonly", "");
      await expect(bugTitleInput).toHaveAttribute("readonly", "");
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("EXE-U-31c the run drawer also shows Bug Key/Bug Title, read-only, from the same linked bug", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Drawer Linked Bug Fields ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      await api.patch(`/api/cycles/${cycle.id}/executions/${execution.id}`, { data: { status: "Failed" } });
      const bugTitle = `E2E Drawer Linked Bug ${Date.now()}`;
      await api.post(`/api/projects/${ctx.projectId}/bugs`, {
        data: {
          title: bugTitle,
          integrationProvider: "LINEAR",
          integrationIssueKey: "ENG-7788",
          externalUrl: "https://linear.app/example/issue/ENG-7788",
          links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }],
        },
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByText(testcase.title).first().click();

      const bugKeyInput = page.getByLabel("Bug Key");
      const bugTitleInput = page.getByLabel("Bug Title");
      await expect(bugKeyInput).toHaveValue("ENG-7788");
      await expect(bugTitleInput).toHaveValue(bugTitle);
      await expect(bugKeyInput).toHaveAttribute("readonly", "");
      await expect(bugTitleInput).toHaveAttribute("readonly", "");
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * Regression: loadPanelBug() fired one fetch per panel open with no guard against out-of-order
   * responses. Opening test case A (which has a linked bug) and then quickly switching to test
   * case B (which has none) could let A's slower response land after B's panel was already open,
   * overwriting panelBug with A's bug — so B's panel showed A's Bug Key/Title even though B has no
   * bug of its own. cycles/[cycleId]/page.tsx now stamps each request with the execution id it was
   * made for and drops any response that arrives after the panel has moved on to a different case.
   */
  test("EXE-U-31d the drawer never shows another test case's bug after switching before a slow bugs fetch resolves", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = Date.now();
    let cycleId = "";
    let bugId = "";
    const testcaseIds: string[] = [];
    try {
      const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Bug Race Cycle ${stamp}` } });
      expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
      const cycle = await cycleResponse.json();
      cycleId = cycle.id;
      const testcaseA = await createApprovedTestcase(api, ctx.projectId, { title: `UI Bug Race A ${stamp}` });
      const testcaseB = await createApprovedTestcase(api, ctx.projectId, { title: `UI Bug Race B ${stamp}` });
      testcaseIds.push(testcaseA.id, testcaseB.id);
      const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcaseA.id, testcaseB.id] } });
      expect(attached.ok(), await attached.text()).toBeTruthy();
      const started = await api.patch(`/api/cycles/${cycle.id}`, { data: { status: "In Progress" } });
      expect(started.ok(), await started.text()).toBeTruthy();
      const executionResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
      expect(executionResponse.ok(), await executionResponse.text()).toBeTruthy();
      const executions = await executionResponse.json();
      expect(executions).toHaveLength(2);
      const execA = executions.find((e: { testcaseId: string }) => e.testcaseId === testcaseA.id);
      expect(execA).toBeTruthy();

      const bugTitle = `E2E Bug Race ${stamp}`;
      const bug = await (
        await api.post(`/api/projects/${ctx.projectId}/bugs`, {
          data: {
            title: bugTitle,
            integrationProvider: "JIRA",
            integrationIssueKey: "RACE-1",
            externalUrl: "https://example.atlassian.net/browse/RACE-1",
            links: [{ testcaseId: testcaseA.id, cycleId: cycle.id, executionId: execA.id }],
          },
        })
      ).json();
      bugId = bug.id;
      // The panel gates Bug Key/Title on Failed too, so A must actually be Failed for this test to
      // exercise the same code path a real "wrong bug leaked through" report would hit.
      const failed = await api.patch(`/api/cycles/${cycle.id}/executions/${execA.id}`, { data: { status: "Failed" } });
      expect(failed.ok(), await failed.text()).toBeTruthy();

      // Delay only the GET fetch scoped to test case A, so its response can land after the panel
      // has already moved on to test case B — the exact ordering that used to leak A's bug onto B.
      await page.route(`**/api/projects/${ctx.projectId}/bugs**`, async (route) => {
        const request = route.request();
        const requestUrl = new URL(request.url());
        if (request.method() === "GET" && requestUrl.searchParams.get("testcaseId") === testcaseA.id) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        await route.continue();
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);

      // Open A's panel — fires the (delayed) bugs fetch for A — then switch away before it lands.
      await page.getByText(testcaseA.title).first().click();
      await expect(page.getByRole("heading", { name: testcaseA.title })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByText(testcaseB.title).first().click();
      await expect(page.getByRole("heading", { name: testcaseB.title })).toBeVisible();

      // Give A's delayed fetch time to resolve while B's panel is the one open.
      await page.waitForTimeout(2000);

      // B has no bug of its own — A's late response must not have leaked onto B's panel.
      await expect(page.getByText("Bug Key")).toBeHidden();
      await expect(page.getByText("Bug Title")).toBeHidden();
    } finally {
      if (bugId) await api.delete(`/api/bugs/${bugId}`, { failOnStatusCode: false });
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      for (const id of testcaseIds) {
        await api.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false });
      }
      await api.dispose();
    }
  });

  /*
   * Regression: marking a case Failed via the drawer's Status buttons and clicking Save closes the
   * drawer and auto-opens the Report a Bug dialog (handlePanelSave). The dialog's onLogged used to
   * read this page's own `panelExecution` state, which handlePanelSave had already set to null
   * before opening the dialog — so a bug filed or linked through that exact path never made it back
   * onto screen: the drawer stayed closed and the user had to manually reopen the row (and even then
   * only saw it once a possibly-slow fetch resolved). onLogged now receives the execution the dialog
   * actually operated on and reopens the panel for it, so both "Log bug" and "Link existing bug"
   * show the real persisted Bug Key/Title immediately, with no page reload.
   */
  test("EXE-U-31e the drawer's Failed+Save auto-prompt reopens the panel with the linked bug after Link Existing Bug", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Auto Prompt Link Bug ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    let existingBugId = "";
    try {
      const existingBugTitle = `E2E Existing Bug To Link ${Date.now()}`;
      const existingBug = await (
        await api.post(`/api/projects/${ctx.projectId}/bugs`, {
          data: {
            title: existingBugTitle,
            integrationProvider: "JIRA",
            integrationIssueKey: "AUTO-99",
            externalUrl: "https://example.atlassian.net/browse/AUTO-99",
          },
        })
      ).json();
      existingBugId = existingBug.id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByText(testcase.title).first().click();
      await expect(page.getByRole("heading", { name: testcase.title })).toBeVisible();

      await page.getByRole("group", { name: "Execution status" }).getByRole("button", { name: "Failed", exact: true }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();

      // Marking Failed and saving auto-opens the bug dialog; the drawer closes behind it.
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await page.getByRole("button", { name: "Existing Tesbo bug" }).click();
      await page.getByRole("button", { name: "Choose an existing bug…" }).click();
      await expect(page.getByRole("heading", { name: "Link existing bugs", exact: true })).toBeVisible();
      await page.getByPlaceholder("Search bugs by title…").fill(existingBugTitle);
      const picker = page.getByTestId("existing-bug-picker");
      await picker.getByText(existingBugTitle, { exact: true }).click();
      await picker.getByRole("button", { name: "Add Selected (1)", exact: true }).click();
      await page.getByRole("button", { name: "Link Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // The panel must reopen automatically, for this same test case, with the real linked bug's
      // data — no page reload, no manual re-click on the row required.
      await expect(page.getByRole("heading", { name: testcase.title })).toBeVisible();
      const bugKeyInput = page.getByLabel("Bug Key");
      const bugTitleInput = page.getByLabel("Bug Title");
      await expect(bugKeyInput).toHaveValue("AUTO-99", { timeout: 20_000 });
      await expect(bugTitleInput).toHaveValue(existingBugTitle, { timeout: 20_000 });
    } finally {
      if (existingBugId) await api.delete(`/api/bugs/${existingBugId}`, { failOnStatusCode: false });
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * A local result choice is not a saved observation. A standalone Log bug action preserves the
   * actual execution and reloads it after linking, while showing the association at that result.
   */
  test("EXE-U-31f Log bug without Save preserves the recorded result and shows the association", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Log Bug No Save ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const [execution] = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      const evidence = () => scalar(`SELECT jsonb_build_object('execution',to_jsonb(e),'snapshot',to_jsonb(ci))::text
        FROM executions e JOIN cycle_items ci ON ci.id=e.cycle_item_id
        WHERE e.id=${literal(execution.id)} AND ci.cycle_id=${literal(cycle.id)};`);
      const before = evidence();
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByText(testcase.title).first().click();
      await expect(page.getByRole("heading", { name: testcase.title })).toBeVisible();

      // Choose a local value without submitting the explicit result writer, then report a finding.
      await page.getByRole("group", { name: "Execution status" }).getByRole("button", { name: "Failed", exact: true }).click();
      // The drawer's own action: the row has an icon with the same title, and the case title
      // contains "Log bug" as text, so a bare role/name locator is ambiguous.
      await page.getByTestId("panel-log-bug").click();

      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      const bugTitle = `E2E No-Save Log Bug ${Date.now()}`;
      await page.getByPlaceholder("Brief summary of the bug…").fill(bugTitle);
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();

      // The panel shows the accepted link while the full persisted observation remains intact.
      await expect(page.getByRole("heading", { name: testcase.title })).toBeVisible();
      const bugKeyInput = page.getByLabel("Bug Key");
      const bugTitleInput = page.getByLabel("Bug Title");
      await expect(bugTitleInput).toHaveValue(bugTitle, { timeout: 20_000 });
      await expect(bugKeyInput).toBeVisible();
      expect(evidence()).toBe(before);
      const current = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(current.find((row: { id: string }) => row.id === execution.id).status).toBe("Untested");
    } finally {
      const bugsRes = await api.get(`/api/projects/${ctx.projectId}/bugs`);
      const bugs = await bugsRes.json();
      for (const bug of bugs) {
        if (bug.links?.some((l: { testcaseId: string }) => l.testcaseId === testcase.id)) {
          await api.delete(`/api/bugs/${bug.id}`, { failOnStatusCode: false });
        }
      }
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  // FR-126 / T-463 / AC-095 and D-16: reporting a finding is not submitting an
  // execution result. The ordinary human should be able to continue the draft,
  // including when the saved observation changes while the separate dialog is open.
  for (const surface of ["drawer", "full page"] as const) {
    const inventoryFaults = surface === "drawer" ? ["short inventory", "invalid sibling"] as const : [];
    for (const refresh of ["unchanged", "changed", "unavailable", "malformed", "denied", ...inventoryFaults] as const) {
      test(`execution draft survives defect handoff (${surface}, ${refresh})`, async ({ page }) => {
        const { cycle, testcase } = await setUpCycleWithOneCase(`Execution draft handoff ${surface} ${refresh} ${Date.now()}`);
        const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
        const listPath = `/api/cycles/${cycle.id}/executions`;
        const readBack = async () => {
          const response = await api.get(listPath);
          expect(response.ok(), await response.text()).toBeTruthy();
          const rows = await response.json();
          expect(rows).toHaveLength(1);
          expect(rows[0].testcaseId).toBe(testcase.id);
          return rows[0];
        };
        try {
          const execution = await readBack();
          const me = await api.get("/api/auth/me");
          expect(me.ok(), await me.text()).toBeTruthy();
          const assigneeId = (await me.json()).userId;
          const runPath = `/projects/${ctx.projectId}/cycles/${cycle.id}`;
          if (surface === "drawer") {
            await page.goto(runPath);
            await page.getByRole("button", { name: testcase.title, exact: true }).click();
          } else {
            await page.goto(`${runPath}/execute/${execution.id}`);
          }
          const scope = surface === "drawer" ? executionDrawer(page, testcase.title) : page.locator("form");
          const notes = scope.getByRole("textbox", { name: "Actual Result / Notes", exact: true });
          const status = scope.getByRole("group", { name: "Execution status" });
          const save = scope.getByRole("button", { name: "Save", exact: true });
          await expect(notes).toBeVisible();
          await expect(notes).toHaveValue(execution.actualResult || "");
          const draft = "Unsubmitted observation — retain this while reporting a side finding.";
          await notes.fill(draft);
          await status.getByRole("button", { name: "Passed", exact: true }).click();
          await scope.getByRole("combobox", { name: "Assigned to" }).selectOption(assigneeId);
          await expect(scope.getByText("Unsaved changes. Saved result: Untested. Logging a bug does not save these changes.", { exact: true })).toBeVisible();
          await expect(status.getByRole("button", { name: "Passed", exact: true })).toHaveAttribute("aria-pressed", "true");
          await scope.getByRole("button", { name: "Log bug", exact: true }).click();
          await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();

          if (refresh === "changed") {
            const changed = await api.patch(`${listPath}/${execution.id}`, { data: { status: "Blocked", actualResult: "Independent saved observation" } });
            expect(changed.ok(), await changed.text()).toBeTruthy();
            expect(await readBack()).toMatchObject({ id: execution.id, status: "Blocked", actualResult: "Independent saved observation" });
          }
          const badInventory = refresh === "short inventory" || refresh === "invalid sibling";
          const summaryPath = `**/api/projects/${ctx.projectId}/cycles`;
          if (badInventory) {
            // The linked row is valid in both scenarios. It cannot vouch for other selections.
            await page.route(summaryPath, route => route.fulfill({ json: [{ id: cycle.id, totalCases: 2 }] }));
            if (refresh === "invalid sibling") {
              await page.route(`**${listPath}`, route => route.fulfill({ json: [execution, { id: "other" }] }));
            }
          }
          if (refresh === "unavailable" || refresh === "malformed" || refresh === "denied") {
            await page.route(`**${listPath}`, route => route.request().method() === "GET"
              ? route.fulfill({ status: refresh === "denied" ? 403 : refresh === "malformed" ? 200 : 503, contentType: "application/json", body: refresh === "malformed" ? JSON.stringify([{ id: execution.id }]) : '{"message":"Fixture unavailable"}' })
              : route.continue());
          }
          const bugTitle = `Separate finding ${Date.now()}`;
          await page.getByPlaceholder("Brief summary of the bug…").fill(bugTitle);
          await page.getByRole("button", { name: "Report Bug", exact: true }).click();
          await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();
          if (refresh === "denied") {
            await expect(page.getByRole("alert").filter({ hasText: "no longer available to you" })).toBeVisible();
            await expect(notes).toBeHidden();
            await expect(save).toBeHidden();
            expect(await readBack()).toMatchObject({ id: execution.id, status: execution.status, actualResult: execution.actualResult, assigneeId: execution.assigneeId });
            await page.unroute(`**${listPath}`);
            if (surface === "drawer") {
              await page.getByRole("button", { name: "Retry Run", exact: true }).click();
              await page.getByRole("button", { name: testcase.title, exact: true }).click();
            } else {
              await page.getByRole("button", { name: "Retry execution", exact: true }).click();
            }
            await expect(notes).toHaveValue(execution.actualResult || "");
            await expect(status.getByRole("button", { name: execution.status, exact: true })).toHaveAttribute("aria-pressed", "true");
            await expect(save).toBeEnabled();
          } else if (refresh === "unavailable" || refresh === "malformed" || badInventory) {
            await expect(scope.getByRole("alert").filter({ hasText: "current saved result could not be checked" })).toBeVisible();
            await expect(save).toBeDisabled();
            await expect(notes).toHaveValue(draft);
            await page.unroute(`**${listPath}`);
            if (badInventory) await page.unroute(summaryPath);
            await scope.getByRole("button", { name: "Retry result check" }).click();
          }
          if (refresh === "denied") {
            // No draft or protected controls remain after the authoritative refusal.
          } else if (refresh === "changed") {
            await expect(scope.getByRole("alert").filter({ hasText: "saved result changed" })).toBeVisible();
            await expect(save).toBeDisabled();
            await expect(notes).toHaveValue(draft);
            expect(await readBack()).toMatchObject({ id: execution.id, status: "Blocked", actualResult: "Independent saved observation" });
            await scope.getByRole("button", { name: "Discard draft and use saved result" }).click();
            await expect(notes).toHaveValue("Independent saved observation");
            await expect(status.getByRole("button", { name: "Blocked", exact: true })).toHaveAttribute("aria-pressed", "true");
            await expect(save).toBeEnabled();
          } else {
            await expect(scope.getByText("Unsaved changes. Saved result: Untested. Logging a bug does not save these changes.", { exact: true })).toBeVisible();
            await expect(notes).toHaveValue(draft);
            await expect(status.getByRole("button", { name: "Passed", exact: true })).toHaveAttribute("aria-pressed", "true");
            await expect(scope.getByRole("combobox", { name: "Assigned to" })).toHaveValue(assigneeId);
            const beforeSave = await readBack();
            expect(beforeSave).toMatchObject({ id: execution.id, status: execution.status, actualResult: execution.actualResult, assigneeId: execution.assigneeId });
            await expect(scope.getByLabel("Bug Title", { exact: true })).toHaveValue(bugTitle);
            await save.click();
            await expect.poll(async () => {
              const observed = await readBack();
              return { status: observed.status, actualResult: observed.actualResult, assigneeId: observed.assigneeId };
            }).toEqual({ status: "Passed", actualResult: draft, assigneeId });
          }
          const bugs = await api.get(`/api/projects/${ctx.projectId}/bugs`);
          expect(bugs.ok(), await bugs.text()).toBeTruthy();
          const matches = (await bugs.json()).filter((b: { title: string; links: { executionId?: string }[] }) =>
            b.title === bugTitle && b.links.some(link => link.executionId === execution.id));
          expect(matches).toHaveLength(1);
        } finally {
          await page.unroute(`**${listPath}`);
          await api.dispose();
          await cleanUp(cycle.id, testcase.id);
        }
      });
    }
  }

  test("stale Run inventory holds row and reopened drawer writes until verified recovery", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`Stale inventory write hold ${Date.now()}`);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const listPath = `/api/cycles/${cycle.id}/executions`;
    const summaryPath = `**/api/projects/${ctx.projectId}/cycles`;
    const readBack = async () => {
      const response = await api.get(listPath);
      expect(response.ok(), await response.text()).toBeTruthy();
      const rows = await response.json();
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    let patches = 0;
    let removals = 0;
    try {
      const execution = await readBack();
      await page.route(`**${listPath}/**`, route => {
        if (route.request().method() === "PATCH") patches++;
        return route.continue();
      });
      await page.route(`**/api/cycles/${cycle.id}/testcases/**`, route => {
        if (route.request().method() === "DELETE") removals++;
        return route.continue();
      });
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      const title = page.getByRole("button", { name: testcase.title, exact: true });
      const scope = executionDrawer(page, testcase.title);
      const save = scope.getByRole("button", { name: "Save", exact: true });
      await title.click();
      await scope.getByRole("button", { name: "Log bug", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
      let faultServed = false;
      await page.route(summaryPath, route => {
        faultServed = true;
        return route.fulfill({ json: [{ id: cycle.id, totalCases: 2 }] });
      });
      await page.getByPlaceholder("Brief summary of the bug…").fill(`Stale inventory finding ${Date.now()}`);
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(scope.getByRole("alert").filter({ hasText: "current saved result could not be checked" })).toBeVisible();
      expect(faultServed).toBe(true);
      await page.keyboard.press("Escape");
      await expect(scope).toBeHidden();
      const row = page.getByRole("row").filter({ has: title });
      const inline = executionStatus(page, testcase.title);
      const remove = row.getByTitle("Remove from test run");
      await expect(inline).toBeDisabled();
      await expect(remove).toBeDisabled();
      await title.click();
      await expect(save).toBeDisabled();
      await expect(scope.getByRole("alert").filter({ hasText: "current saved result could not be checked" })).toBeVisible();
      expect(patches).toBe(0);
      expect(removals).toBe(0);
      expect(await readBack()).toMatchObject({ id: execution.id, status: execution.status, actualResult: execution.actualResult });
      await page.unroute(summaryPath);
      await scope.getByRole("button", { name: "Retry result check" }).click();
      await expect(save).toBeEnabled();
      await scope.getByRole("group", { name: "Execution status" }).getByRole("button", { name: "Passed", exact: true }).click();
      await save.click();
      await expect.poll(async () => (await readBack()).status).toBe("Passed");
      expect(patches).toBe(1);
      expect(removals).toBe(0);
      await expect(inline).toBeEnabled();
      await expect(remove).toBeEnabled();
    } finally {
      await page.unroute(summaryPath);
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  // Association readback is independent of the saved execution result. A failed list
  // must not imply the persisted links vanished or invite an unlink of unverified evidence.
  for (const fault of ["503", "malformed", "403"] as const) {
    test(`full execution distinguishes unavailable linked bugs from absence (${fault})`, async ({ page }) => {
      const { cycle, testcase } = await setUpCycleWithOneCase(`Linked bug recovery ${fault} ${Date.now()}`);
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      const bugsPath = `/api/projects/${ctx.projectId}/bugs`;
      const routePattern = `**${bugsPath}**`;
      const listPath = `/api/cycles/${cycle.id}/executions`;
      const knownTitle = `Known linked bug ${Date.now()}`;
      const newTitle = `New linked bug ${Date.now()}`;
      try {
        const before = await api.get(listPath);
        expect(before.ok(), await before.text()).toBeTruthy();
        const [execution] = await before.json();
        const created = await api.post(bugsPath, { data: {
          title: knownTitle, links: [{ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }],
        } });
        expect(created.ok(), await created.text()).toBeTruthy();
        await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
        const form = page.locator("form");
        await expect(form.getByLabel("Bug Title", { exact: true })).toHaveValue(knownTitle);
        const notes = form.getByRole("textbox", { name: "Actual Result / Notes", exact: true });
        await notes.fill("Keep this unsaved observation");
        await form.getByRole("button", { name: "Log bug", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeVisible();
        let served = 0;
        await page.route(routePattern, route => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === bugsPath && url.searchParams.get("testcaseId") === testcase.id && url.searchParams.get("cycleId") === cycle.id) {
            served++;
            return route.fulfill({ status: fault === "malformed" ? 200 : Number(fault), json: fault === "malformed" ? [{ links: null }] : { message: "Fixture unavailable" } });
          }
          return route.continue();
        });
        await page.getByPlaceholder("Brief summary of the bug…").fill(newTitle);
        await page.getByRole("button", { name: "Report Bug", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();
        const unavailable = form.getByRole("region", { name: "Linked bugs unavailable" });
        await expect(unavailable.getByRole("alert")).toContainText("Linked bugs could not be checked");
        expect(served).toBeGreaterThan(0);
        await expect(form.getByRole("button", { name: /^Unlink / })).toHaveCount(0);
        await expect(notes).toHaveValue("Keep this unsaved observation");
        const read = await api.get(bugsPath);
        expect(read.ok(), await read.text()).toBeTruthy();
        const links = (await read.json()).filter((bug: { title: string; links: { executionId: string }[] }) =>
          [knownTitle, newTitle].includes(bug.title) && bug.links.some(link => link.executionId === execution.id));
        expect(links.map((bug: { title: string }) => bug.title).sort()).toEqual([knownTitle, newTitle].sort());
        const stillSaved = await api.get(listPath);
        expect(stillSaved.ok(), await stillSaved.text()).toBeTruthy();
        expect((await stillSaved.json())[0]).toMatchObject({ id: execution.id, status: execution.status, actualResult: execution.actualResult, assigneeId: execution.assigneeId });
        await page.unroute(routePattern);
        await unavailable.getByRole("button", { name: "Retry linked bugs" }).click();
        await expect(unavailable).toBeHidden();
        await expect(form.getByRole("button", { name: `Unlink ${knownTitle}`, exact: true })).toBeVisible();
        await expect(form.getByRole("button", { name: `Unlink ${newTitle}`, exact: true })).toBeVisible();
        await expect(notes).toHaveValue("Keep this unsaved observation");
      } finally {
        await page.unroute(routePattern);
        const response = await api.get(bugsPath);
        if (response.ok()) for (const bug of await response.json()) {
          if ([knownTitle, newTitle].includes(bug.title)) await api.delete(`/api/bugs/${bug.id}`, { failOnStatusCode: false });
        }
        await api.dispose();
        await cleanUp(cycle.id, testcase.id);
      }
    });
  }

  // Existing FR-126 / T-463 / AC-095 / D-16 owner: initial entry is a separate
  // trust boundary from the post-defect refresh above. Intercept browser reads
  // only; independent API reads observe the actual persisted execution.
  for (const fault of ["unsupported status", "missing notes", "duplicate first", "duplicate last"] as const) {
    test(`execution initial entry rejects invalid saved evidence (${fault}) and retries before Save`, async ({ page }) => {
      const { cycle, testcase } = await setUpCycleWithOneCase(`Execution initial entry ${fault} ${Date.now()}`);
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      const listPath = `/api/cycles/${cycle.id}/executions`;
      const listRoute = `**${listPath}`;
      const readBack = async () => {
        const response = await api.get(listPath);
        expect(response.ok(), await response.text()).toBeTruthy();
        const rows = await response.json();
        expect(rows).toHaveLength(1);
        expect(rows[0].testcaseId).toBe(testcase.id);
        return rows[0];
      };
      try {
        const execution = await readBack();
        const saved = { id: execution.id, status: execution.status, actualResult: execution.actualResult, assigneeId: execution.assigneeId };
        const changed = { ...execution, status: execution.status === "Passed" ? "Blocked" : "Passed" };
        const rows = fault === "unsupported status" ? [{ ...execution, status: "UNKNOWN" }]
          : fault === "missing notes" ? [{ ...execution, actualResult: undefined }]
          : fault === "duplicate first" ? [changed, execution] : [execution, changed];
        const writeRoute = `**${listPath}/${execution.id}`;
        let invalidReads = 0;
        let writeAttempts = 0;
        let allowSave = false;
        await page.route(listRoute, route => {
          if (route.request().method() !== "GET") return route.continue();
          invalidReads += 1;
          return route.fulfill({ json: rows });
        });
        await page.route(writeRoute, route => {
          if (route.request().method() !== "PATCH") return route.continue();
          writeAttempts += 1;
          return allowSave ? route.continue() : route.abort();
        });
        await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
        await expect.poll(() => invalidReads).toBeGreaterThan(0);
        await expect(page.getByRole("region", { name: "Execution unavailable" })).toBeVisible();
        await expect(page.getByRole("alert").filter({ hasText: "This execution is unavailable in the selected Run." })).toBeVisible();
        await expect(page.getByRole("textbox", { name: "Actual Result / Notes", exact: true })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
        expect(writeAttempts).toBe(0);
        expect(await readBack()).toMatchObject(saved);

        // Recover with the existing authorized GET, not with a new editor or draft.
        await page.unroute(listRoute);
        await page.getByRole("button", { name: "Retry execution", exact: true }).click();
        const form = page.locator("form");
        const notes = form.getByRole("textbox", { name: "Actual Result / Notes", exact: true });
        const status = form.getByRole("group", { name: "Execution status" });
        const save = form.getByRole("button", { name: "Save", exact: true });
        await expect(notes).toHaveValue(execution.actualResult || "");
        await expect(status.getByRole("button", { name: execution.status, exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(save).toBeEnabled();
        expect(writeAttempts).toBe(0);
        expect(await readBack()).toMatchObject(saved);

        const observation = "Verified saved basis after recovery.";
        await notes.fill(observation);
        await status.getByRole("button", { name: "Passed", exact: true }).click();
        allowSave = true;
        await save.click();
        await expect.poll(async () => {
          const result = await readBack();
          return { id: result.id, status: result.status, actualResult: result.actualResult, assigneeId: result.assigneeId };
        }).toEqual({ id: execution.id, status: "Passed", actualResult: observation, assigneeId: execution.assigneeId });
        expect(writeAttempts).toBe(1);
        await page.unroute(writeRoute);
      } finally {
        await page.unroute(listRoute);
        await api.dispose();
        await cleanUp(cycle.id, testcase.id);
      }
    });
  }

  test("EXE-U-32 the run Log Bug modal asks for severity and priority, like the Bugs page", { tag: '@tesbo.testId("TES-TC-1336")' }, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Log Bug Fields ${Date.now()}`);
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await expect(page.getByText(testcase.title).first()).toBeVisible();

      // The inline status control is a <select>, and marking Failed is what opens this modal — the
      // same pattern the passing tests at the top of this file use.
      await executionStatus(page, testcase.title).selectOption("Failed");

      await expect(page.getByText("Report a Bug", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Severity")).toBeVisible();
      await expect(page.getByLabel("Bug priority")).toBeVisible();
      // Same as the Bugs page: both open on "Not selected", with no preselected value.
      await expect(page.getByLabel("Severity")).toHaveValue("");
      await expect(page.getByLabel("Bug priority")).toHaveValue("");
      await expect(page.getByLabel("Severity").locator("option").first()).toHaveText("Not selected");
      await expect(page.getByLabel("Bug priority").locator("option").first()).toHaveText("Not selected");
      // Not required any more, so the label carries no required marker.
      await expect(page.getByText("Severity *")).toHaveCount(0);
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  /*
   * "[Test Run] Assignee field is missing while logging a bug from Test run" — the run's Log Bug
   * modal (shared by the run drawer and the full execute page via useLogBugDialog) collected a
   * title, description, severity and priority but had no way to assign the bug to anyone on
   * creation, even though the standalone Bugs page (BUG-U-24 in ui/bugs.spec.ts) and the backend's
   * assigneeId support (api/bugs.spec.ts "bug assignee") already existed. "Assign to" was simply
   * never wired into this dialog. These three cover the field appearing (with the right default and
   * scope), and actually persisting on the bug created from both entry points into the shared modal.
   */
  test("EXE-U-33 the run Log Bug modal offers Assign to, defaulting to Unassigned, only on the new-bug path", { tag: '@tesbo.testId("TES-TC-1920")' }, async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Log Bug Assignee Fields ${Date.now()}`);
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await expect(page.getByText(testcase.title).first()).toBeVisible();
      await executionStatus(page, testcase.title).selectOption("Failed");
      await expect(page.getByText("Report a Bug", { exact: true })).toBeVisible();

      const assign = page.getByLabel("Assign to");
      await expect(assign).toBeVisible();
      await expect(assign).toHaveValue("");

      // "Yes, link existing" links an already-described bug/ticket — it carries its own assignee
      // already, so this dialog must not offer to set one for it.
      await page.getByRole("button", { name: "Yes, link existing" }).click();
      await expect(page.getByLabel("Assign to")).toBeHidden();

      await page.getByRole("button", { name: "No, log a new one" }).click();
      await expect(page.getByLabel("Assign to")).toBeVisible();
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("EXE-U-34 assigning from the run drawer's Log Bug modal persists on the created bug", { tag: '@tesbo.testId("TES-TC-1921")' }, async ({ page }) => {
    const title = `UI Log Bug Assignee Drawer ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await expect(page.getByText(testcase.title).first()).toBeVisible();
      await executionStatus(page, testcase.title).selectOption("Failed");
      await expect(page.getByText("Report a Bug", { exact: true })).toBeVisible();

      await page.getByLabel("Assign to").selectOption(me.userId);
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(page.getByText("Report a Bug", { exact: true })).toBeHidden();

      const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
      const created = bugs.find((b: { links?: { testcaseId: string }[] }) =>
        b.links?.some((l) => l.testcaseId === testcase.id),
      );
      expect(created, "the bug filed from this run must be findable via its link back to the testcase").toBeTruthy();
      expect(created.assigneeId).toBe(me.userId);
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("EXE-U-35 assigning from the full execute page's Log Bug modal also persists on the created bug", { tag: '@tesbo.testId("TES-TC-1922")' }, async ({ page }) => {
    const title = `UI Log Bug Assignee Execute ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const me = await (await api.get("/api/auth/me")).json();
      const beforeResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
      expect(beforeResponse.ok(), await beforeResponse.text()).toBeTruthy();
      const before = await beforeResponse.json();
      expect(before).toHaveLength(1);
      const [execution] = before;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}/execute/${execution.id}`);
      await page.getByRole("button", { name: "Failed", exact: true }).first().click();
      // A local status choice is unsaved. The baseline page's explicit Log bug action owns
      // opening this modal; linking a finding must preserve the recorded execution result.
      await page.getByRole("button", { name: "Log bug", exact: true }).click();
      await expect(page.getByText("Report a Bug", { exact: true })).toBeVisible();

      await page.getByLabel("Assign to").selectOption(me.userId);
      await page.getByRole("button", { name: "Report Bug", exact: true }).click();
      await expect(page.getByText("Report a Bug", { exact: true })).toBeHidden();

      const bugs = await (await api.get(`/api/projects/${ctx.projectId}/bugs`)).json();
      const created = bugs.find((b: { links?: { testcaseId: string }[] }) =>
        b.links?.some((l) => l.testcaseId === testcase.id),
      );
      expect(created, "the bug filed from this run must be findable via its link back to the testcase").toBeTruthy();
      expect(created.assigneeId).toBe(me.userId);
      expect(created.links).toEqual(expect.arrayContaining([
        expect.objectContaining({ testcaseId: testcase.id, cycleId: cycle.id, executionId: execution.id }),
      ]));
      const afterResponse = await api.get(`/api/cycles/${cycle.id}/executions`);
      expect(afterResponse.ok(), await afterResponse.text()).toBeTruthy();
      expect(await afterResponse.json()).toEqual(before);
    } finally {
      await api.dispose();
      await cleanUp(cycle.id, testcase.id);
    }
  });
});


/*
 * The evidence viewer, and the automation provenance on a run (Basecamp 10189985971).
 *
 * These are the UI half of section 5. Before this card the backend had served
 * POST/GET /api/cycles/:cycleId/executions/:executionId/attachments since the bug-evidence work
 * and NOTHING in the frontend called either -- so evidence was storable, billed against the
 * workspace's storage allowance, and invisible in the product. There was not even a download route.
 * An automated run's screenshots and traces would have been write-only without this.
 */
test.describe("execution evidence and automation provenance", () => {
  /** Drives the automation ingest to produce a real automated run with a failure and evidence. */
  async function seedAutomatedRun(label: string, status = "fail") {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      const testcase = await createApprovedTestcase(api, ctx.projectId, { title: `UI Automation ${label} ${Date.now()}` });

      const base = `/api/projects/${ctx.projectId}/automation`;
      const created = await api.post(`${base}/runs`, {
        data: {
          name: `UI Automation Run ${label} ${Date.now()}`,
          triggeredBy: "github-actions",
          branch: "release/ui-evidence",
          commitSha: "abc1234def5678",
          buildUrl: "https://github.com/acme/web/actions/runs/99",
          caseIds: [testcase.externalId],
        },
      });
      expect(created.ok(), await created.text()).toBeTruthy();
      const run = await created.json();
      expect(run.runId).toMatch(/^[0-9a-f-]{36}$/);

      const result = await api.post(`${base}/runs/${run.runId}/results`, {
        data: {
          caseId: testcase.externalId,
          status,
          durationMs: 2500,
          retryCount: 2,
          errorMessage: "AssertionError: expected the cart to be empty",
        },
      });
      expect(result.ok(), await result.text()).toBeTruthy();

      // A 1x1 PNG, so the viewer has a real image to render.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
        "base64",
      );
      const screenshot = await api.post(`${base}/runs/${run.runId}/results/${testcase.externalId}/evidence`, {
        multipart: {
          kind: "screenshot",
          files: { name: "cart-failure.png", mimeType: "image/png", buffer: png },
        },
      });
      expect(screenshot.ok(), await screenshot.text()).toBeTruthy();
      const trace = await api.post(`${base}/runs/${run.runId}/results/${testcase.externalId}/evidence`, {
        multipart: {
          kind: "trace",
          files: { name: "cart-trace.zip", mimeType: "application/zip", buffer: Buffer.from("PKtrace") },
        },
      });
      expect(trace.ok(), await trace.text()).toBeTruthy();
      return { runId: run.runId as string, testcase };
    } finally {
      await api.dispose();
    }
  }

  test("an open automated run can be closed as incomplete from the run screen", async ({ page }) => {
    const { runId, testcase } = await seedAutomatedRun("close-incomplete");
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);
      // The generic writer refuses automation runs; showing that button would strand the run after
      // a reporter crash. The automation-owned close is the only recoverable screen action.
      await expect(page.getByRole("button", { name: "Mark Completed", exact: true })).toHaveCount(0);
      // Adding cases to an open automation run is still supported by the generic owner.
      await expect(page.getByRole("button", { name: "Add Test Cases", exact: true })).toBeVisible();
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByRole("button", { name: "Close as incomplete", exact: true }).click();
      await expect(page.getByRole("button", { name: "Close as incomplete", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Reopen", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Add Test Cases", exact: true })).toHaveCount(0);
      // The visible distinction is the Incomplete badge; status alone still reads Completed.
      await expect(page.getByText("Incomplete", { exact: true })).toBeVisible();

      const detail = await (await api.get(`/api/projects/${ctx.projectId}/automation/runs/${runId}`)).json();
      expect(detail).toMatchObject({ status: "Completed", closeStatus: "incomplete" });
      expect(detail.closedAt, "an interrupted run must have an authoritative closure timestamp").toBeTruthy();
      expect(detail.summary.failed).toBe(1);
    } finally {
      await api.dispose();
      await cleanUp(runId, testcase.id);
    }
  });

  for (const surface of ["drawer", "full page"]) {
    for (const mode of ["new", "existing"]) {
      test(`a finalized Passed execution keeps its verdict and shows a ${mode} bug in the ${surface}`, async ({ page }) => {
        const { runId, testcase } = await seedAutomatedRun(`sealed-${mode}`, "pass");
        const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
        let existingBugId = "";
        try {
          const close = await api.patch(`/api/projects/${ctx.projectId}/automation/runs/${runId}/close`, {
            data: { status: "completed" }
          });
          expect(close.ok(), await close.text()).toBeTruthy();
          const before = await (await api.get(`/api/cycles/${runId}/executions`)).json();
          const execution = (before.list ?? before)[0];
          expect(execution.status).toBe("Passed");
          const bugTitle = `E2E Sealed UI Bug ${mode} ${Date.now()}`;
          if (mode === "existing") {
            const response = await api.post(`/api/projects/${ctx.projectId}/bugs`, { data: { title: bugTitle } });
            expect(response.ok(), await response.text()).toBeTruthy();
            existingBugId = (await response.json()).id;
          }

          const url = `/projects/${ctx.projectId}/cycles/${runId}`;
          await page.goto(surface === "drawer" ? url : `${url}/execute/${execution.id}`);
          if (surface === "drawer") await page.getByRole("button", { name: testcase.title, exact: true }).click();
          await page.getByRole("button", { name: "Log bug", exact: true }).filter({ hasText: /^Log bug$/ }).click();
          await expect(page.getByText("Test case marked as Failed", { exact: true })).toHaveCount(0);
          if (mode === "new") {
            await page.getByPlaceholder("Brief summary of the bug…").fill(bugTitle);
            await page.getByRole("button", { name: "Report Bug", exact: true }).click();
          } else {
            await page.getByRole("button", { name: "Yes, link existing" }).click();
            await page.getByRole("button", { name: "Existing Tesbo bug", exact: true }).click();
            await page.getByRole("button", { name: "Choose an existing bug…" }).click();
            const picker = page.getByTestId("existing-bug-picker");
            await picker.getByPlaceholder("Search bugs by title…").fill(bugTitle);
            await picker.getByText(bugTitle, { exact: true }).click();
            await picker.getByRole("button", { name: "Add Selected (1)", exact: true }).click();
            await page.getByRole("button", { name: "Link Bug", exact: true }).click();
          }
          await expect(page.getByRole("heading", { name: "Report a Bug" })).toBeHidden();
          await expect(page.getByLabel("Bug Title", { exact: true })).toBeVisible();
          await expect(page.getByLabel("Bug Key", { exact: true })).toBeVisible();
          await expect(page.getByLabel("Bug Title", { exact: true })).toHaveValue(bugTitle);
          // An active Passed status button proves the local state was not forced to Failed.
          await expect(page.getByRole("button", { name: "Passed", exact: true })).toHaveClass(/bg-\[var\(--success\)\]/);
          expect(await (await api.get(`/api/cycles/${runId}/executions`)).json()).toEqual(before);
          await page.reload();
          if (surface === "drawer") await page.getByRole("button", { name: testcase.title, exact: true }).click();
          await expect(page.getByLabel("Bug Title", { exact: true })).toBeVisible();
          await expect(page.getByLabel("Bug Key", { exact: true })).toBeVisible();
          await expect(page.getByLabel("Bug Title", { exact: true })).toHaveValue(bugTitle);
          await expect(page.getByRole("button", { name: "Passed", exact: true })).toHaveClass(/bg-\[var\(--success\)\]/);
        } finally {
          if (existingBugId) await api.delete(`/api/bugs/${existingBugId}`, { failOnStatusCode: false });
          await api.dispose();
          await cleanUp(runId, testcase.id);
        }
      });
    }
  }

  test("an automated run shows its provenance, and the drawer shows the failure and its evidence", { tag: '@tesbo.testId("TES-TC-1337")' }, async ({
    page,
  }) => {
    const { runId, testcase } = await seedAutomatedRun("evidence");
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);

      // Provenance strip: how the run was produced, and the commit it ran against. Renders nothing
      // at all on a manual run, which is why it is asserted on an automated one.
      await expect(page.getByTitle(/reported by an automation SDK/i).first()).toBeVisible();
      await expect(page.getByText("release/ui-evidence")).toBeVisible();
      await expect(page.getByText("abc1234", { exact: false }).first()).toBeVisible();
      await expect(page.getByRole("link", { name: /^Build/ })).toBeVisible();

      // Open the result's drawer.
      await page.getByText(testcase.title).first().click();

      // The framework's own failure text, kept separate from Actual Result -- that field is the
      // tester's prose and the ingest never writes it.
      await expect(page.getByText("Failure reported by automation")).toBeVisible();
      await expect(page.getByText(/AssertionError: expected the cart to be empty/)).toBeVisible();
      // Retries are a flakiness signal even on a result that eventually passed.
      await expect(page.getByText("2 retries")).toBeVisible();

      // Evidence, grouped by kind: the screenshot renders inline, the trace gets its own viewer.
      await expect(page.getByText("Evidence(2)", { exact: true })).toBeVisible();
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();
      await expect(page.getByText("cart-trace.zip")).toBeVisible();

      /*
       * A trace used to be a named download link, and this assertion pinned that presentation. It
       * is now the viewer card below (a .zip in the Downloads folder needs `npx playwright
       * show-trace` to be worth anything), so the expectation moved with the product — the archive
       * itself is still one click away, which is what this checks.
       */
      const traceDownload = page.getByRole("link", { name: /Download \.zip/ });
      await expect(traceDownload).toHaveAttribute(
        "href",
        new RegExp(`/api/cycles/${runId}/executions/[0-9a-f-]{36}/attachments/[0-9a-f-]{36}/download$`),
      );
    } finally {
      await cleanUp(runId, testcase.id);
    }
  });

  test("opening a result fetches its evidence once, and stops", async ({ page }) => {
    /*
     * The regression for a drawer that never left "Loading evidence…".
     *
     * ExecutionEvidencePanel took its onCountChange prop as a dependency of the fetch callback, and
     * this drawer passes an inline arrow that calls setExecutions(prev => prev.map(...)) — a new
     * array every time. So reporting the count re-rendered the parent, which produced a new
     * callback, a new `load`, and a re-fired effect: fetch, report, re-render, fetch, for as long as
     * the drawer stayed open. Evidence did appear, for the few milliseconds between one fetch
     * resolving and the next starting, which is why the assertions above pass either way and this
     * one is about the request count instead.
     *
     * Counted rather than timed: "still loading after N seconds" would only ever be flaky, while a
     * second request to the same endpoint is the defect itself, unambiguously.
     */
    const { runId, testcase } = await seedAutomatedRun("loop");
    try {
      const evidenceRequests: string[] = [];
      page.on("request", (request) => {
        // The list endpoint only — the download/trace-link calls the panel makes are legitimate.
        if (/\/executions\/[0-9a-f-]{36}\/attachments(\?|$)/.test(request.url())) {
          evidenceRequests.push(request.url());
        }
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);
      await page.getByText(testcase.title).first().click();

      // The panel has to have actually loaded before a count of its requests means anything.
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);

      // Long enough for the loop to have made many more: each iteration was one round trip.
      await page.waitForTimeout(3000);
      expect(
        evidenceRequests.length,
        `the drawer refetched evidence ${evidenceRequests.length} times; it must settle after one`,
      ).toBe(1);

      // And it settled showing the evidence, not the spinner.
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);
      await expect(page.getByText("Evidence(2)", { exact: true })).toBeVisible();
    } finally {
      await cleanUp(runId, testcase.id);
    }
  });

  /*
   * "[Test Runs] Evidence section flickers while loading in Test Case Detail View."
   *
   * The loop above is fixed and pinned by the previous test, but `load()` still unconditionally set
   * `loading` back to true on every call, including the refetch that follows every upload — and
   * never cleared `files` first. So each refetch tore the already-rendered evidence back down to the
   * "Loading evidence…" placeholder (with the header's stale count still showing above it) and then
   * rebuilt it, every single time evidence was added. Fixed by only showing that placeholder before
   * the panel's first fetch has completed; a later refetch now leaves whatever is already on screen
   * in place until the new data actually arrives.
   *
   * Each of the three specs below holds the post-upload GET open with page.route so the assertions
   * land while that refetch is actually in flight, rather than racing a real one.
   */
  test("uploading more evidence keeps what's already shown, instead of flashing back to the loading placeholder", async ({
    page,
  }) => {
    const { runId, testcase } = await seedAutomatedRun("upload-no-flicker");
    try {
      let getCount = 0;
      await page.route(/\/executions\/[0-9a-f-]{36}\/attachments(\?|$)/, async (route) => {
        if (route.request().method() === "GET") {
          getCount++;
          if (getCount > 1) await new Promise((resolve) => setTimeout(resolve, 700));
        }
        await route.continue();
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);
      await page.getByText(testcase.title).first().click();
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();

      await page.locator('input[type="file"]').setInputFiles({
        name: "extra-note.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("second file"),
      });

      // The refetch triggered by the upload is held open by the route above. While it's in flight,
      // the evidence already on screen (and the upload's own progress state) must stay put.
      await expect(page.getByText("Uploading…")).toBeVisible();
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);

      await expect(page.getByText("extra-note.txt")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);
      expect(getCount, "expected exactly one refetch after the upload").toBe(2);
    } finally {
      await cleanUp(runId, testcase.id);
    }
  });

  test("uploading the first piece of evidence for a result with none does not flash the loading placeholder", async ({
    page,
  }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase(`UI Evidence First Upload ${Date.now()}`);
    try {
      let getCount = 0;
      await page.route(/\/executions\/[0-9a-f-]{36}\/attachments(\?|$)/, async (route) => {
        if (route.request().method() === "GET") {
          getCount++;
          if (getCount > 1) await new Promise((resolve) => setTimeout(resolve, 700));
        }
        await route.continue();
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await page.getByText(testcase.title).first().click();
      await expect(page.getByText(/No evidence attached/)).toBeVisible();

      await page.locator('input[type="file"]').setInputFiles({
        name: "first-shot.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
          "base64",
        ),
      });

      // Empty-state edge case of the same defect: the "No evidence attached" message must stay put
      // through the refetch too, rather than flashing to the loading placeholder in between.
      await expect(page.getByText("Uploading…")).toBeVisible();
      await expect(page.getByText(/No evidence attached/)).toBeVisible();
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);

      await expect(page.getByRole("img", { name: "first-shot.png" })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(/No evidence attached/)).toHaveCount(0);
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  test("a failed refresh after upload keeps existing evidence visible and reports the error, without flickering", async ({
    page,
  }) => {
    const { runId, testcase } = await seedAutomatedRun("upload-refresh-error");
    try {
      let getCount = 0;
      await page.route(/\/executions\/[0-9a-f-]{36}\/attachments(\?|$)/, async (route) => {
        if (route.request().method() === "GET") {
          getCount++;
          if (getCount > 1) {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "boom" }),
            });
            return;
          }
        }
        await route.continue();
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);
      await page.getByText(testcase.title).first().click();
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();

      // The upload itself (a plain POST) still succeeds; only the follow-up GET that refreshes the
      // list fails, which is the case this error-handling path exists for.
      await page.locator('input[type="file"]').setInputFiles({
        name: "extra-note.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("second file"),
      });

      await expect(page.getByText("Couldn't load evidence for this result.")).toBeVisible({ timeout: 10_000 });
      // A failed refresh must not discard evidence that was already showing.
      await expect(page.getByText("Previously loaded evidence is shown below.")).toBeVisible();
      await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();
      await expect(page.getByText("Loading evidence…")).toHaveCount(0);
    } finally {
      await cleanUp(runId, testcase.id);
    }
  });

  // The actual native list is nonempty. A transport failure or malformed success
  // must not become a false empty state or overwrite the drawer's evidence count.
  for (const { surface, fault } of [
    { surface: "drawer", fault: "http" },
    { surface: "full page", fault: "missing-list" },
    { surface: "drawer", fault: "inconsistent-total" },
    { surface: "full page", fault: "null-member" },
    { surface: "drawer", fault: "duplicate-identity" },
    { surface: "drawer", fault: "negative-size" },
    { surface: "full page", fault: "non-numeric-size" },
    { surface: "drawer", fault: "unsafe-size" },
  ] as const) {
    const title = fault === "http" || fault === "missing-list"
      ? "an unavailable evidence list is not empty and can be retried in the " + surface
      : "an invalid evidence population (" + fault + ") is unavailable and can be retried in the " + surface;
    test(title, async ({ page }) => {
      const { runId, testcase } = await seedAutomatedRun("unavailable-" + surface);
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      try {
        const response = await api.get("/api/cycles/" + runId + "/executions");
        expect(response.ok(), await response.text()).toBeTruthy();
        const rows = await response.json();
        const execution = (rows.list ?? rows)[0];
        const endpoint = "/api/cycles/" + runId + "/executions/" + execution.id + "/attachments";
        const before = await api.get(endpoint);
        expect(before.ok(), await before.text()).toBeTruthy();
        const population = await before.json();
        expect(population.list).toHaveLength(2);
        expect(population.total).toBe(2);
        expect(new Set(population.list.map((file: { id: string }) => file.id)).size).toBe(2);
        // The real wire read may represent BIGINT sizes as numbers or decimal strings.
        // Verify the seeded byte lengths independently of the malformed response.
        const sizes = Object.fromEntries(population.list.map((file: { fileName: string; fileSize: unknown }) =>
          [file.fileName, String(file.fileSize)]));
        expect(sizes).toEqual({ "cart-failure.png": "70", "cart-trace.zip": "7" });
        let reads = 0;
        await page.route("**" + endpoint, async route => {
          if (route.request().method() === "GET" && ++reads === 1) {
            const malformed = fault === "missing-list" ? { total: 2 }
              : fault === "inconsistent-total" ? { list: [], total: 2 }
              : fault === "null-member" ? { list: [population.list[0], null], total: 2 }
              : fault === "duplicate-identity" ? { list: [population.list[0], population.list[0]], total: 2 }
              : { list: [{ ...population.list[0], fileSize: fault === "negative-size" ? -2
                  : fault === "non-numeric-size" ? "invalid" : "9007199254740993" }, population.list[1]], total: 2 };
            await route.fulfill(fault === "http"
              ? { status: 500, json: { error: "fixture list unavailable" } }
              : { status: 200, json: malformed });
            return;
          }
          await route.continue();
        });
        const url = "/projects/" + ctx.projectId + "/cycles/" + runId;
        await page.goto(surface === "drawer" ? url : url + "/execute/" + execution.id);
        if (surface === "drawer") await page.getByRole("button", { name: testcase.title, exact: true }).click();
        await expect(page.getByText("Couldn't load evidence for this result.")).toBeVisible();
        await expect(page.getByText(/No evidence attached/)).toHaveCount(0);
        await expect(page.getByRole("img", { name: "cart-failure.png" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Retry evidence", exact: true })).toBeEnabled();
        await page.getByRole("button", { name: "Retry evidence", exact: true }).click();
        await expect(page.getByRole("img", { name: "cart-failure.png" })).toBeVisible();
        await expect(page.getByText("Evidence(2)", { exact: true })).toBeVisible();
        await expect(page.getByText("Couldn't load evidence for this result.")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Retry evidence", exact: true })).toHaveCount(0);
        expect(reads).toBe(2);
      } finally {
        await api.dispose();
        await cleanUp(runId, testcase.id);
      }
    });
  }

  test("a failed refresh after the first upload does not claim the result has no evidence", async ({ page }) => {
    const { cycle, testcase } = await setUpCycleWithOneCase("UI Evidence Unknown After Upload " + Date.now());
    try {
      let reads = 0;
      await page.route(/\/executions\/[0-9a-f-]{36}\/attachments(\?|$)/, async route => {
        if (route.request().method() === "GET" && ++reads === 2) {
          await route.fulfill({ status: 500, json: { error: "fixture refresh unavailable" } });
          return;
        }
        await route.continue();
      });
      await page.goto("/projects/" + ctx.projectId + "/cycles/" + cycle.id);
      await page.getByRole("button", { name: testcase.title, exact: true }).click();
      await expect(page.getByText(/No evidence attached/)).toBeVisible();
      await page.locator('input[type="file"]').setInputFiles({
        name: "first-note.txt", mimeType: "text/plain", buffer: Buffer.from("first evidence")
      });
      await expect(page.getByText("Couldn't load evidence for this result.")).toBeVisible();
      await expect(page.getByText(/No evidence attached/)).toHaveCount(0);
      await page.getByRole("button", { name: "Retry evidence", exact: true }).click();
      await expect(page.getByText("first-note.txt", { exact: true })).toBeVisible();
      await expect(page.getByText(/No evidence attached/)).toHaveCount(0);
      await expect(page.getByText("Couldn't load evidence for this result.")).toHaveCount(0);
      expect(reads).toBe(3);
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });

  // The shared API deduplicates identical GETs unless a caller owns its cancellation signal.
  // Hold the initial native empty snapshot across a real upload. The post-upload refresh
  // must issue its own GET, cancel the obsolete one, and show the actual persisted attachment.
  for (const surface of ["drawer", "full page"] as const) {
    test("upload refresh supersedes an outstanding evidence read in the " + surface, async ({ page }) => {
      const { cycle, testcase } = await setUpCycleWithOneCase("UI Evidence Supersession " + Date.now());
      const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
      let releaseOld!: () => void;
      const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
      let endpoint = "";
      let captured = false, reads = 0, uploads = 0, oldAborted = false;
      try {
        const response = await api.get("/api/cycles/" + cycle.id + "/executions");
        expect(response.ok(), await response.text()).toBeTruthy();
        const rows = await response.json();
        const execution = (rows.list ?? rows)[0];
        endpoint = "/api/cycles/" + cycle.id + "/executions/" + execution.id + "/attachments";
        const baseline = await api.get(endpoint);
        expect(baseline.ok(), await baseline.text()).toBeTruthy();
        expect((await baseline.json()).list).toEqual([]);
        page.on("requestfailed", request => {
          if (request.method() === "GET" && request.url().endsWith(endpoint)) oldAborted = true;
        });
        await page.route("**" + endpoint, async route => {
          if (route.request().method() === "POST") uploads++;
          if (route.request().method() === "GET" && ++reads === 1) {
            const snapshot = await route.fetch();
            expect(snapshot.ok()).toBeTruthy();
            expect((await snapshot.json()).list).toEqual([]);
            captured = true;
            await oldGate;
            // A canceled browser request may no longer accept fulfillment.
            try { await route.fulfill({ response: snapshot }); }
            catch (error) { if (!oldAborted && !page.isClosed()) throw error; }
            return;
          }
          await route.continue();
        });
        const url = "/projects/" + ctx.projectId + "/cycles/" + cycle.id;
        await page.goto(surface === "drawer" ? url : url + "/execute/" + execution.id);
        if (surface === "drawer") await page.getByRole("button", { name: testcase.title, exact: true }).click();
        await expect.poll(() => captured).toBe(true);
        await expect(page.getByText("Loading evidence…")).toBeVisible();
        await page.locator('input[type="file"]').setInputFiles({
          name: "superseding-note.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic evidence")
        });
        // The old browser response remains held here; do not allow its completion to satisfy
        // either the fresh-read prerequisite or the visible file assertion.
        await expect.poll(() => reads).toBe(2);
        await expect(page.getByText("superseding-note.txt", { exact: true })).toBeVisible();
        const current = await api.get(endpoint);
        expect(current.ok(), await current.text()).toBeTruthy();
        expect((await current.json()).list.map((file: { fileName: string }) => file.fileName)).toEqual(["superseding-note.txt"]);
        await expect.poll(() => oldAborted).toBe(true);
        releaseOld();
        await page.unrouteAll({ behavior: "wait" });
        await expect(page.getByText("superseding-note.txt", { exact: true })).toBeVisible();
        await expect(page.getByText("Evidence(1)", { exact: true })).toBeVisible();
        await expect(page.getByText(/No evidence attached/)).toHaveCount(0);
        await expect(page.getByText("Couldn't load evidence for this result.")).toHaveCount(0);
        expect(uploads).toBe(1);
        expect(reads).toBe(2);
      } finally {
        releaseOld();
        await page.unrouteAll({ behavior: "wait" });
        await api.dispose();
        await cleanUp(cycle.id, testcase.id);
      }
    });
  }

  test("a trace opens in the viewer, in place and in a new tab", async ({ page }) => {
    const { runId, testcase } = await seedAutomatedRun("trace");
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${runId}`);
      await page.getByText(testcase.title).first().click();

      const card = page.getByTestId("trace-viewer");
      await expect(card).toBeVisible();
      await expect(card.getByText("Playwright Trace")).toBeVisible();
      await expect(card.getByText("cart-trace.zip")).toBeVisible();

      /*
       * Both controls point at Playwright's hosted viewer, loaded with a signed link back to our
       * own API — the viewer fetches the archive itself, cross-origin and without cookies, so a
       * session-authorized download URL would be no use to it.
       */
      const newTab = card.getByTestId("trace-open-tab");
      await expect(newTab).toBeVisible();
      const href = await newTab.getAttribute("href");
      expect(href).toContain("https://trace.playwright.dev/?trace=");
      expect(decodeURIComponent(href ?? ""), "the viewer must be handed the public trace route").toMatch(
        /\/api\/public\/trace\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
      );
      await expect(newTab).toHaveAttribute("target", "_blank");

      // In place: the iframe is only mounted once asked for, so the drawer stays cheap to open.
      await expect(page.getByTestId("trace-iframe")).toHaveCount(0);
      await card.getByTestId("trace-view").click();
      const frame = page.getByTestId("trace-iframe");
      await expect(frame).toBeVisible();
      await expect(frame).toHaveAttribute("src", href ?? "");

      await card.getByTestId("trace-close").click();
      await expect(page.getByTestId("trace-iframe")).toHaveCount(0);
    } finally {
      await cleanUp(runId, testcase.id);
    }
  });

  test("a manual run shows no automation provenance", { tag: '@tesbo.testId("TES-TC-1338")' }, async ({ page }) => {
    // The other direction: every provenance field is null on a manual run, and the components
    // return null rather than an empty shell -- a manually executed run must look exactly as it did
    // before this feature existed.
    const title = `UI Manual Run Case ${Date.now()}`;
    const { cycle, testcase } = await setUpCycleWithOneCase(title);
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      await expect(page.getByText(testcase.title).first()).toBeVisible();
      await expect(page.getByTitle(/reported by an automation SDK/i)).toHaveCount(0);

      await page.getByText(testcase.title).first().click();
      await expect(page.getByText("Failure reported by automation")).toHaveCount(0);
      // The evidence panel itself is always present -- a person can attach evidence to a manual
      // result too, which they previously could not do anywhere in the UI.
      await expect(page.getByText("Evidence", { exact: true })).toBeVisible();
      await expect(page.getByText(/No evidence attached/)).toBeVisible();
    } finally {
      await cleanUp(cycle.id, testcase.id);
    }
  });
});

/*
 * "[Test Run] Start Execution and Complete Run buttons should be disabled when no test cases are
 * added". The header actions render in the TopBar, so they are found by role + name on the page.
 */
test.describe("run header actions on an empty run", () => {
  test("Start Execution and Mark Completed stay disabled until the run has a case", { tag: '@tesbo.testId("TES-TC-EMPTYRUN-UI-1")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = Date.now();
    const cycleResponse = await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `UI Empty Run Buttons ${stamp}` } });
    expect(cycleResponse.ok(), await cycleResponse.text()).toBeTruthy();
    const cycle = await cycleResponse.json();
    const testcase = await createApprovedTestcase(api, ctx.projectId, { title: `UI Empty Run Case ${stamp}` });
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycle.id}`);
      const start = page.getByRole("button", { name: "Start Execution" });
      await expect(start).toBeVisible();
      await expect(start).toBeDisabled();
      // The run itself must not have moved.
      expect((await (await api.get(`/api/cycles/${cycle.id}`)).json()).status).toBe("Planning");

      const attached = await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
      expect(attached.ok(), await attached.text()).toBeTruthy();
      await page.reload();
      await expect(start).toBeEnabled();
      await start.click();
      await expect(page.getByRole("button", { name: "Mark Completed" })).toBeEnabled();
      expect((await (await api.get(`/api/cycles/${cycle.id}`)).json()).status).toBe("In Progress");

      // Removing the last case (API, then reload) leaves an In Progress run that cannot be completed.
      await api.delete(`/api/cycles/${cycle.id}/testcases/${testcase.id}`);
      await page.reload();
      await expect(page.getByRole("button", { name: "Mark Completed" })).toBeDisabled();
    } finally {
      await api.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await api.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });
});
