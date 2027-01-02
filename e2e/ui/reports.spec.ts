import { createTestcaseFixtureResponse } from "../utils/testcase-approval";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  createProject,
  createBug,
  deleteProjects,
  screensApi,
  screensSuiteSkipReason,
  screensTenant,
  seedRun,
} from "../utils/screens-tenant";

/*
 * The Reports & Insights screen at /projects/:id/reports — the export controls.
 *
 * Basecamp 10218723531 ("Reports & Insights > Export buttons are not working"). All three were dead:
 * the top bar's Export button and the nav's "Export CSV" / "Export PDF" rows were markup with
 * title="Coming soon" and no handler. The top bar and the nav's CSV/Excel rows are real exports now;
 * "Export PDF" was removed rather than wired, because no PDF pipeline exists to point it at.
 *
 * The recurring assertion is that the control is ALIVE — that nothing on this screen still carries
 * "Coming soon" or cursor-not-allowed — plus that each link asks for the view actually on screen.
 * The files themselves (headers, rows, filters, formats) are covered in api/reports.spec.ts.
 */

import { addRunCases, listRunExecutions, seedRun as createRun, seedBug, seedTestCase, seedSuite, seedCustomTag } from "../utils/seed";

const tenant = screensTenant();
const skipReason = screensSuiteSkipReason(tenant);

test.use({ storageState: path.join(__dirname, "../.auth/state-screens.json") });

function exportButton(page: Page) {
  return page.getByTestId("reports-export");
}

/** Opens the top bar's export menu and returns it. */
async function openExportMenu(page: Page) {
  await exportButton(page).click();
  const menu = page.getByTestId("reports-export-menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Scope view choices to the Reports sidebar, not similarly named controls in the report body. */
function reportNav(page: Page) {
  return page.locator("aside").filter({ has: page.getByTestId("reports-nav-export-csv") });
}

async function expectCurrentReport(page: Page, label: string) {
  const nav = reportNav(page);
  await expect(nav.getByRole("button", { pressed: true })).toHaveCount(1);
  await expect(nav.getByRole("button", { name: new RegExp("^" + label + "(?:\\s|$)", "i"), pressed: true })).toHaveCount(1);
  await expect(nav.getByRole("button", { pressed: false })).toHaveCount(5);
}

test.describe("reports export controls", () => {
  let api: APIRequestContext;
  let projectId: string;
  let runName: string;
  const smokeTag = "Report smoke";
  const regressionTag = "Report regression";
  let smokeTagId: string;
  let regressionTagId: string;

  test.beforeAll(async () => {
    if (skipReason) return;
    api = await screensApi();
    const project = await createProject(api);
    projectId = project.id;
    // One executed run with two independent results. A multi-tagged Passed item and an
    // untagged Failed item distinguish unique run entries from the overlapping tag groups.
    smokeTagId = await seedCustomTag(api, projectId, smokeTag);
    regressionTagId = await seedCustomTag(api, projectId, regressionTag);
    const passed = await seedTestCase(api, projectId, {
      title: "Report multi-tag case", status: "Approved", customTagIds: [smokeTagId, regressionTagId],
    });
    const failed = await seedTestCase(api, projectId, { title: "Report untagged case", status: "Approved" });
    const run = await createRun(api, projectId, { name: "E2E Reports grouped fixture" });
    runName = run.name;
    await addRunCases(api, run.id, [passed.id, failed.id]);
    for (const [id, status] of [[passed.id, "Passed"], [failed.id, "Failed"]]) {
      const execution = (await listRunExecutions(api, run.id)).find(item => item.testcaseId === id);
      expect(execution).toBeDefined();
      const update = await api.patch(`/api/cycles/${run.id}/executions/${execution!.id}`, { data: { status } });
      expect(update.ok(), await update.text()).toBe(true);
    }
    const completed = await api.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
    expect(completed.ok(), await completed.text()).toBe(true);
    // Read the authoritative underlying records independently of the report rows.
    const executions = await listRunExecutions(api, run.id);
    expect(executions.map(({ testcaseId, status }) => ({ testcaseId, status })).sort((a, b) => a.testcaseId.localeCompare(b.testcaseId)))
      .toEqual([{ testcaseId: passed.id, status: "Passed" }, { testcaseId: failed.id, status: "Failed" }].sort((a, b) => a.testcaseId.localeCompare(b.testcaseId)));
    for (const [caseId, expected] of [[passed.id, [smokeTagId, regressionTagId]], [failed.id, []]] as const) {
      const receipt = await api.get(`/api/projects/${projectId}/testcases/${caseId}/tags`);
      expect(receipt.ok(), await receipt.text()).toBe(true);
      const actual = (await receipt.json()) as Array<{ id: string }>;
      expect(actual.map(tag => tag.id).sort()).toEqual([...expected].sort());
    }
  });

  test.afterAll(async () => {
    if (api) {
      await deleteProjects(api, [projectId]);
      await api.dispose();
    }
  });

  test.beforeEach(async ({ page }) => {
    test.skip(skipReason !== null, skipReason ?? "");
    await page.goto(`/projects/${projectId}/reports`);
    await expect(page.getByRole("heading", { name: "Reports & Insights" })).toBeVisible();
  });

  test("RPT-U-01 the Export button is a live control, not a Coming soon placeholder", { tag: '@tesbo.testId("TES-TC-1360")' }, async ({ page }) => {
    const button = exportButton(page);
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    // The exact shape of the original defect: a title of "Coming soon" and a not-allowed cursor.
    await expect(button).not.toHaveAttribute("title", "Coming soon");
    expect(await button.evaluate((el) => getComputedStyle(el).cursor)).not.toBe("not-allowed");
    // And nothing anywhere on the screen still advertises an export that isn't built.
    await expect(page.locator('[title="Coming soon"]')).toHaveCount(0);
    await expect(page.getByText("Export PDF")).toHaveCount(0);
  });

  test("RPT-U-02 the menu offers CSV and Excel for the view on screen", { tag: '@tesbo.testId("TES-TC-1361")' }, async ({ page }) => {
    const menu = await openExportMenu(page);
    await expect(menu).toContainText("Overview");

    await expect(page.getByTestId("reports-export-csv")).toHaveAttribute(
      "href",
      /\/reports\/export\/csv\?view=overview/,
    );
    await expect(page.getByTestId("reports-export-xlsx")).toHaveAttribute(
      "href",
      /\/reports\/export\/xlsx\?view=overview/,
    );
  });

  test("RPT-U-03 switching tabs switches what gets exported", { tag: '@tesbo.testId("TES-TC-1362")' }, async ({ page }) => {
    // Six views share one button, so the link has to follow the nav — exporting the overview while
    // looking at Traceability is the quietly-wrong-file failure this guards.
    const cases: [string, string][] = [
      ["Execution Report", "execution"],
      ["Traceability", "matrix"],
      ["Repository", "repository"],
      ["AI Insights", "insights"],
      ["Trends", "trends"],
      ["Overview", "overview"],
    ];
    await test.step("Verify keyboard selection and both export formats for every report view", async () => {
      await expectCurrentReport(page, "Overview");
      for (const [navLabel, view] of cases) {
        const choice = reportNav(page).getByRole("button", { name: new RegExp("^" + navLabel + "(?:\\s|$)", "i") });
        await expect(choice).toHaveCount(1);
        await choice.focus();
        await choice.press("Enter");
        await expectCurrentReport(page, navLabel);
        const menu = await openExportMenu(page);
        await expect(menu).toContainText(new RegExp(navLabel.split(" ")[0], "i"));
        await expect(page.getByTestId("reports-export-csv")).toHaveAttribute(
          "href",
          new RegExp(`view=${view}`),
        );
        for (const id of ["reports-export-xlsx", "reports-nav-export-csv", "reports-nav-export-xlsx"]) {
          await expect(page.getByTestId(id)).toHaveAttribute("href", new RegExp(`view=${view}`));
        }
        // Close it again so the next iteration's click lands on the button, not the open menu.
        await page.keyboard.press("Escape");
        await page.mouse.click(5, 400);
      }
    });
  });

  test("RPT-U-04 the nav's own export rows point at the same file", { tag: '@tesbo.testId("TES-TC-1363")' }, async ({ page }) => {
    await expect(page.getByTestId("reports-nav-export-csv")).toHaveAttribute(
      "href",
      /\/reports\/export\/csv\?view=overview/,
    );
    await expect(page.getByTestId("reports-nav-export-xlsx")).toHaveAttribute(
      "href",
      /\/reports\/export\/xlsx\?view=overview/,
    );
  });

  test("RPT-U-05 the CSV link really serves a file to this session", { tag: '@tesbo.testId("TES-TC-1364")' }, async ({ page }) => {
    /*
     * Followed with page.request rather than by clicking: the anchor opens in a new tab, and a
     * download that starts inside a popup emits its event on the popup rather than this page, which
     * makes the click-and-wait form flaky for reasons that have nothing to do with the export. Going
     * through page.request keeps the session cookie and still proves the whole path — the href the UI
     * built, the auth on it, the headers, and the first line of the file.
     */
    await openExportMenu(page);
    const href = (await page.getByTestId("reports-export-csv").getAttribute("href")) ?? "";
    expect(href).toBeTruthy();

    const res = await page.request.get(href);
    expect(res.status(), await res.text()).toBe(200);
    expect(res.headers()["content-disposition"]).toContain('filename="report-overview.csv"');
    const body = await res.text();
    expect(body.split("\n")[0]).toBe("section,label,metric,value");
    expect(body.length).toBeGreaterThan("section,label,metric,value".length);
  });

  test("RPT-U-06 the Execution Report's filter travels with its export", { tag: '@tesbo.testId("TES-TC-1365")' }, async ({ page }) => {
    await expectCurrentReport(page, "Overview");
    await reportNav(page).getByRole("button", { name: /^Execution Report\b/i }).click();
    await expectCurrentReport(page, "Execution Report");

    // The grouping and view controls must expose their names and selected state without color or position.
    const filterBy = page.getByRole("combobox", { name: "Group by", exact: true });
    await expect(filterBy).toHaveCount(1);
    await expect(filterBy).toHaveValue("overall");
    const chart = page.getByRole("button", { name: "Chart", exact: true });
    const table = page.getByRole("button", { name: "Table", exact: true });
    await expect(chart).toHaveAttribute("aria-pressed", "true");
    await expect(table).toHaveAttribute("aria-pressed", "false");
    await table.focus();
    await table.press("Enter");
    await expect(table).toHaveAttribute("aria-pressed", "true");
    await expect(chart).toHaveAttribute("aria-pressed", "false");
    await chart.focus();
    await chart.press("Enter");
    await expect(chart).toHaveAttribute("aria-pressed", "true");
    await expect(table).toHaveAttribute("aria-pressed", "false");
    // All values still means group by the selected dimension, not the default per-run report.
    // Both export surfaces and formats must preserve that grouping without inventing a value.
    for (const dimension of ["run", "plan", "person", "suite", "tags", "priority"]) {
      await filterBy.selectOption(dimension);
      await expect(filterBy).toHaveValue(dimension);
      await expect(page.getByRole("combobox", { name: "", exact: true })).toHaveCount(0);
      if (dimension === "run" || dimension === "priority" || dimension === "tags") {
        const name = dimension === "run" ? "Filter by test run" : dimension === "tags" ? "Filter by tag" : "Filter by priority";
        await expect(page.getByRole("combobox", { name, exact: true })).toBeVisible();
      }
      await openExportMenu(page);
      for (const id of ["reports-export-csv", "reports-export-xlsx", "reports-nav-export-csv", "reports-nav-export-xlsx"]) {
        const href = await page.getByTestId(id).getAttribute("href");
        expect(href).toBeTruthy();
        const query = new URL(href!, page.url()).searchParams;
        expect(query.get("view")).toBe("execution");
        expect(query.get("filterBy")).toBe(dimension);
        expect(query.has("filterValue")).toBe(false);
      }
      await exportButton(page).click();
    }
    await test.step("Explain overlapping tag-group counts without claiming distinct executions or changing export scope", async () => {
      const row = (name: string) => page.getByRole("row").filter({
        has: page.getByRole("cell", { name, exact: true }),
      });
      const assertRow = async (name: string, values: string[]) => {
        await expect(row(name)).toHaveCount(1);
        await expect(row(name).getByRole("cell")).toHaveText([name, ...values]);
      };
      await page.getByRole("button", { name: "Table", exact: true }).click();
      await filterBy.selectOption("overall");
      await expect(page.getByText(/2 total executions/)).toBeVisible();
      await assertRow("Total", ["1", "1", "0", "0", "0", "0", "2", "50%"]);
      await expect(page.getByText(/not distinct run entries/)).toHaveCount(0);

      await filterBy.selectOption("tags");
      await expect(page.getByText(/3 entries across tag groups/)).toBeVisible();
      await expect(page.getByText(/A run entry counts in every tag it has; untagged entries count once/)).toBeVisible();
      await expect(page.getByText(/combined pass rate.*not distinct run entries/)).toBeVisible();
      await expect(page.getByText(/total executions/)).toHaveCount(0);
      await assertRow(smokeTag, ["1", "0", "0", "0", "0", "0", "1", "100%"]);
      await assertRow(regressionTag, ["1", "0", "0", "0", "0", "0", "1", "100%"]);
      await assertRow("Untagged", ["0", "1", "0", "0", "0", "0", "1", "0%"]);
      await assertRow("Across tag groups", ["2", "1", "0", "0", "0", "0", "3", "67%"]);

      // The chart presents the same group-weighted denominator, not an invented unique total.
      await page.getByRole("button", { name: "Chart", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Distribution across tag groups" })).toBeVisible();
      await expect(page.getByText("Group entries", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Table", exact: true }).click();

      // A selected tag keeps the matching run entry and includes its other group too.
      const tags = page.getByRole("combobox", { name: "Filter by tag", exact: true });
      await expect(tags.locator(`option[value="${smokeTagId}"]`)).toHaveCount(1);
      await tags.selectOption(smokeTagId);
      await expect(page.getByText(/2 entries across tag groups/)).toBeVisible();
      await assertRow(smokeTag, ["1", "0", "0", "0", "0", "0", "1", "100%"]);
      await assertRow(regressionTag, ["1", "0", "0", "0", "0", "0", "1", "100%"]);
      await expect(row("Untagged")).toHaveCount(0);
      await assertRow("Across tag groups", ["2", "0", "0", "0", "0", "0", "2", "100%"]);
      await openExportMenu(page);
      for (const id of ["reports-export-csv", "reports-export-xlsx", "reports-nav-export-csv", "reports-nav-export-xlsx"]) {
        const href = await page.getByTestId(id).getAttribute("href");
        const query = new URL(href!, page.url()).searchParams;
        expect(query.get("view")).toBe("execution");
        expect(query.get("filterBy")).toBe("tags");
        expect(query.get("filterValue")).toBe(smokeTagId);
      }
      await exportButton(page).click();
      await filterBy.selectOption("priority");
    });

    // The value select appears once a dimension other than "overall" is chosen.
    const filterValue = page.getByRole("combobox", { name: "Filter by priority", exact: true });
    await expect(filterValue).toBeVisible();
    const option = "P1";
    await filterValue.selectOption(option);

    await openExportMenu(page);
    const href = (await page.getByTestId("reports-export-csv").getAttribute("href")) ?? "";
    expect(href).toContain("view=execution");
    expect(href).toContain("filterBy=priority");
    expect(href).toContain(`filterValue=${encodeURIComponent(option)}`);
    await exportButton(page).click();

    await test.step("Keep the selected execution scope when an older request completes and retry an unavailable report", async () => {
      await page.getByRole("button", { name: "Table", exact: true }).click();
      const pattern = `**/api/projects/${projectId}/reports/execution*`;
      let oldRequested = false;
      let releaseOld!: () => void;
      const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
      const staleGroup = "Retired report fixture";
      await page.route(pattern, async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get("filterBy") === "run") {
          oldRequested = true;
          await oldGate;
          await route.fulfill({ status: 200, json: {
            filterBy: "run", filterValue: null,
            rows: [{ groupId: "retired", groupName: staleGroup, Passed: 9, Failed: 0,
              Blocked: 0, Skipped: 0, Untested: 0, Retest: 0, total: 9 }],
          } });
        } else {
          await route.fulfill({ status: 503, json: { message: "Fixture unavailable" } });
        }
      });
      const reportAlert = page.getByRole("alert").filter({
        hasText: "Could not load the execution report. The current results are unavailable.",
      });
      try {
        await filterBy.selectOption("run");
        await expect.poll(() => oldRequested).toBe(true);
        await filterBy.selectOption("priority");
        await expect(reportAlert).toBeVisible();
        await expect(page.getByText("No data available", { exact: true })).toHaveCount(0);
        await expect(page.getByText(/total executions/)).toHaveCount(0);
        const late = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname.endsWith("/reports/execution") && url.searchParams.get("filterBy") === "run";
        });
        releaseOld();
        await (await late).finished();
        await expect(reportAlert).toBeVisible();
        await expect(page.getByRole("row").filter({ hasText: staleGroup })).toHaveCount(0);
        await expect(filterBy).toHaveValue("priority");
      } finally {
        releaseOld();
        await page.unroute(pattern);
      }
      await reportAlert.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(reportAlert).toHaveCount(0);
      await expect(filterBy).toHaveValue("priority");
      await filterBy.selectOption("run");
      const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: runName, exact: true }) });
      await expect(row).toHaveCount(1);
      await expect(row.getByRole("cell").nth(1)).toHaveText("1");
      await expect(row.getByRole("cell").nth(2)).toHaveText("1");

      // Keep malformed successful responses unavailable rather than publishing misleading totals.
      const validRow = { groupId: "P1", groupName: "P1", Passed: 1, Failed: 1,
        Blocked: 0, Skipped: 0, Untested: 0, Retest: 0, total: 2 };
      const invalidRows = [
        [null], [{ ...validRow, Passed: "1" }], [{ ...validRow, Passed: -1, total: 0 }],
        [{ ...validRow, Passed: 0.5, total: 1.5 }], [{ ...validRow, total: undefined }],
        [{ ...validRow, total: 9 }], [{ ...validRow, Failed: undefined }],
        [{ ...validRow, groupName: {} }], [{ ...validRow, groupId: "" }],
        [validRow, { ...validRow, groupName: "Duplicate group" }],
      ];
      let delivered = 0;
      await page.route(pattern, async (route) => {
        const rows = invalidRows[delivered++];
        if (rows === undefined) {
          await route.continue();
          return;
        }
        await route.fulfill({ status: 200, json: { filterBy: "priority", filterValue: null, rows } });
      });
      try {
        await filterBy.selectOption("priority");
        for (let i = 0; i < invalidRows.length; i++) {
          await expect.poll(() => delivered).toBe(i + 1);
          await expect(reportAlert).toBeVisible();
          await expect(page.getByText("No data available", { exact: true })).toHaveCount(0);
          await expect(page.getByText(/total executions/)).toHaveCount(0);
          await expect(filterBy).toHaveValue("priority");
          if (i + 1 < invalidRows.length) {
            await reportAlert.getByRole("button", { name: "Retry", exact: true }).click();
          }
        }
      } finally {
        await page.unroute(pattern);
      }
      await reportAlert.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(reportAlert).toHaveCount(0);
      await filterBy.selectOption("run");
      await expect(row).toHaveCount(1);
      await expect(row.getByRole("cell").nth(1)).toHaveText("1");
      await expect(row.getByRole("cell").nth(2)).toHaveText("1");
    });

    await test.step("Retire the report and its export during an unconfirmed authority transition, then recover", async () => {
      const reportRoute = (url: URL) => url.pathname === `/api/projects/${projectId}/reports/execution`;
      const workspaceRoute = (url: URL) => url.pathname === "/api/workspaces";
      const retired = "Retired authority report fixture";
      let reportHeld = false;
      let retiredDeliveryAttempted = false;
      let workspaceAttempted = false;
      let releaseReport!: () => void;
      let releaseWorkspace!: () => void;
      const heldReport = new Promise<void>(resolve => { releaseReport = resolve; });
      const heldWorkspace = new Promise<void>(resolve => { releaseWorkspace = resolve; });
      await page.route(reportRoute, async route => {
        const request = route.request();
        if (request.method() !== "GET" || reportHeld) return route.fallback();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        const body = await response.json();
        expect(body.filterBy).toBe("priority");
        reportHeld = true;
        await heldReport;
        try {
          await route.fulfill({ response, json: { ...body, rows: [
            { groupId: "P1", groupName: retired, Passed: 1, Failed: 1,
              Blocked: 0, Skipped: 0, Untested: 0, Retest: 0, total: 2 },
          ] } });
        } catch (cause) {
          if (!request.failure()) throw cause;
        } finally {
          retiredDeliveryAttempted = true;
        }
      });
      await page.route(workspaceRoute, async route => {
        if (route.request().method() !== "POST") return route.fallback();
        workspaceAttempted = true;
        await heldWorkspace;
        await route.fulfill({ status: 503, json: { error: "E2E workspace change unconfirmed" } });
      });
      try {
        await filterBy.selectOption("priority");
        await expect.poll(() => reportHeld).toBe(true);
        await page.getByRole("button", { name: "Switch workspace" }).click();
        await page.getByTestId("create-workspace-action").click();
        const modal = page.locator('div[role="presentation"]').filter({
          has: page.getByRole("heading", { name: "Create workspace", level: 2 }),
        }).last();
        await modal.getByPlaceholder("My Team").fill(`Intercepted Reports workspace ${Date.now()}`);
        await modal.getByRole("button", { name: "Create", exact: true }).click();
        await expect.poll(() => workspaceAttempted).toBe(true);
        await expect(page.getByRole("status").filter({ hasText: "Checking your current access" })).toBeVisible();
        await expect(exportButton(page)).toHaveCount(0);
        await expect(reportNav(page)).toHaveCount(0);
        releaseReport();
        await expect.poll(() => retiredDeliveryAttempted).toBe(true);
        await expect(page.getByText(retired, { exact: true })).toHaveCount(0);
        releaseWorkspace();
        await expect(modal.getByText("E2E workspace change unconfirmed")).toBeVisible();
        await modal.getByRole("button", { name: "Cancel" }).click();
        await expectCurrentReport(page, "Execution Report");
        await expect(exportButton(page)).toBeEnabled();
        await expect(filterBy).toHaveValue("overall");
        await page.getByRole("button", { name: "Table", exact: true }).click();
        await filterBy.selectOption("run");
        const recovered = page.getByRole("row").filter({ has: page.getByRole("cell", { name: runName, exact: true }) });
        await expect(recovered).toHaveCount(1);
        await expect(recovered.getByRole("cell").nth(1)).toHaveText("1");
        await expect(recovered.getByRole("cell").nth(2)).toHaveText("1");
        await expect(page.getByText(retired, { exact: true })).toHaveCount(0);
      } finally {
        releaseReport();
        releaseWorkspace();
        await page.unroute(reportRoute);
        await page.unroute(workspaceRoute);
      }
    });
  });
});

/*
 * "[Insights] UI issue in Priority and status labels". On the Traceability table the Priority and
 * Status columns were 70px / 90px in a fixed-layout table, so a "Medium" or "Approved" chip spilled
 * into the next column. A priority outside P0-P3 also rendered with no tone at all.
 */
test.describe("traceability priority and status labels", () => {
  let api: APIRequestContext;
  let projectId: string;
  let runId: string;

  test.beforeAll(async () => {
    if (skipReason) return;
    api = await screensApi();
    projectId = (await createProject(api)).id;
    const stamp = Date.now();
    const caseIds: string[] = [];
    for (const [i, priority] of ["P2", "Medium"].entries()) {
      const res = await createTestcaseFixtureResponse(api, `/api/projects/${projectId}/testcases`, {
        data: { title: `E2E Trace Label ${i} ${stamp}`, priority, status: "Approved" },
      });
      caseIds.push((await res.json()).id);
    }
    const run = await (await api.post(`/api/projects/${projectId}/cycles`, { data: { name: `E2E Trace Run ${stamp}` } })).json();
    runId = run.id;
    await api.post(`/api/cycles/${runId}/testcases`, { data: { testcaseIds: caseIds } });
  });

  test.afterAll(async () => {
    if (api) {
      await deleteProjects(api, [projectId]);
      await api.dispose();
    }
  });

  test("RPT-U-TRACE-1 priority and status chips sit inside their own cells, and an off-scale priority still shows its label", async ({ page }) => {
    test.skip(skipReason !== null, skipReason ?? "");
    await page.goto(`/projects/${projectId}/reports`);
    await page.getByRole("button", { name: /Traceability/i }).first().click();

    const rows = page.locator("tbody tr").filter({ hasText: "E2E Trace Label" });
    await expect(rows).toHaveCount(2);

    // "Medium" has no P-level tone; it must still be shown as written.
    await expect(page.locator("tbody").getByText("Medium", { exact: true })).toBeVisible();
    await expect(page.locator("tbody").getByText("P2", { exact: true })).toBeVisible();

    for (const label of ["P2", "Medium", "Approved"]) {
      const chip = page.locator("tbody").getByText(label, { exact: true }).first();
      const cell = chip.locator("xpath=ancestor::td[1]");
      const c = (await chip.boundingBox())!;
      const k = (await cell.boundingBox())!;
      expect(c.x, `${label} starts inside its cell`).toBeGreaterThanOrEqual(k.x - 0.5);
      expect(c.x + c.width, `${label} ends inside its cell`).toBeLessThanOrEqual(k.x + k.width + 0.5);
    }
  });
});

// Keep coverage in the existing Reports suite; no new insight engine or external case ID.
test("result-change findings explain recorded evidence and open the exact current test case", async ({ page }) => {
  test.skip(skipReason !== null, skipReason ?? "");
  const api = await screensApi();
  let projectId: string | undefined;
  try {
    const project = await createProject(api);
    projectId = project.id;
    const { changed, stable, pending } = await test.step("Seed isolated run histories and verify persisted results", async () => {
      const suiteId = await seedSuite(api, project.id, "Investigation suite");
      const changed = await seedTestCase(api, project.id, { title: "Check recorded status change", status: "Approved", suiteId });
      const stable = await seedTestCase(api, project.id, { title: "Check stable recorded status", status: "Approved", suiteId });
      const cases = [changed.id, stable.id];
      const expectedRates: { id: string; passRate: number | null }[] = [];
      for (const [name, changedStatus, stableStatus, rate] of [
        ["Investigation newer baseline", "Passed", "Passed", 100],
        ["Investigation unrated run", "Untested", "Untested", null],
        ["Investigation follow-up", "Failed", "Passed", 50],
      ] as const) {
        const run = await createRun(api, project.id, { name });
        await addRunCases(api, run.id, cases);
        const executions = await listRunExecutions(api, run.id);
        expect(executions.map((e) => e.testcaseId).sort()).toEqual([...cases].sort());
        for (const execution of executions) {
          if (changedStatus === "Untested") continue; // leave both auto-created untested results intact
          const response = await api.patch(`/api/cycles/${run.id}/executions/${execution.id}`, {
            data: { status: execution.testcaseId === changed.id ? changedStatus : stableStatus },
          });
          expect(response.ok(), await response.text()).toBe(true);
        }
        const persisted = await listRunExecutions(api, run.id);
        expect(persisted.map((e) => ({ id: e.testcaseId, status: e.status })).sort((a, b) => a.id.localeCompare(b.id)))
          .toEqual([{ id: changed.id, status: changedStatus }, { id: stable.id, status: stableStatus }].sort((a, b) => a.id.localeCompare(b.id)));
        expectedRates.push({ id: run.id, passRate: rate });
      }
      const response = await api.get(`/api/projects/${project.id}/reports/overview`);
      expect(response.ok(), await response.text()).toBe(true);
      const overview = await response.json();
      expect(overview.passRateTrend.map((p: { id: string; passRate: number | null }) => ({ id: p.id, passRate: p.passRate }))).toEqual(expectedRates);
      // An unexecuted, same-title case distinguishes execution scope and exact identity.
      const pendingSuite = await seedSuite(api, project.id, "Pending tests");
      const pending = await seedTestCase(api, project.id, { title: changed.title, status: "Approved", suiteId: pendingSuite });
      const matrixResponse = await api.get(`/api/projects/${project.id}/reports/requirement-matrix?limit=50&offset=0`);
      expect(matrixResponse.ok(), await matrixResponse.text()).toBe(true);
      const matrix = await matrixResponse.json();
      expect(matrix.total).toBe(3);
      expect([...new Set(matrix.rows.map((row: { testcaseId: string }) => row.testcaseId))].sort()).toEqual([changed.id, stable.id, pending.id].sort());
      expect(matrix.rows.find((row: { testcaseId: string }) => row.testcaseId === pending.id)).toMatchObject({ runId: null, executionStatus: null });
      return { changed, stable, pending };
    });
    await test.step("Verify overview and trends use rated endpoints and percentage points", async () => {
      await page.goto(`/projects/${project.id}/reports`);
      await expect(page.getByText(/changed results across runs/)).toBeVisible();
      const coverageChip = page.getByText("Execution coverage", { exact: true }).locator("..");
      await expect(coverageChip).toContainText("67%");
      await expect(coverageChip).toContainText("2 of 3 cases with results other than Untested");
      await expect(page.getByText("Execution findings", { exact: true })).toBeVisible();
      await expect(page.getByText(/Pending tests suite shows low execution coverage/)).toBeVisible();
      await expect(page.getByText("1 suite below 70% execution coverage", { exact: true })).toBeVisible();
      await expect(page.getByText(/Overall pass rate decreased by 50 percentage points from 100% to 50%/)).toBeVisible();
      await expect(page.getByText("−50 percentage points", { exact: true })).toBeVisible();
      await expect(page.getByText("2 of 3 recent runs had a pass rate.", { exact: true })).toBeVisible();
      await expect(page.getByText("Investigation newer baseline (100%) to Investigation follow-up (50%)", { exact: true })).toBeVisible();
      const chart = page.getByRole("img", { name: "Pass rate trend chart" });
      await expect(chart.locator("circle")).toHaveCount(2);
      await expect(chart.locator("g")).toHaveCount(2);
      await page.getByRole("button", { name: /Trends/i }).first().click();
      await expect(page.getByText("−50 percentage points", { exact: true })).toBeVisible();
      await expect(page.getByText("2 of 3 recent runs had a pass rate.", { exact: true })).toBeVisible();
      await expect(page.getByText("Investigation newer baseline (100%) to Investigation follow-up (50%)", { exact: true })).toBeVisible();
      const trendsChart = page.getByRole("img", { name: "Pass rate trend chart" });
      await expect(trendsChart.locator("circle")).toHaveCount(2);
      await expect(trendsChart.locator("g")).toHaveCount(2);
    });
    await test.step("Verify run-status pairs and exact case navigation", async () => {
      await page.getByRole("button", { name: /Traceability/i }).first().click();
      await expect(page.getByText("Test cases, runs and linked bugs. Requirement links are not shown in this matrix.", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "View requirements" })).toHaveAttribute("href", `/projects/${project.id}/requirements`);
      const matchingRows = page.getByRole("row").filter({ hasText: changed.title });
      await expect(matchingRows).toHaveCount(2);
      const changedLink = page.getByRole("link", { name: `Open current test case ${changed.externalId}`, exact: true });
      const pendingLink = page.getByRole("link", { name: `Open current test case ${pending.externalId}`, exact: true });
      await expect(changedLink).toHaveAttribute("href", `/projects/${project.id}/testcases?testcaseId=${changed.id}`);
      await expect(pendingLink).toHaveAttribute("href", `/projects/${project.id}/testcases?testcaseId=${pending.id}`);
      // Keep the mandatory test identity and its real run-history setup. An HTTP 200 with a
      // contradictory receipt must use the same human Retry path as an unavailable response.
      const scopedResponse = await api.get(`/api/projects/${project.id}/reports/requirement-matrix?limit=50&offset=0&search=${encodeURIComponent(changed.externalId)}`);
      expect(scopedResponse.ok(), await scopedResponse.text()).toBe(true);
      const scoped = await scopedResponse.json();
      expect(scoped).toMatchObject({ total: 1, limit: 50, offset: 0 });
      expect(scoped.rows).toHaveLength(3);
      const [first, second, third] = scoped.rows;
      expect(first.executionId).toBeTruthy();
      expect(second.runId).not.toBe(first.runId);
      const linkedBug = { ...first, bugId: first.executionId, bugTitle: "Fixture bug", bugStatus: "Open", bugUrl: null };
      const contradictory = [
        { ...scoped, rows: null },
        { ...scoped, total: 2 },
        { ...scoped, offset: 1 },
        { ...scoped, limit: 40 },
        { ...scoped, rows: [{ ...first, priority: 42 }, second, third] },
        { ...scoped, rows: [{ ...first, testcaseId: " " }, second, third] },
        { ...scoped, total: 2, rows: [...scoped.rows, { ...first, testcaseId: pending.id, externalId: pending.externalId }] },
        { ...scoped, rows: [...scoped.rows, { ...first, runId: second.runId }] },
        { ...scoped, rows: [{ ...first, externalId: pending.externalId }, second, third] },
        { ...scoped, rows: [first, { ...second, priority: first.priority === "P0" ? "P1" : "P0" }, third] },
        { ...scoped, rows: [first, second, { ...third, testcaseStatus: first.testcaseStatus === "Draft" ? "Approved" : "Draft" }] },
        { ...scoped, rows: [{ ...first, suiteName: "Conflicting fixture suite" }, second, third] },
        // Repeated IDs from the same rows query must retain consistent entity metadata.
        { ...scoped, rows: [...scoped.rows, { ...first, executionStatus: first.executionStatus === "Passed" ? "Failed" : "Passed" }] },
        { ...scoped, rows: [...scoped.rows, { ...first, executedAt: first.executedAt === null ? "2026-01-01T00:00:00Z" : null }] },
        { ...scoped, rows: [...scoped.rows, { ...first, runName: first.runName === "Conflicting fixture run" ? "Other run" : "Conflicting fixture run" }] },
        { ...scoped, rows: [...scoped.rows, { ...first, runStatus: first.runStatus === "Completed" ? "In Progress" : "Completed" }] },
        { ...scoped, rows: [...scoped.rows, linkedBug, { ...linkedBug, bugTitle: "Conflicting fixture bug" }] },
        { ...scoped, rows: [...scoped.rows, linkedBug, { ...linkedBug, bugStatus: "Closed" }] },
        { ...scoped, rows: [...scoped.rows, linkedBug, { ...linkedBug, bugUrl: "https://example.test/bug" }] },
        // A LEFT JOIN without an entity ID cannot provide that entity's own attributes.
        // Null all other attributes of the absent entity so each mutation is independently invalid.
        { ...scoped, rows: [{ ...first, runId: null, runName: "Orphan run", runStatus: null }, second, third] },
        { ...scoped, rows: [{ ...first, runId: null, runName: null, runStatus: "Completed" }, second, third] },
        { ...scoped, rows: [{ ...first, executionId: null, executionStatus: "Passed", executedAt: null }, second, third] },
        { ...scoped, rows: [{ ...first, executionId: null, executionStatus: null, executedAt: "2026-01-01T00:00:00Z" }, second, third] },
        { ...scoped, rows: [{ ...first, bugId: null, bugTitle: "Orphan bug", bugStatus: null, bugUrl: null }, second, third] },
        { ...scoped, rows: [{ ...first, bugId: null, bugTitle: null, bugStatus: "Open", bugUrl: null }, second, third] },
        { ...scoped, rows: [{ ...first, bugId: null, bugTitle: null, bugStatus: null, bugUrl: "https://example.test/bug" }, second, third] },
        { ...scoped, rows: [{ ...first, runId: null, runName: "", runStatus: null }, second, third] },
        { ...scoped, rows: [first, second, { ...third, bugId: null, bugTitle: "Orphan later bug", bugStatus: null, bugUrl: null }] },
      ];
      const matrixPattern = `**/api/projects/${project.id}/reports/requirement-matrix?*`;
      const search = page.getByRole("textbox", { name: "Search traceability by case, run or bug" });
      const matrixAlert = page.getByRole("alert").filter({ has: page.getByText("Could not load traceability. The current matches are unavailable.", { exact: true }) });
      const retry = matrixAlert.getByRole("button", { name: "Retry", exact: true });
      let receiptIndex = 0;
      await page.route(matrixPattern, (route) => route.fulfill({ status: 200, json: contradictory[receiptIndex] }));
      try {
        for (receiptIndex = 0; receiptIndex < contradictory.length; receiptIndex++) {
          const response = page.waitForResponse((candidate) =>
            candidate.url().includes(`/api/projects/${project.id}/reports/requirement-matrix?`) &&
            new URL(candidate.url()).searchParams.get("search") === changed.externalId);
          if (receiptIndex === 0) await search.fill(changed.externalId);
          else await retry.click();
          expect((await response).status()).toBe(200);
          await expect(matrixAlert).toContainText("The current matches are unavailable.");
          await expect(search).toHaveValue(changed.externalId);
          await expect(changedLink).toHaveCount(0);
          await expect(page.getByText("No matching cases found.", { exact: true })).toHaveCount(0);
        }
      } finally {
        await page.unroute(matrixPattern);
      }
      await retry.click();
      await expect(matrixAlert).toHaveCount(0);
      await expect(changedLink).toBeVisible();
      await expect(changedLink).toHaveAttribute("href", `/projects/${project.id}/testcases?testcaseId=${changed.id}`);
      await expect(pendingLink).toHaveCount(0);
      await search.fill("");
      await expect(pendingLink).toBeVisible();
      await pendingLink.click();
      await expect(page.getByTestId("testcase-detail-identity")).toHaveText(pending.externalId);
      await page.goto(`/projects/${project.id}/reports`);
      await page.getByRole("button", { name: /AI Insights/i }).first().click();
      await expect(page.getByText("Execution coverage gaps", { exact: true })).toBeVisible();
      await expect(page.getByText("Pending tests below 70% execution coverage", { exact: true })).toBeVisible();
      await expect(page.getByText("Execution coverage by suite", { exact: true })).toBeVisible();
      await expect(page.getByText("Result changes to review", { exact: true })).toBeVisible();
      await expect(page.getByText("Up to 20 cases", { exact: true })).toBeVisible();
      await expect(page.getByText(/before deciding whether the test is flaky/)).toBeVisible();
      const row = page.getByRole("row").filter({ hasText: changed.title });
      await expect(row).toHaveCount(1);
      const historyEntries = row.getByRole("listitem");
      await expect(historyEntries).toHaveCount(2);
      for (const [index, runName, status] of [
        [0, "Investigation newer baseline", "Passed"],
        [1, "Investigation follow-up", "Failed"],
      ] as const) {
        const entry = historyEntries.nth(index);
        await expect(entry.getByText(runName, { exact: true })).toBeVisible();
        await expect(entry.getByText(status, { exact: true })).toBeVisible();
        await expect(entry.getByText(status === "Passed" ? "Failed" : "Passed", { exact: true })).toHaveCount(0);
      }
      await expect(row.getByText(/1 change$/)).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: stable.title })).toHaveCount(0);
      const link = row.getByRole("link", { name: /^Open current test case/ });
      await expect(link).toHaveAttribute("href", `/projects/${project.id}/testcases?testcaseId=${changed.id}`);
      await link.click();
      expect(changed.externalId).not.toBe("");
      await expect(page.getByTestId("testcase-detail-identity")).toHaveText(changed.externalId);
    });
  } finally {
    await deleteProjects(api, [projectId]);
    await api.dispose();
  }
});


// Execution coverage and requirement coverage answer different questions. Use exact project-scoped
// records so two cases with the same visible title do not hide an incorrect deep link.
test("execution coverage and traceability identify their actual evidence and preserve a failed search", async ({ page }) => {
  test.skip(skipReason !== null, skipReason ?? "");
  const api = await screensApi();
  let projectId: string | undefined;
  try {
    const project = await createProject(api);
    projectId = project.id;
    const basePath = `/projects/${project.id}`;
    await page.goto(`${basePath}/reports`);
    await expect(page.getByText("No test cases", { exact: true })).toBeVisible();
    const coverageChip = page.getByText("Execution coverage", { exact: true }).locator("..");
    await expect(coverageChip).toContainText("—");
    await expect(page.getByTestId("reports-runs-headline").locator("div").first()).toHaveText("0");
    await expect(page.getByTestId("reports-open-bugs-headline").locator("div").first()).toHaveText("0");

    const suiteA = await seedSuite(api, project.id, "Results recorded");
    const suiteB = await seedSuite(api, project.id, "Results pending");
    const title = `Same visible case title ${Date.now()}`;
    const recorded = await seedTestCase(api, project.id, { title, status: "Approved", suiteId: suiteA });
    const pending = await seedTestCase(api, project.id, { title, status: "Approved", suiteId: suiteB });
    const run = await createRun(api, project.id, { name: "Scoped execution" });
    await addRunCases(api, run.id, [recorded.id]);
    const executions = await listRunExecutions(api, run.id);
    expect(executions.map((execution) => execution.testcaseId)).toEqual([recorded.id]);
    const result = await api.patch(`/api/cycles/${run.id}/executions/${executions[0].id}`, {
      data: { status: "Passed" },
    });
    expect(result.ok(), await result.text()).toBe(true);
    const persisted = await listRunExecutions(api, run.id);
    expect(persisted.map((execution) => [execution.testcaseId, execution.status])).toEqual([[recorded.id, "Passed"]]);
    const insightResponse = await api.get(`/api/projects/${project.id}/reports/insights`);
    expect(insightResponse.ok(), await insightResponse.text()).toBe(true);
    const insights = await insightResponse.json();
    expect(insights.coverageBySuite).toEqual([
      { suiteName: "Results pending", covered: 0, total: 1, pct: 0 },
      { suiteName: "Results recorded", covered: 1, total: 1, pct: 100 },
    ]);
    await page.reload();
    await expect(coverageChip).toContainText("50%");
    await expect(coverageChip).toContainText("1 of 2 cases with results other than Untested");
    await expect(page.getByText("Execution findings", { exact: true })).toBeVisible();
    await expect(page.getByText(/Results pending suite shows low execution coverage/)).toBeVisible();
    await expect(page.getByText("1 suite below 70% execution coverage", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /AI Insights/i }).first().click();
    await expect(page.getByText("Execution coverage gaps", { exact: true })).toBeVisible();
    await expect(page.getByText("Results pending below 70% execution coverage", { exact: true })).toBeVisible();
    await expect(page.getByText("Execution coverage by suite", { exact: true })).toBeVisible();
    await expect(page.getByText("% of cases with any recorded result other than Untested", { exact: true })).toBeVisible();

    await test.step("Verify each headline reflects its own inventory and retries without losing the selected run", async () => {
      const opened = await createBug(api, project.id, { title: "Headline open bug", status: "Open" });
      const closed = await createBug(api, project.id, { title: "Headline closed bug", status: "Closed" });
      const runInventory = await api.get(`/api/projects/${project.id}/cycles`);
      const bugInventory = await api.get(`/api/projects/${project.id}/bugs`);
      expect(runInventory.ok(), await runInventory.text()).toBeTruthy();
      expect(bugInventory.ok(), await bugInventory.text()).toBeTruthy();
      expect((await runInventory.json()).map((entry: { id: string }) => entry.id)).toEqual([run.id]);
      const persistedBugs = await bugInventory.json();
      expect(persistedBugs.map((entry: { id: string }) => entry.id).sort()).toEqual([opened.id, closed.id].sort());
      expect(persistedBugs.find((entry: { id: string }) => entry.id === opened.id).status).toBe("Open");
      expect(persistedBugs.find((entry: { id: string }) => entry.id === closed.id).status).toBe("Closed");
      const runPattern = `**/api/projects/${project.id}/cycles`;
      const bugPattern = `**/api/projects/${project.id}/bugs`;
      const runChip = page.getByTestId("reports-runs-headline");
      const bugChip = page.getByTestId("reports-open-bugs-headline");
      const retry = page.getByRole("button", { name: "Retry counts", exact: true });
      const assertUnavailable = async (chip: ReturnType<Page["getByTestId"]>) => {
        await expect(chip.locator("div").first()).toHaveText("—");
        await expect(chip.getByRole("status")).toHaveText("Unavailable");
      };
      try {
        await page.route(runPattern, route => route.fulfill({ status: 503, json: { message: "Fixture unavailable" } }));
        await page.reload(); // cold cache: a failed list must not supply zero or erase the valid sibling
        await assertUnavailable(runChip);
        await expect(bugChip.locator("div").first()).toHaveText("1");
        await expect(bugChip.getByRole("status")).toHaveCount(0);

        await page.unroute(runPattern);
        // Hold the next bug read before the retry. A cached valid value may be shown only
        // as the last checked value while that exact response is outstanding.
        let held = false;
        let releaseBug!: () => void;
        const bugGate = new Promise<void>(resolve => { releaseBug = resolve; });
        await page.route(bugPattern, async route => {
          held = true;
          await bugGate;
          await route.fulfill({ status: 200, json: { malformed: true } });
        });
        try {
          await retry.click();
          await expect.poll(() => held).toBe(true);
          await expect(bugChip.locator("div").first()).toHaveText("1");
          await expect(bugChip.getByRole("status")).toHaveText("Last checked · Updating…");
          await expect(runChip.locator("div").first()).toHaveText("1");
          await expect(runChip.getByRole("status")).toHaveCount(0);
        } finally {
          releaseBug();
        }
        await assertUnavailable(bugChip);

        await page.getByRole("button", { name: /Execution Report/i }).first().click();
        const groupBy = page.locator("select").filter({ has: page.locator('option[value="overall"]') });
        await groupBy.selectOption("run");
        const selectedRun = page.locator("select").filter({ has: page.locator('option[value=""]', { hasText: "All Runs" }) });
        await selectedRun.selectOption(run.id);
        await expect(selectedRun).toHaveValue(run.id);

        // A denied run-list read retires the earlier known value and preserves the selected
        // report scope without presenting a stale run name or asserting zero runs.
        await page.unroute(bugPattern);
        await page.route(runPattern, route => route.fulfill({ status: 403, json: { message: "Fixture denied" } }));
        await retry.click();
        await assertUnavailable(runChip);
        await expect(bugChip.locator("div").first()).toHaveText("1");
        await expect(selectedRun).toHaveValue(run.id);
        await expect(selectedRun.locator('option:checked')).toHaveText("Selected run (details unavailable)");
        await expect(page.getByText(/Run list unavailable ·/)).toBeVisible();

        await page.route(bugPattern, route => route.fulfill({ status: 503, json: { message: "Fixture unavailable" } }));
        await retry.click();
        await assertUnavailable(runChip);
        await assertUnavailable(bugChip);
        await page.unroute(runPattern);
        await page.unroute(bugPattern);
        await retry.click();
        await expect(retry).toHaveCount(0);
        await expect(runChip.locator("div").first()).toHaveText("1");
        await expect(bugChip.locator("div").first()).toHaveText("1");
        await expect(selectedRun).toHaveValue(run.id);
        await expect(selectedRun.locator('option:checked')).toHaveText(run.name);
      } finally {
        await page.unroute(runPattern);
        await page.unroute(bugPattern);
      }
    });

    await page.getByRole("button", { name: /Traceability/i }).first().click();
    await expect(page.getByText("Test cases, runs and linked bugs. Requirement links are not shown in this matrix.", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "View requirements" })).toHaveAttribute("href", `${basePath}/requirements`);
    await expect(page.getByRole("row").filter({ hasText: title })).toHaveCount(2);
    const recordedLink = page.getByRole("link", { name: `Open current test case ${recorded.externalId}`, exact: true });
    const pendingLink = page.getByRole("link", { name: `Open current test case ${pending.externalId}`, exact: true });
    await expect(recordedLink).toHaveAttribute("href", `${basePath}/testcases?testcaseId=${recorded.id}`);
    await expect(pendingLink).toHaveAttribute("href", `${basePath}/testcases?testcaseId=${pending.id}`);
    await expect(page.getByRole("link", { name: "Scoped execution", exact: true })).toHaveAttribute("href", `${basePath}/cycles/${run.id}`);
    const matrixResponse = await api.get(`/api/projects/${project.id}/reports/requirement-matrix?limit=50&offset=0`);
    expect(matrixResponse.ok(), await matrixResponse.text()).toBe(true);
    const matrix = await matrixResponse.json();
    expect(matrix.total).toBe(2);
    expect(matrix.rows.map((row: { testcaseId: string }) => row.testcaseId).sort()).toEqual([recorded.id, pending.id].sort());
    expect(matrix.rows.find((row: { testcaseId: string }) => row.testcaseId === pending.id)).toMatchObject({ runId: null, executionStatus: null });

    await test.step("Distinguish same-name persisted run and bug targets without changing row identities", async () => {
      const duplicate = await createRun(api, project.id, { name: "Second scoped execution" });
      const renamed = await api.patch(`/api/cycles/${duplicate.id}`, { data: { name: run.name } });
      expect(renamed.ok(), await renamed.text()).toBe(true);
      await addRunCases(api, duplicate.id, [recorded.id]);
      const urls = ["https://example.com/e2e-report/first?fixture=private", "https://example.com/e2e-report/second?fixture=private"];
      const bugTitle = "Same linked defect";
      const bugA = await seedBug(api, project.id, { title: bugTitle, externalUrl: urls[0] });
      const bugB = await seedBug(api, project.id, { title: bugTitle, externalUrl: urls[1] });
      for (const [bugId, cycleId] of [[bugA, run.id], [bugB, run.id], [bugA, duplicate.id]]) {
        const linked = await api.post(`/api/bugs/${bugId}/links`, { data: { testcaseId: recorded.id, cycleId } });
        expect(linked.ok(), await linked.text()).toBe(true);
      }
      const search = page.getByRole("textbox", { name: "Search traceability by case, run or bug" });
      const response = await api.get(`/api/projects/${project.id}/reports/requirement-matrix?limit=50&offset=0&search=${encodeURIComponent(recorded.externalId)}`);
      expect(response.ok(), await response.text()).toBe(true);
      const scoped = await response.json();
      expect(scoped.total).toBe(1);
      expect(scoped.rows.map((row: { runId: string; bugId: string }) => `${row.runId}|${row.bugId}`).sort()).toEqual([
        `${run.id}|${bugA}`, `${run.id}|${bugB}`, `${duplicate.id}|${bugA}`,
      ].sort());
      expect(scoped.rows.every((row: { runName: string; bugTitle: string }) => row.runName === run.name && row.bugTitle === bugTitle)).toBe(true);
      await search.fill(recorded.externalId);
      const links = page.getByRole("link", { name: /^(Scoped execution|Same linked defect)/ });
      await expect(links).toHaveCount(6);
      const readLinks = () => links.evaluateAll(nodes => nodes.map(node => ({
        href: node.getAttribute("href") ?? "", label: node.textContent?.trim() ?? "",
      })).sort((a, b) => a.href.localeCompare(b.href) || a.label.localeCompare(b.label)));
      const initial = await readLinks();
      const byDestination = new Map<string, Set<string>>();
      for (const { href, label } of initial) {
        const group = byDestination.get(href) ?? new Set<string>();
        group.add(label);
        byDestination.set(href, group);
        expect(label).not.toContain("fixture=private");
        for (const id of [run.id, duplicate.id, bugA, bugB]) expect(label).not.toContain(id);
      }
      expect([...byDestination.keys()].sort()).toEqual([`${basePath}/cycles/${run.id}`, `${basePath}/cycles/${duplicate.id}`, ...urls].sort());
      expect([...byDestination.values()].map(group => group.size)).toEqual([1, 1, 1, 1]);
      expect(new Set(initial.map(entry => entry.label)).size).toBe(4);
      await expect(page.getByText("Page choices distinguish matching entries on this page, not permanent record identifiers.")).toBeVisible();
      const pattern = `**/api/projects/${project.id}/reports/requirement-matrix?*`;
      await page.route(pattern, route => {
        if (new URL(route.request().url()).searchParams.get("search") !== recorded.externalId) return route.continue();
        return route.fulfill({ status: 200, json: { ...scoped, rows: [...scoped.rows].reverse() } });
      });
      try {
        await search.fill(pending.externalId);
        await expect(pendingLink).toBeVisible();
        await search.fill(recorded.externalId);
        await expect(links).toHaveCount(6);
        await expect.poll(readLinks).toEqual(initial);
        const chosen = initial.find(entry => entry.href === `${basePath}/cycles/${duplicate.id}`);
        expect(chosen).toBeDefined();
        await page.getByRole("link", { name: chosen!.label, exact: true }).first().click();
        await expect(page).toHaveURL(`${basePath}/cycles/${duplicate.id}`);
      } finally {
        await page.unroute(pattern);
      }
      await page.goto(`${basePath}/reports`);
      await page.getByRole("button", { name: /Traceability/i }).first().click();
      await expect(recordedLink).toBeVisible();
    });

    await test.step("Verify unavailable traceability retains search, retries and opens the exact case", async () => {
      const pattern = `**/api/projects/${project.id}/reports/requirement-matrix?*`;
      await page.route(pattern, (route) => route.fulfill({ status: 503, json: { message: "Fixture unavailable" } }));
      const search = page.getByRole("textbox", { name: "Search traceability by case, run or bug" });
      const matrixAlert = page.getByRole("alert").filter({ has: page.getByText("Could not load traceability. The current matches are unavailable.", { exact: true }) });
      await search.fill(pending.externalId);
      await expect(matrixAlert).toContainText("The current matches are unavailable.");
      await expect(page.getByText("No matching cases found.", { exact: true })).toHaveCount(0);
      await expect(search).toHaveValue(pending.externalId);
      await page.unroute(pattern);
      await matrixAlert.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(matrixAlert).toHaveCount(0);
      await expect(page.getByRole("row").filter({ hasText: title })).toHaveCount(1);
      await expect(pendingLink).toBeVisible();
      await expect(recordedLink).toHaveCount(0);
      await search.fill("No case with this title");
      await expect(page.getByText("No matching cases found.", { exact: true })).toBeVisible();
      await search.fill(pending.externalId);
      await expect(pendingLink).toBeVisible();
      await pendingLink.click();
      await expect(page.getByTestId("testcase-detail-identity")).toHaveText(pending.externalId);
    });
  } finally {
    await deleteProjects(api, [projectId]);
    await api.dispose();
  }
});
