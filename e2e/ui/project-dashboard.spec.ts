import path from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import {
  createBug,
  createProject,
  createSuite,
  createTestCase,
  deleteProjects,
  getDashboard,
  screensApi,
  screensSuiteSkipReason,
  screensTenant,
  seedRun,
  uniqueSuffix,
} from "../utils/screens-tenant";

/*
 * The project home screen at /projects/:id/dashboard.
 *
 * Every test builds its own project so the arithmetic on the cards is deterministic — the shared
 * base project is read by the theme and navigation suites at the same time.
 */

const tenant = screensTenant();
const skipReason = screensSuiteSkipReason(tenant);

test.use({ storageState: path.join(__dirname, "../.auth/state-screens.json") });

/**
 * A stat card, located by the label under its value.
 *
 * Filtered on containing a <p> as well as the label: the sidebar's nav entries are also
 * /projects/... links carrying these same words ("Test cases", "Bugs"), and they come first in the
 * DOM — without this the helper silently measures the navigation instead of the dashboard.
 */
function statCard(page: Page, label: string | RegExp): Locator {
  return page
    .locator('a[href*="/projects/"]')
    .filter({ has: page.locator("p") })
    .filter({ hasText: label })
    .first();
}

/** The big number a stat card leads with. */
async function statValue(card: Locator): Promise<string> {
  return card.evaluate((el) => el.querySelector("p")?.textContent?.trim() ?? "");
}

test.describe("project dashboard — header and actions", () => {
  test.skip(!!skipReason, skipReason ?? "");

  let api: APIRequestContext;
  test.beforeAll(async () => {
    api = await screensApi();
  });
  test.afterAll(async () => {
    await api?.dispose();
  });

  test("a failure beyond the recent four opens the filtered run and can be cleared", async ({ page }) => {
    const project = await createProject(api);
    try {
      const run = await seedRun(api, project.id, { statuses: ["Failed", "Untested"], status: "In Progress" });
      const base = `/projects/${project.id}`;
      await page.route(url => url.pathname === "/api" + base + "/cycles", async route => {
        const response = await route.fetch();
        const [active] = await response.json();
        const closed = Array.from({ length: 4 }, (_, i) => ({
          ...active, id: `completed-${i}`, name: `Completed ${i}`, status: "Completed",
        }));
        await route.fulfill({ json: [...closed, active] });
      });
      await page.goto(base + "/dashboard");
      const actions = page.getByRole("navigation", { name: "QA actions" });
      const failure = actions.getByRole("link", { name: /1 failed/ });
      await expect(failure).toHaveAttribute("href", base + "/cycles/" + run.cycleId + "?result=Failed");
      await failure.click();
      await expect(page.getByRole("button", { name: /^Failed/, pressed: true })).toBeVisible();
      await page.getByRole("button", { name: "All", exact: true, pressed: false }).click();
      await expect(page).not.toHaveURL(/result=/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-01/02 the header names the project and breadcrumbs back to the list", { tag: '@tesbo.testId("TES-TC-725")' }, async ({ page }) => {
    const described = await createProject(api, { description: "Dashboard header description" });
    const bare = await createProject(api);
    try {
      await page.goto(`/projects/${described.id}/dashboard`);
      await expect(page.getByRole("heading", { name: described.name })).toBeVisible();
      await expect(page.getByText("Dashboard header description")).toBeVisible();
      await expect(page.getByText(described.key, { exact: true })).toBeVisible();

      await page.getByRole("link", { name: "Projects", exact: true }).first().click();
      await page.waitForURL("**/projects");

      // With no description there is simply no subtitle — not an empty line or a placeholder.
      await page.goto(`/projects/${bare.id}/dashboard`);
      await expect(page.getByRole("heading", { name: bare.name })).toBeVisible();
      await expect(page.getByText("Dashboard header description")).toHaveCount(0);
    } finally {
      await deleteProjects(api, [described.id, bare.id]);
    }
  });

  test("DSH-U-03 New run opens the create-run form on arrival", { tag: '@tesbo.testId("TES-TC-726")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);
      await page.getByRole("link", { name: "New run" }).click();

      await page.waitForURL(/\/cycles\?create=1$/);
      // The point of the ?create=1 link is that the user lands on an open form, not on the list.
      await expect(page.getByRole("heading", { name: "Create Test Run" })).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-04 New test plan opens the create-plan form on arrival", { tag: '@tesbo.testId("TES-TC-727")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);
      await page.getByRole("link", { name: "New test plan" }).click();

      await page.waitForURL(/\/plans\?create=1$/);
      await expect(page.getByPlaceholder("e.g. Sprint 12 Regression")).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-05/06 both actions are keyboard reachable and work on an empty project", { tag: '@tesbo.testId("TES-TC-728")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);

      const newRun = page.getByRole("link", { name: "New run" });
      const newPlan = page.getByRole("link", { name: "New test plan" });
      await expect(newRun).toBeVisible();
      await expect(newPlan).toBeVisible();

      await newPlan.focus();
      await expect(newPlan).toBeFocused();
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/plans\?create=1$/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });
});

test.describe("project dashboard — the stat cards", () => {
  test.skip(!!skipReason, skipReason ?? "");

  let api: APIRequestContext;
  test.beforeAll(async () => {
    api = await screensApi();
  });
  test.afterAll(async () => {
    await api?.dispose();
  });

  test("DSH-U-07/08 the test case card counts what the API counts and flags this week's additions", { tag: '@tesbo.testId("TES-TC-729")' }, async ({
    page,
  }) => {
    const project = await createProject(api);
    try {
      await createTestCase(api, project.id);
      await createTestCase(api, project.id);
      const summary = await getDashboard(api, project.id);

      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Test cases");
      expect(await statValue(card)).toBe(String(summary.testCases.total));
      await expect(card).toContainText(`+${summary.testCases.addedThisWeek} this week`);

      await card.click();
      await page.waitForURL(/\/testcases$/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-09 the pass rate card shows a percentage and a proportional bar", { tag: '@tesbo.testId("TES-TC-730")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await seedRun(api, project.id, { statuses: ["Passed", "Passed", "Passed", "Failed"], status: "Completed" });
      const summary = await getDashboard(api, project.id);
      expect(summary.passRate.value).toBe(75);

      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Pass rate");
      expect(await statValue(card)).toBe("75%");

      await card.click();
      await page.waitForURL(/\/reports$/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-09 a project with nothing executed shows a dash and no bar", { tag: '@tesbo.testId("TES-TC-731")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await seedRun(api, project.id, { statuses: ["Untested", "Untested"] });

      await page.goto(`/projects/${project.id}/dashboard`);
      // Unlike the projects list, this screen correctly declines to report a rate.
      expect(await statValue(statCard(page, "Pass rate"))).toBe("—");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-09b Execution progress is its own card, separate from Pass rate", { tag: '@tesbo.testId("TES-TC-731-1")' }, async ({ page }) => {
    /*
     * "[Test Runs] Pass Rate is Inconsistent Between Test Run Summary and Details" — Execution
     * Progress (how much of the project has any recorded result, Skipped included) and Pass Rate
     * (how much of what settled came back green, Skipped excluded) answer different questions and
     * must never be shown as one number. Skipped is chosen deliberately: it moves the two cards in
     * opposite directions from a run with nothing but Passed/Failed cases.
     */
    const project = await createProject(api);
    try {
      // 1 Passed, 1 Skipped, 1 Untested: the one settled case passed (100% pass rate), but only
      // 2 of the 3 cases have any result at all (67% execution progress) — the two cards disagree
      // on purpose here, which is the point.
      await seedRun(api, project.id, { statuses: ["Passed", "Skipped", "Untested"], status: "Completed" });
      const summary = await getDashboard(api, project.id);
      expect(summary.passRate.value).toBe(100);
      expect(summary.executionProgress.value).toBe(67);

      await page.goto(`/projects/${project.id}/dashboard`);
      expect(await statValue(statCard(page, "Pass rate"))).toBe("100%");
      expect(await statValue(statCard(page, "Execution progress"))).toBe("67%");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-10 the trend chip is absent until both comparison windows have executions", { tag: '@tesbo.testId("TES-TC-732")' }, async ({
    page,
  }) => {
    const project = await createProject(api);
    try {
      await seedRun(api, project.id, { statuses: ["Passed", "Failed"], status: "Completed" });
      const summary = await getDashboard(api, project.id);
      expect(summary.passRate.deltaThisWeek).toBeNull();

      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(statCard(page, "Pass rate")).not.toContainText("this week");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-11 the open bugs card totals by severity and calls out criticals", { tag: '@tesbo.testId("TES-TC-733")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await createBug(api, project.id, { severity: "Critical" });
      await createBug(api, project.id, { severity: "High" });
      await createBug(api, project.id, { severity: "Low", status: "Closed" });

      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Open bugs");
      expect(await statValue(card)).toBe("2");
      await expect(card).toContainText("1 critical");

      await card.click();
      await page.waitForURL(/\/bugs$/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-11 with no criticals the card carries no critical chip", { tag: '@tesbo.testId("TES-TC-734")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await createBug(api, project.id, { severity: "Medium" });

      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Open bugs");
      expect(await statValue(card)).toBe("1");
      await expect(card).not.toContainText("critical");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-12 the coverage card explains itself when no requirements are linked", { tag: '@tesbo.testId("TES-TC-735")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Test coverage");

      expect(await statValue(card)).toBe("—");
      await expect(card).toContainText("Test coverage — no requirements linked");
      await expect(card).not.toContainText("reqs");

      await card.click();
      await page.waitForURL(/\/requirements$/);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-13 plans, suites and active runs match the API", { tag: '@tesbo.testId("TES-TC-736")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await createSuite(api, project.id);
      await api.post(`/api/projects/${project.id}/plans`, { data: { name: `E2E Dash Plan ${uniqueSuffix()}` } });
      await seedRun(api, project.id, { statuses: ["Passed"], status: "In Progress" });
      const summary = await getDashboard(api, project.id);

      await page.goto(`/projects/${project.id}/dashboard`);
      expect(await statValue(statCard(page, "Test plans"))).toBe(String(summary.plans));
      expect(await statValue(statCard(page, "Suites"))).toBe(String(summary.suites));

      const activeRuns = statCard(page, "Active runs");
      expect(await statValue(activeRuns)).toBe(String(summary.activeRuns));
      await expect(activeRuns).toContainText("running");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-13 the running chip is absent when no run is in progress", { tag: '@tesbo.testId("TES-TC-737")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await seedRun(api, project.id, { statuses: ["Passed"], status: "Completed" });

      await page.goto(`/projects/${project.id}/dashboard`);
      const activeRuns = statCard(page, "Active runs");
      expect(await statValue(activeRuns)).toBe("0");
      await expect(activeRuns).not.toContainText("running");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-14 every stat card links to the screen behind it", { tag: '@tesbo.testId("TES-TC-738")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);

      const expected: [string, string][] = [
        ["Test cases", "/testcases"],
        ["Pass rate", "/reports"],
        ["Open bugs", "/bugs"],
        ["Test coverage", "/requirements"],
        ["Test plans", "/plans"],
        ["Suites", "/testcases"],
        ["Active runs", "/cycles"],
      ];
      for (const [label, target] of expected) {
        await expect(statCard(page, label)).toHaveAttribute("href", `/projects/${project.id}${target}`);
      }
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  /*
   * Basecamp 10226337869 — "[Project Home] Label should be 'Test Plans' not plans".
   *
   * The feature is called Test plans everywhere it is named — the sidebar entry, the /plans screen
   * heading, the activity type filter — and only these two dashboard tiles called it "Plans". The
   * assertion is on the tile's own <p>, exact: hasText matching is case-insensitive substring, so
   * "Test plans" satisfies a filter written for "Plans" and a revert would otherwise pass here.
   *
   * Sentence case, matching the sidebar and the page heading, rather than the card's literal "Test
   * Plans" — the tile sits between "Suites" and "Active runs" and Title Case would be the odd one.
   */
  test("DSH-U-15 the plans tile is labelled Test plans, exactly as the sidebar names it", async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);

      const card = statCard(page, "Test plans");
      await expect(card.locator("p", { hasText: /^Test plans$/ })).toHaveCount(1);
      // No tile is left calling it just "Plans".
      await expect(page.locator('a[href*="/projects/"] p', { hasText: /^Plans$/ })).toHaveCount(0);
      // Same words as the navigation entry that leads to the same screen.
      await expect(page.getByRole("link", { name: "Test plans" }).first()).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  /*
   * The workspace dashboard at /dashboard carries the same count cards and had the same problem,
   * reported separately as Basecamp 10226480729 ("[workspace Dashboard] need to update lables").
   *
   * The card asked for "Total Suites", "Test Plans" and "Test Runs", and it was right to: the
   * projects list has used "Total Suites" all along, so that is the product's existing vocabulary
   * and the inconsistency the reporter hit. An earlier pass here used "Test suites" for family
   * consistency, which just moved the inconsistency somewhere else. "Cycles" was the real offender
   * either way — internal vocabulary on screen, when every other surface calls them runs.
   */
  test("DSH-U-15 the workspace dashboard tiles match the vocabulary the rest of the app uses", async ({ page }) => {
    await page.goto("/dashboard");
    for (const label of ["Test cases", "Total Suites", "Test plans", "Test runs"]) {
      await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
    }
    // None of the pre-fix wording survives anywhere on the screen.
    for (const stale of [/^Plans$/, /^Suites$/, /^Cycles$/]) {
      await expect(page.getByText(stale)).toHaveCount(0);
    }
  });

  /*
   * Basecamp 10221720616 ("[Dashboard] Executaion progress bar colours are not visible").
   *
   * The workspace dashboard's execution breakdown painted each bar with the same class it used for
   * the status badge — a hardcoded Tailwind 100-level pastel (bg-emerald-100 and friends) on a
   * --surface-tertiary track. The bar was rendered; it simply could not be seen, and in dark mode
   * the pastels did not follow the theme at all. The fill is the solid status dot colour now.
   */
  test("DSH-U-17 the workspace execution bars are painted in a visible status colour", async ({ page }) => {
    const project = await createProject(api);
    try {
      await seedRun(api, project.id, { statuses: ["Passed", "Failed", "Blocked"], status: "Completed" });

      await page.goto("/dashboard");
      await expect(page.getByText("Execution status")).toBeVisible();

      const fills = page.locator("div.h-2.overflow-hidden.rounded-full > div");
      const count = await fills.count();
      expect(count, "one bar per execution status").toBeGreaterThan(0);

      for (let i = 0; i < count; i++) {
        const background = await fills.nth(i).evaluate((el) => getComputedStyle(el).backgroundColor);
        // A transparent or unset fill is the original defect; so is a bar that inherits the track.
        expect(background, `bar ${i} has no colour of its own`).not.toBe("rgba(0, 0, 0, 0)");
        expect(background).not.toBe("transparent");
      }

      // The four bars must not all be the same colour either — that was the other half of it.
      const colors = await fills.evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
      expect(new Set(colors).size, `every bar shares one colour: ${colors.join(", ")}`).toBeGreaterThan(1);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  /*
   * Basecamp "[Dashboard] Execution Status counts are incorrect". The breakdown dropped any status at
   * 0 (Blocked, in the reported workspace), re-sorted the buckets by count so they moved between
   * workspaces, and rounded each percentage alone — 65/35/2/1/1 of 104 read 101%. The screens tenant
   * is shared, so this asserts the invariants (all six, fixed order, counts and percents that add up)
   * rather than exact numbers another spec may be moving.
   */
  test("DSH-U-18 the workspace execution breakdown shows every status in a fixed order, and adds up", async ({ page }) => {
    const project = await createProject(api);
    try {
      // Only Passed is seeded, so at least this project contributes nothing to Blocked/Skipped/Retest.
      await seedRun(api, project.id, { statuses: ["Passed"], status: "Completed" });

      await page.goto("/dashboard");
      // .last(): the innermost matching <section>, in case the page layout wraps everything in one too.
      const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "Execution status" }) }).last();
      const buckets = section.locator("div.flex.flex-col.gap-1");
      await expect(buckets).toHaveCount(6);

      const labels = await buckets.locator("span.rounded-full").allTextContents();
      expect(labels.map((l) => l.trim())).toEqual(["Untested", "Passed", "Failed", "Blocked", "Skipped", "Retest"]);

      const percents = (await buckets.locator("div.flex.items-center > span:last-child").allTextContents()).map((t) =>
        Number(t.replace("%", "").trim()),
      );
      expect(percents.reduce((a, b) => a + b, 0), `percentages ${percents.join(" + ")}`).toBe(100);

      // Each "N of TOTAL" line uses the same TOTAL as the footer, and the Ns add up to it.
      const lines = (await buckets.locator("p.text-xs").allTextContents()).map((t) => t.match(/^(\d+) of (\d+)$/)!);
      const footer = Number((await section.getByText(/Total executions across all projects:/).locator("strong").textContent())!.trim());
      expect(lines.every((m) => Number(m[2]) === footer)).toBe(true);
      expect(lines.reduce((sum, m) => sum + Number(m[1]), 0)).toBe(footer);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-16 a large count doesn't break the card layout", { tag: '@tesbo.testId("TES-TC-739")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      // Not 10,000 real test cases — the layout question is about the rendered string's width.
      await page.goto(`/projects/${project.id}/dashboard`);
      const card = statCard(page, "Test cases");
      await card.evaluate((el) => {
        const value = el.querySelector("p");
        if (value) value.textContent = "123456";
      });

      const box = await card.boundingBox();
      const body = await page.locator("body").boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(body!.width + 1);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });
});

test.describe("project dashboard — runs, bugs and activity panels", () => {
  test.skip(!!skipReason, skipReason ?? "");

  let api: APIRequestContext;
  test.beforeAll(async () => {
    api = await screensApi();
  });
  test.afterAll(async () => {
    await api?.dispose();
  });

  test("DSH-U-18/24/28 an untouched project says so in each panel rather than showing zeros", { tag: '@tesbo.testId("TES-TC-740")' }, async ({
    page,
  }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);

      await expect(page.getByText("No test runs yet.")).toBeVisible();
      await expect(page.getByText("No open bugs right now.")).toBeVisible();
      await expect(page.getByText("0 open")).toBeVisible();
      // Not "No activity yet." — creating a project writes a project_created entry, so the feed
      // legitimately has one row from the moment the project exists. Note the missing article:
      // ENTITY_LABEL has no "project" key, so describeActivity falls back to the bare entity type
      // and reads "created project" where every other kind reads "created a ...".
      await expect(page.getByText("created project")).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-17 the runs panel shows at most four runs, newest first", { tag: '@tesbo.testId("TES-TC-741")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const names: string[] = [];
      for (let i = 0; i < 5; i++) {
        const run = await seedRun(api, project.id, { statuses: ["Passed"] });
        names.push(run.name);
      }

      await page.goto(`/projects/${project.id}/dashboard`);
      const runLinks = page.locator(`a[href*="/cycles/"]`);
      await expect(runLinks).toHaveCount(4);

      // The oldest of the five is the one left out.
      await expect(page.getByText(names[0], { exact: true })).toHaveCount(0);
      await expect(page.getByText(names[4], { exact: true })).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-19/20 a run row reports its status, counts and progress", { tag: '@tesbo.testId("TES-TC-742")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const run = await seedRun(api, project.id, {
        statuses: ["Passed", "Passed", "Failed", "Blocked", "Untested"],
        status: "In Progress",
      });

      await page.goto(`/projects/${project.id}/dashboard`);
      const row = page.locator(`a[href$="/cycles/${run.cycleId}"]`);

      await expect(row).toContainText(run.name);
      await expect(row).toContainText("In Progress");
      await expect(row).toContainText("2 passed");
      await expect(row).toContainText("1 failed");
      await expect(row).toContainText("1 blocked");
      // Four of the five have been executed; the untested one has not.
      await expect(row).toContainText("4/5 executed");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-21 a run with no test cases renders without NaN or a negative count", { tag: '@tesbo.testId("TES-TC-743")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const run = await seedRun(api, project.id, { statuses: [] });

      await page.goto(`/projects/${project.id}/dashboard`);
      const row = page.locator(`a[href$="/cycles/${run.cycleId}"]`);

      // The backend's LEFT JOIN reports untested: 1 for an empty cycle, so executed would be -1
      // without the clamp in the page.
      await expect(row).toContainText("0/0 executed");
      await expect(row).not.toContainText("NaN");
      await expect(row).not.toContainText("-1");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-22 a run row opens the run, and View all opens the list", { tag: '@tesbo.testId("TES-TC-744")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const run = await seedRun(api, project.id, { statuses: ["Passed"] });

      await page.goto(`/projects/${project.id}/dashboard`);
      await page.getByRole("link", { name: "View all" }).click();
      await page.waitForURL(/\/cycles$/);

      await page.goto(`/projects/${project.id}/dashboard`);
      await page.locator(`a[href$="/cycles/${run.cycleId}"]`).click();
      await page.waitForURL(new RegExp(`/cycles/${run.cycleId}$`));
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-23 a long run name is truncated rather than breaking the row", { tag: '@tesbo.testId("TES-TC-745")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const longName = `E2E Dash ${"Very Long Run Name ".repeat(8)}${uniqueSuffix()}`;
      const run = await seedRun(api, project.id, { statuses: ["Passed"], name: longName });

      await page.goto(`/projects/${project.id}/dashboard`);
      const row = page.locator(`a[href$="/cycles/${run.cycleId}"]`);
      const rowBox = await row.boundingBox();
      const bodyBox = await page.locator("body").boundingBox();

      expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(bodyBox!.width + 1);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-25/26/27 the severity panel lists all four bands against the open total", { tag: '@tesbo.testId("TES-TC-746")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await createBug(api, project.id, { severity: "Critical" });
      await createBug(api, project.id, { severity: "Critical" });
      await createBug(api, project.id, { severity: "Medium" });

      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("Bug severity breakdown")).toBeVisible();

      // Exact match: the open-bugs stat card's chip says "2 critical" in lower case, so only the
      // severity rows match these capitalised labels.
      for (const band of ["Critical", "High", "Medium", "Low"]) {
        await expect(page.getByText(band, { exact: true })).toBeVisible();
      }
      await expect(page.getByText("3 open")).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-27b open bugs with no severity get a Not selected row, and the rows add up to the total", async ({ page }) => {
    const project = await createProject(api);
    try {
      await createBug(api, project.id, { severity: "High" });
      await createBug(api, project.id, {});

      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("Bug severity breakdown")).toBeVisible();
      await expect(page.getByText("2 open")).toBeVisible();
      await expect(page.getByText("Not selected", { exact: true })).toBeVisible();
      // The stat card's chip names the worst real severity, never "not selected".
      await expect(page.getByText("1 high", { exact: true })).toBeVisible();
      await expect(page.getByText(/not selected/)).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-27c the Not selected row is absent when every open bug has a severity", async ({ page }) => {
    const project = await createProject(api);
    try {
      await createBug(api, project.id, { severity: "Low" });
      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("1 open")).toBeVisible();
      await expect(page.getByText("Not selected", { exact: true })).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-29/30 the activity feed describes real events and counts what it shows", { tag: '@tesbo.testId("TES-TC-747")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      const testcase = await createTestCase(api, project.id, { title: `E2E Dash Activity ${uniqueSuffix()}` });

      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("Recent activity")).toBeVisible();

      // entityName carries the external ID as well as the title ("SCR-TC-1 - <title>"), so the
      // sentence and the title are asserted separately rather than as one concatenation.
      const entry = page.getByText("created a test case:");
      await expect(entry).toBeVisible();
      await expect(entry).toContainText(testcase.title);
      await expect(page.getByText("No activity yet.")).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-35 the activity feed scrolls inside its own panel", { tag: '@tesbo.testId("TES-TC-748")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      for (let i = 0; i < 12; i++) await createTestCase(api, project.id);

      await page.goto(`/projects/${project.id}/dashboard`);
      // The feed is capped at 10 items and max-h-[640px]; the page must not grow to fit them.
      const scroller = page.locator("div.overflow-y-auto").last();
      const box = await scroller.boundingBox();
      expect(box!.height).toBeLessThanOrEqual(640);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-36/45 the dashboard reflects work done elsewhere after a reload", { tag: '@tesbo.testId("TES-TC-749")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);
      expect(await statValue(statCard(page, "Test cases"))).toBe("0");

      await createTestCase(api, project.id);
      await page.reload();

      expect(await statValue(statCard(page, "Test cases"))).toBe("1");
      await expect(page.getByText("No activity yet.")).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });
});

test.describe("project dashboard — loading, errors and navigation", () => {
  test.skip(!!skipReason, skipReason ?? "");

  let api: APIRequestContext;
  test.beforeAll(async () => {
    api = await screensApi();
  });
  test.afterAll(async () => {
    await api?.dispose();
  });

  test("DSH-U-37 the loading state is replaced by the dashboard", { tag: '@tesbo.testId("TES-TC-750")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("Recent test runs")).toBeVisible();
      await expect(page.getByText("Loading project…")).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-38 a project that can't be fetched sends the user back to the list", { tag: '@tesbo.testId("TES-TC-751")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.route(
        (url) => new RegExp(`/api/projects/${project.id}$`).test(url.pathname),
        (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }),
      );
      await page.goto(`/projects/${project.id}/dashboard`);

      await page.waitForURL("**/projects");
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  /*
   * Regression: the activity feed query ran past the 30s statement_timeout on a project with thousands
   * of test-case audit rows, answered 500, and the dashboard's all-or-nothing Promise.all bounced the
   * user to /projects after a 30s spinner. Only the summary gates the page; runs and activity are side
   * panels that distinguish a failed read from an empty response. Pathname-anchored so `/activity/summary` and the
   * project record itself are not swallowed by the stub.
   */
  for (const panel of [
    { id: "DSH-U-38b", name: "recent activity", path: "activity", empty: "No activity yet." },
    { id: "DSH-U-38c", name: "recent runs", path: "cycles", empty: "No test runs yet." },
  ]) {
    test(`${panel.id} a failing ${panel.name} panel does not send the user back to the list`, async ({ page }) => {
      const project = await createProject(api);
      try {
        let malformed = false;
        const panelRoute = (url: URL) => url.pathname === `/api/projects/${project.id}/${panel.path}`;
        await page.route(panelRoute, route => malformed
          ? route.fulfill({ json: panel.path === "cycles" ? [null] : { list: [null], total: 1 } })
          : route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }));

        await page.goto(`/projects/${project.id}/dashboard`);

        // The dashboard itself renders: header, plus both panels' headings.
        await expect(page.getByRole("heading", { name: project.name })).toBeVisible();
        await expect(page.getByText("Recent activity", { exact: true })).toBeVisible();
        await expect(page.getByText("Recent test runs", { exact: true })).toBeVisible();
        await expect(page.getByText(panel.empty)).toHaveCount(0);
        await expect(page.getByText(new RegExp(panel.name + " unavailable", "i"))).toBeVisible();
        // Well past any redirect the old code would have made; the URL must not have moved.
        await page.waitForTimeout(1500);
        await expect(page).toHaveURL(url => [project.id, encodeURIComponent(project.key)]
          .some(identity => url.pathname === `/projects/${identity}/dashboard`));

        // A fulfilled but unusable payload must retain the valid summary, not
        // crash the page or appear to be a genuine empty panel.
        malformed = true;
        await page.reload();
        await expect(page.getByText(new RegExp(panel.name + " unavailable", "i"))).toBeVisible();
        await expect(page.getByRole("heading", { name: project.name })).toBeVisible();
        await expect(page.getByText(panel.empty)).toHaveCount(0);
        await expect(page.getByText("Pass rate", { exact: true })).toBeVisible();
        await page.unroute(panelRoute);
        await page.reload();
        if (panel.path === "activity") {
          // createProject writes a project_created event; a valid activity read
          // must restore the actual entry rather than pretend this feed is empty.
          await expect(page.getByText(/created project/)).toBeVisible();
          await expect(page.getByText(panel.empty)).toHaveCount(0);
        } else {
          await expect(page.getByText(panel.empty)).toBeVisible();
        }
        await expect(page.getByText(new RegExp(panel.name + " unavailable", "i"))).toHaveCount(0);

        // Populate the cache, then degrade a client-side revisit. A second
        // visit with a held read must not resurrect the earlier complete cache.
        const onProjectPage = (url: URL, pageName: string) =>
          [project.id, encodeURIComponent(project.key)]
            .some(identity => url.pathname === `/projects/${identity}/${pageName}`);
        const evidence: Array<{ phase: string; event: string; path: string; status?: number }> = [];
        let phase = "leave-complete-dashboard";
        let degradedIntercepts = 0;
        let degradedResponses = 0;
        page.on("request", request => {
          const url = new URL(request.url());
          if (request.method() === "GET" && panelRoute(url)) {
            evidence.push({ phase, event: "request", path: url.pathname });
          }
        });
        page.on("response", response => {
          const url = new URL(response.url());
          if (response.request().method() === "GET" && panelRoute(url)) {
            evidence.push({ phase, event: "response", path: url.pathname, status: response.status() });
            if (phase === "return-to-degraded-dashboard" && response.status() === 503) degradedResponses++;
          }
        });
        try {
          await statCard(page, "Test cases").click();
          await expect(page).toHaveURL(url => onProjectPage(url, "testcases"));
          phase = "install-degraded-route";
          await page.route(panelRoute, async route => {
            degradedIntercepts++;
            evidence.push({ phase, event: "intercept-503", path: new URL(route.request().url()).pathname });
            await route.fulfill({ status: 503, json: { error: "Unavailable" } });
          });
          phase = "return-to-degraded-dashboard";
          await page.goBack();
          await expect(page).toHaveURL(url => onProjectPage(url, "dashboard"));
          await expect.poll(() => degradedIntercepts, { message: "Dashboard revisit must issue a fresh panel request" }).toBeGreaterThan(0);
          await expect.poll(() => degradedResponses, { message: "Dashboard revisit must receive the injected 503" }).toBeGreaterThan(0);
          await expect(page.getByText(new RegExp(panel.name + " unavailable", "i"))).toBeVisible();
          await expect(page.getByText("Pass rate", { exact: true })).toBeVisible();

          phase = "leave-degraded-dashboard";
          await statCard(page, "Test cases").click();
          await expect(page).toHaveURL(url => onProjectPage(url, "testcases"));
          await page.unroute(panelRoute);
          let release!: () => void;
          const held = new Promise<void>(resolve => { release = resolve; });
          let intercepted = false;
          await page.route(panelRoute, async route => {
            intercepted = true;
            evidence.push({ phase, event: "intercept-held", path: new URL(route.request().url()).pathname });
            await held;
            await route.continue();
          });
          try {
            phase = "return-with-held-read";
            await page.goBack();
            await expect(page).toHaveURL(url => onProjectPage(url, "dashboard"));
            await expect.poll(() => intercepted).toBe(true);
            await expect(page.getByText("Pass rate", { exact: true })).toHaveCount(0);
          } finally {
            release();
          }
          await expect(page.getByText("Pass rate", { exact: true })).toBeVisible();
          await expect(page.getByText(new RegExp(panel.name + " unavailable", "i"))).toHaveCount(0);
        } finally {
          const diagnostic = JSON.stringify({
            phase, pathname: new URL(page.url()).pathname, degradedIntercepts, degradedResponses, evidence,
          });
          console.log(`${panel.id} dashboard revisit diagnostic: ${diagnostic}`);
          await test.info().attach(`${panel.id}-dashboard-revisit.json`, { body: diagnostic, contentType: "application/json" });
        }
      } finally {
        await deleteProjects(api, [project.id]);
      }
    });
  }

  test("DSH-U-38d an unavailable dashboard summary preserves the project and retries without showing stale counts", async ({ page }) => {
    const project = await createProject(api);
    try {
      await createTestCase(api, project.id);
      const base = `/projects/${project.id}`;
      // RouteParamsProvider retains UUIDs for API calls/links, but rewrites the
      // address bar to the exact readable project key after resolution.
      const canonicalBase = `/projects/${encodeURIComponent(project.key)}`;
      let unavailable = true;
      const valid = await getDashboard(api, project.id);
      let malformed: Record<string, unknown> | null = null;
      let reads = 0;
      await page.route(
        url => url.pathname === `/api${base}/dashboard`,
        route => {
          reads++;
          return unavailable
            ? route.fulfill({ status: 503, json: { error: "Temporary summary failure" } })
            : malformed ? route.fulfill({ json: malformed }) : route.continue();
        },
      );
      await page.goto(base + "/dashboard");
      const error = page.getByRole("alert").filter({ hasText: "Project overview unavailable" });
      const retry = page.getByRole("button", { name: "Retry overview" });
      await expect(error).toBeVisible();
      await expect(page.getByRole("heading", { name: project.name })).toBeVisible();
      await expect(page).toHaveURL(canonicalBase + "/dashboard");
      await expect(page.getByRole("navigation", { name: "QA actions" })).toHaveCount(0);
      await expect(page.getByText("Pass rate", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "View roadmap" })).toHaveAttribute("href", base + "/roadmap");

      const beforeRetry = reads;
      await retry.click();
      await expect.poll(() => reads).toBeGreaterThan(beforeRetry);
      await expect(error).toBeVisible();
      await expect(page).toHaveURL(canonicalBase + "/dashboard");

      unavailable = false;
      await retry.click();
      await expect(page.getByRole("navigation", { name: "QA actions" })).toBeVisible();
      await expect(error).toHaveCount(0);
      expect(await statValue(statCard(page, "Test cases"))).toBe("1");
      await expect(page).toHaveURL(canonicalBase + "/dashboard");

      malformed = { testCases: { total: -1 } };
      await statCard(page, "Test cases").click();
      await expect(page).toHaveURL(canonicalBase + "/testcases");
      await page.goBack();
      await expect(error).toBeVisible();
      await expect(page.getByText("Pass rate", { exact: true })).toHaveCount(0);
      // Every mutation is otherwise a complete, valid summary from the real current project.
      // Counts rounded by the producer must not become misleading precision or impossible deltas.
      const malformedSummaries = [
        { ...valid, passRate: { ...valid.passRate, value: 33.3 } },
        { ...valid, executionProgress: { value: 66.7 } },
        { ...valid, passRate: { ...valid.passRate, deltaThisWeek: 101 } },
        { ...valid, passRate: { ...valid.passRate, deltaThisWeek: -101 } },
        { ...valid, passRate: { ...valid.passRate, deltaThisWeek: -0.5 } },
        { ...valid, coverage: { totalRequirements: 1, pct: 33.3 } },
        { ...valid, coverage: { totalRequirements: 0, pct: 0 } },
        { ...valid, coverage: { totalRequirements: 1, pct: null } },
      ];
      for (const receipt of malformedSummaries) {
        malformed = receipt;
        const response = page.waitForResponse(result =>
          new URL(result.url()).pathname === `/api${base}/dashboard` && result.status() === 200);
        await retry.click();
        await response;
        await expect(error).toBeVisible();
        await expect(page.getByText("Pass rate", { exact: true })).toHaveCount(0);
        await expect(page.getByRole("navigation", { name: "QA actions" })).toHaveCount(0);
        await expect(page).toHaveURL(canonicalBase + "/dashboard");
      }
      malformed = null;
      await retry.click();
      await expect(error).toHaveCount(0);
      expect(await statValue(statCard(page, "Test cases"))).toBe("1");

      // A cached successful summary must not be interpreted as current after a later failed read.
      await statCard(page, "Test cases").click();
      await expect(page).toHaveURL(canonicalBase + "/testcases");
      unavailable = true;
      await page.goBack();
      await expect(error).toBeVisible();
      await expect(page.getByText("Pass rate", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("navigation", { name: "QA actions" })).toHaveCount(0);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  for (const status of [403, 404]) {
    test(`DSH-U-38d a ${status} dashboard summary still returns to the projects list`, async ({ page }) => {
      const project = await createProject(api);
      try {
        await page.route(
          url => url.pathname === `/api/projects/${project.id}/dashboard`,
          route => route.fulfill({ status, json: { error: "Unavailable project" } }),
        );
        await page.goto(`/projects/${project.id}/dashboard`);
        await page.waitForURL("**/projects");
        await expect(page.getByRole("button", { name: "Retry overview" })).toHaveCount(0);
      } finally {
        await deleteProjects(api, [project.id]);
      }
    });
  }

  test("DSH-U-39 an unauthenticated visitor is sent to login", { tag: '@tesbo.testId("TES-TC-752")' }, async ({ browser }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const anonymous = await context.newPage();
      await anonymous.goto(`/projects/${tenant!.projectId}/dashboard`);
      await anonymous.waitForURL("**/login");
    } finally {
      await context.close();
    }
  });

  test("DSH-U-40 a project from another workspace leaks nothing", { tag: '@tesbo.testId("TES-TC-753")' }, async ({ page }) => {
    // Account A's smoke project, which this tenant has no access to.
    await page.goto("/projects/00000000-0000-0000-0000-000000000000/dashboard");
    await page.waitForURL("**/projects", { timeout: 15_000 });
  });

  test("DSH-U-41/42 navigating between projects never shows the previous project's data", { tag: '@tesbo.testId("TES-TC-754")' }, async ({
    page,
  }) => {
    const first = await createProject(api);
    const second = await createProject(api);
    try {
      await createTestCase(api, first.id);
      await createTestCase(api, first.id);
      await createTestCase(api, first.id);

      await page.goto(`/projects/${first.id}/dashboard`);
      await expect(page.getByRole("heading", { name: first.name })).toBeVisible();
      expect(await statValue(statCard(page, "Test cases"))).toBe("3");

      // Straight from one dashboard to the other — the page component stays mounted, so the
      // cancelled-request guard is what stops the first project's numbers rendering under the
      // second project's name.
      await page.goto(`/projects/${second.id}/dashboard`);
      await expect(page.getByRole("heading", { name: second.name })).toBeVisible();
      expect(await statValue(statCard(page, "Test cases"))).toBe("0");
      await expect(page.getByRole("heading", { name: first.name })).toHaveCount(0);
    } finally {
      await deleteProjects(api, [first.id, second.id]);
    }
  });

  test("DSH-U-43 going back from a project returns to the projects list", { tag: '@tesbo.testId("TES-TC-755")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await page.goto("/projects");
      await page.locator(`a[href="/projects/${project.id}/dashboard"]`).first().click();
      await page.waitForURL(`**/projects/${project.id}/dashboard`);

      await page.goBack();
      await page.waitForURL("**/projects");
      await expect(page.getByText("Tesbo Test Manager Projects")).toBeVisible();
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-44 reloading the dashboard renders the same thing", { tag: '@tesbo.testId("TES-TC-756")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      await createTestCase(api, project.id);
      await page.goto(`/projects/${project.id}/dashboard`);
      const before = await statValue(statCard(page, "Test cases"));

      await page.reload();
      await expect(page.getByRole("heading", { name: project.name })).toBeVisible();
      expect(await statValue(statCard(page, "Test cases"))).toBe(before);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-05 the dashboard renders without client-side errors", { tag: '@tesbo.testId("TES-TC-757")' }, async ({ page }) => {
    const project = await createProject(api);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      await seedRun(api, project.id, { statuses: ["Passed", "Failed"], status: "Completed" });
      await createBug(api, project.id, { severity: "High" });

      await page.goto(`/projects/${project.id}/dashboard`);
      await expect(page.getByText("Recent test runs")).toBeVisible();
      expect(pageErrors).toEqual([]);
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });

  test("DSH-U-15 the cards fit the viewport at common desktop widths", { tag: '@tesbo.testId("TES-TC-758")' }, async ({ page }) => {
    const project = await createProject(api);
    try {
      for (const width of [1280, 1440, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`/projects/${project.id}/dashboard`);
        await expect(page.getByText("Recent test runs")).toBeVisible();

        const overflows = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
        );
        expect(overflows, `the dashboard scrolls horizontally at ${width}px`).toBe(false);
      }
    } finally {
      await deleteProjects(api, [project.id]);
    }
  });
});

test.describe("project home workflow handoffs", () => {
  test.skip(!!skipReason, skipReason ?? "");

  test("recent results distinguish skipped and pending, and severity rows reopen the same bug scope", {
    tag: ["@functional", "@ui", "@regression", "@state", "@data-integrity", "@integration"],
  }, async ({ page }) => {
    const api = await screensApi();
    let projectId: string | undefined;
    try {
      const project = await createProject(api);
      projectId = project.id;
      const base = `/projects/${project.id}`;
      const endpoint = `/api${base}/bugs`;
      const scope = [
        { status: "Open", severity: "High" },
        { status: "Reopened", severity: "High" },
        { status: "Closed", severity: "High" },
        { status: "Open", severity: null },
        { status: "Closed", severity: null },
        { status: "In Progress", severity: "High" },
      ];
      type Bug = { id: string; externalId: string; title: string; status: string; severity: string | null };
      const seeded: Array<Omit<Bug, "externalId">> = [];
      let bugs: Bug[] = [];
      let runId = "";
      let runChoices: Array<{ id: string; name: string; environment: string; buildVersion: string }> = [];
      const resultSummary = "1 failed · 0 blocked · 1 pending";
      const boundaryName = `Checkout ${resultSummary} · Environment: Staging · Build: build-2`;

      const readBugs = async (): Promise<Bug[]> => {
        const response = await api.get(endpoint);
        expect(response.ok(), "read persisted project defects").toBe(true);
        return (await response.json() as Bug[]).map(({ id, externalId, title, status, severity }) =>
          ({ id, externalId, title, status, severity }));
      };
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

      await test.step("Prepare and independently read back the isolated project, run and complete defect population", async () => {
        for (const [index, fields] of scope.entries()) {
          const bug = await createBug(api, project.id, {
            title: `E2E Home checkout issue ${index} ${uniqueSuffix()}`,
            status: fields.status, severity: fields.severity ?? undefined,
          });
          seeded.push({ ...bug, ...fields });
        }
        bugs = await readBugs();
        expect(bugs.map(({ externalId, ...bug }) => bug).sort(byId)).toEqual([...seeded].sort(byId));
        expect(bugs.every(bug => !!bug.externalId)).toBe(true);
        expect(new Set(bugs.map(bug => bug.externalId)).size).toBe(scope.length);

        const saved: typeof runChoices = [];
        for (const [index, metadata] of [
          { name: "Checkout", environment: "QA", buildVersion: "build-1" },
          { name: "Checkout", environment: "Staging", buildVersion: `build-2 ${resultSummary}` },
          { name: "Checkout", environment: "QA", buildVersion: "build-1" },
          // A different saved title can imitate the final text of the Staging choice.
          { name: boundaryName, environment: "Other", buildVersion: "build-3" },
        ].entries()) {
          // Seed unique case titles, then deliberately save ambiguous run labels.
          const run = await seedRun(api, project.id, {
            name: `Checkout setup ${index + 1}`,
            statuses: ["Passed", "Failed", "Skipped", "Untested"], status: "In Progress",
          });
          if (index === 0) runId = run.cycleId;
          const updated = await api.patch(`/api/cycles/${run.cycleId}`, { data: metadata });
          expect(updated.ok(), await updated.text()).toBe(true);
          const response = await api.get(`/api/cycles/${run.cycleId}/executions`);
          expect(response.ok()).toBe(true);
          const executions = await response.json() as Array<{ id: string; status: string }>;
          expect(executions.map(e => e.id).sort()).toEqual([...run.executionIds].sort());
          expect(executions.map(e => e.status).sort()).toEqual(["Failed", "Passed", "Skipped", "Untested"]);
          saved.push({ id: run.cycleId, ...metadata });
        }
        const response = await api.get(`/api${base}/cycles`);
        expect(response.ok(), await response.text()).toBe(true);
        const persisted = await response.json() as Array<{ id: string; name: string; environment: string; buildVersion: string; failed: number; blocked: number; untested: number; skipped: number }>;
        expect(persisted).toHaveLength(saved.length);
        for (const record of saved) {
          expect(persisted.find(item => item.id === record.id)).toMatchObject({ ...record, failed: 1, blocked: 0, untested: 1, skipped: 1 });
        }
        // Retain the actual API list order; choice labels must not depend on it.
        runChoices = persisted.map(({ id, name, environment, buildVersion }) => ({ id, name, environment, buildVersion }));
        const summary = await getDashboard(api, project.id);
        expect(summary.openBugs.total).toBe(3);
        expect(summary.openBugs.bySeverity.High).toBe(2);
        expect(summary.openBugs.noSeverity).toBe(1);
      });

      // Expected members come from the seeded record identities, not from the
      // filtered response or from the dashboard count. Compare every rendered
      // key, including unexpected/duplicate rows, not just selected titles.
      const keys = (indices: number[]) => indices.map(index =>
        bugs.find(bug => bug.id === seeded[index].id)!.externalId).sort();
      const rows = page.locator("tbody tr");
      const assertScope = async (status: string, severity: string, indices: number[]) => {
        await expect(page).toHaveURL(url =>
          (url.pathname === base + "/bugs" || url.pathname === `/projects/${encodeURIComponent(project.key)}/bugs`) &&
          (url.searchParams.get("status") ?? "") === status &&
          (url.searchParams.get("severity") ?? "") === severity);
        await expect(page.getByLabel("Filter by status")).toHaveValue(status);
        await expect(page.getByLabel("Filter by severity")).toHaveValue(severity);
        await expect(rows).toHaveCount(indices.length);
        await expect.poll(async () => (await rows.locator("td:first-child a").allTextContents()).sort())
          .toEqual(keys(indices));
        for (const index of indices) {
          await expect(rows.getByText(seeded[index].title, { exact: true })).toBeVisible();
        }
        if (status === "open") {
          await expect(page.getByText(`Open and reopened bugs matching your filters · ${indices.length}`, { exact: true })).toBeVisible();
        }
      };

      await page.setViewportSize({ width: 390, height: 844 });
      await test.step("Open Project Home; see the saved run's skipped and pending results and the full row fits", async () => {
        await page.goto(base + "/dashboard");
        const row = page.locator(`a[href$="/cycles/${runId}"]`);
        for (const label of ["1 skipped", "1 pending", "3/4 executed"]) await expect(row).toContainText(label);
        await expect.poll(() => row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

        // These saved same-name choices share results; metadata and a neutral ordinal must
        // distinguish them in the same suggested-review control, even at this narrow width.
        const actions = page.getByRole("navigation", { name: "QA actions" });
        await expect(actions.getByRole("link").first()).toHaveAttribute("href", base + "/bugs?status=open");
        await actions.getByText(/More to review/).press("Enter");
        const choices = actions.getByRole("link", { name: /Review Checkout/ });
        await expect(choices).toHaveCount(4);
        const compareIdentity = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        const qa = runChoices.filter(record => record.environment === "QA").sort(compareIdentity);
        for (const [index, record] of qa.entries()) {
          const choice = actions.getByRole("link", { name: new RegExp(`Review Checkout.*Matching summary ${index + 1} of 2.*Environment: QA.*Build: build-1`) });
          await expect(choice).toHaveCount(1);
          await expect(choice).toHaveAttribute("href", base + "/cycles/" + record.id + "?result=Failed");
        }
        const collisionName = `Review ${boundaryName} ${resultSummary}`;
        const collisionRecords = runChoices.filter(record => record.environment === "Staging" || record.name === boundaryName).sort(compareIdentity);
        await expect(actions.getByRole("link", { name: collisionName, exact: true })).toHaveCount(0);
        for (const [index, record] of collisionRecords.entries()) {
          const choice = actions.getByRole("link", { name: `${collisionName} · Review choice ${index + 1}`, exact: true });
          await expect(choice).toHaveCount(1);
          await expect(choice).not.toContainText("Matching summary");
          await expect(choice).toHaveAttribute("href", base + "/cycles/" + record.id + "?result=Failed");
        }
        const target = runChoices.find(record => record.environment === "Staging")!;
        const staging = actions.getByRole("link", { name: `${collisionName} · Review choice ${collisionRecords.indexOf(target) + 1}`, exact: true });
        for (const choice of await choices.all()) {
          await expect(choice).toBeVisible();
          await expect.poll(() => choice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        await staging.focus();
        await expect(staging).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(url => [base, `/projects/${encodeURIComponent(project.key)}`].some(prefix =>
          url.pathname === prefix + "/cycles/" + target.id) && url.searchParams.get("result") === "Failed");
        await expect(page.getByRole("button", { name: /^Failed/, pressed: true })).toBeVisible();
        await page.goto(base + "/dashboard");
      });
      await test.step("Distinguish visually equivalent run choices without changing their destinations", async () => {
        const response = await api.get("/api" + base + "/cycles");
        expect(response.ok()).toBe(true);
        const savedRuns = await response.json() as Array<{ id: string; name: string; environment: string; buildVersion: string }>;
        const first = savedRuns[0];
        const second = savedRuns[1];
        expect(first.id).not.toBe(second.id);
        const pairs = [
          ["Checkout", "Check\u200bout"], ["Checkout", "Check\u00adout"],
          ["Checkout", "Check\u2060out"], ["Checkout", "Check\u200cout"],
          ["Checkout", "Check\u200dout"], ["Checkout", "Check\u200eout"],
          ["Checkout", "Check\u2066out\u2069"], ["Checkout", "Check\uFE0Fout"],
          ["Café", "Cafe\u0301"], ["Café", "Cafe\u200b\u0301"], ["Café", "Cafe\u034f\u0301"],
        ];
        let names = pairs[0];
        let reverseResponse = false;
        const orderedRecords = [first, second].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        const runsRoute = (url: URL) => url.pathname === "/api" + base + "/cycles";
        // Keep real run identities and counts; vary only the presentation payload.
        // This is a browser comparison regression, not proof of writer admission.
        await page.route(runsRoute, route => route.request().method() === "GET"
          ? route.fulfill({ json: [first, second].map((run, index) => ({
            ...run, name: names[index], environment: "QA", buildVersion: "build-1", releaseName: null,
          })).sort((a, b) => reverseResponse ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) }) : route.continue());
        try {
          const actions = page.getByRole("navigation", { name: "QA actions" });
          for (const pair of pairs) {
            names = pair;
            await page.reload();
            await actions.getByText(/More to review/).press("Enter");
            for (const width of [390, 1366]) {
              await page.setViewportSize({ width, height: 844 });
              for (const [index, record] of orderedRecords.entries()) {
                const href = base + "/cycles/" + record.id + "?result=Failed";
                const choice = actions.locator('a[href="' + href + '"]');
                await expect(choice).toHaveCount(1);
                await expect(choice).toBeVisible();
                await expect(choice).toContainText("Review choice " + (index + 1));
                await expect(choice).toHaveAccessibleName(new RegExp("Review choice " + (index + 1)));
                await choice.focus();
                await expect(choice).toBeFocused();
              }
            }
          }
          // Force a different response order for the same two identities and labels.
          // The baseline assigns ordinals by row position, so at least one direction fails.
          reverseResponse = true;
          await page.reload();
          await actions.getByText(/More to review/).press("Enter");
          for (const width of [390, 1366]) {
            await page.setViewportSize({ width, height: 844 });
            const links = actions.locator('a[href$="?result=Failed"]');
            await expect(links).toHaveCount(2);
            await expect.poll(() => links.evaluateAll(items => items.map(item => item.getAttribute("href"))))
              .toEqual([...orderedRecords].reverse().map(record => base + "/cycles/" + record.id + "?result=Failed"));
            for (const [index, record] of orderedRecords.entries()) {
              const choice = actions.getByRole("link", { name: new RegExp("Review choice " + (index + 1) + "$") });
              await expect(choice).toHaveCount(1);
              await expect(choice).toHaveAttribute("href", base + "/cycles/" + record.id + "?result=Failed");
            }
          }
          const target = actions.getByRole("link", { name: new RegExp("Review choice " + (orderedRecords.findIndex(record => record.id === second.id) + 1) + "$") });
          await expect(target).toHaveAttribute("href", base + "/cycles/" + second.id + "?result=Failed");
          await target.focus();
          await page.keyboard.press("Enter");
          await expect(page).toHaveURL(url => [base, "/projects/" + encodeURIComponent(project.key)].some(prefix =>
            url.pathname === prefix + "/cycles/" + second.id) && url.searchParams.get("result") === "Failed");
          await expect(page.getByRole("button", { name: /^Failed/, pressed: true })).toBeVisible();
        } finally {
          await page.unroute(runsRoute);
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await page.goto(base + "/dashboard");
      });
      await test.step("Follow High (2); see exactly the open and reopened High defects", async () => {
        await page.getByRole("link", { name: "Review open and reopened bugs · High (2)", exact: true }).click();
        await page.getByRole("button", { name: "List", exact: true }).click();
        await assertScope("open", "High", [0, 1]);
      });
      await test.step("Follow Not selected (1); verify only the open untriaged defect before and after refresh", async () => {
        await page.goto(base + "/dashboard");
        await page.getByRole("link", { name: "Review open and reopened bugs · Not selected (1)", exact: true }).click();
        await page.getByRole("button", { name: "List", exact: true }).click();
        await assertScope("open", "unset", [3]);
        await page.reload();
        await page.getByRole("button", { name: "List", exact: true }).click();
        await assertScope("open", "unset", [3]);
      });
      await test.step("Clear all; restore all six defects and verify that navigation did not change persisted records", async () => {
        await page.getByRole("button", { name: "Clear all", exact: true }).click();
        await expect(page).toHaveURL(url => !url.search);
        await assertScope("", "", [0, 1, 2, 3, 4, 5]);
        expect((await readBugs()).sort(byId)).toEqual([...bugs].sort(byId));
      });
    } finally {
      try {
        await deleteProjects(api, [projectId]);
      } finally {
        await api.dispose();
      }
    }
  });

  test("urgent bugs lead, unavailable runs stay unknown and missing links open uncovered requirements", async ({ page }) => {
    const base = `/projects/${tenant!.projectId}`;
    await page.route(url => url.pathname === "/api" + base + "/dashboard", route => route.fulfill({ json: {
      testCases: { total: 1, addedThisWeek: 0 }, passRate: { value: null, deltaThisWeek: null },
      executionProgress: { value: 0 }, plans: 0, suites: 0, activeRuns: 1,
      openBugs: { total: 1, bySeverity: { Critical: 1, High: 0, Medium: 0, Low: 0 } },
      coverage: { totalRequirements: 2, pct: 50 },
    } }));
    let available = true;
    await page.route(url => url.pathname === "/api" + base + "/cycles", route => available
      ? route.fulfill({ json: [{ id: "run", name: "Checkout", status: "In Progress", failed: 1, blocked: 0, untested: 1, passed: 0, skipped: 0, totalCases: 2, createdAt: "2026-12-17T12:00:00Z" }] })
      : route.fulfill({ status: 500, json: { error: "unavailable" } }));
    await page.goto(base + "/dashboard");
    const actions = page.getByRole("navigation", { name: "QA actions" });
    await expect(actions.getByRole("link").first()).toHaveAttribute("href", base + "/bugs?status=open");
    await actions.getByText(/More to review/).click();
    await expect(actions.getByRole("link", { name: /Review Checkout/ })).toBeVisible();
    available = false;
    await page.reload();
    await expect(actions).toContainText("Run results unavailable");
    await expect(actions).not.toContainText("Checkout");
    await actions.getByText(/More to review/).click();
    const request = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname === "/api" + base + "/tickets" && url.searchParams.get("coverage") === "uncovered";
    });
    await actions.getByRole("link", { name: /Review requirements without cases/ }).click();
    await request;
  });

  test("recent agent work points to individual failed and pending tasks", async ({ page }) => {
    const base = `/projects/${tenant!.projectId}`;
    await page.route(url => url.pathname === "/api" + base + "/agents/zyra", route => route.fulfill({ json: {
      agent: { name: "Zyra", active: true }, settings: { capabilities: {} }, aiKey: {},
      tasks: [{ id: "one", taskStatus: "in_review" }, { id: "two", taskStatus: "failed" }],
    } }));
    await page.goto(base + "/agents");
    const work = page.getByRole("region", { name: "Recent agent work" });
    await expect(work.getByRole("link", { name: /Investigate failures/ })).toHaveAttribute("href", base + "/agents/tasks/two");
    await expect(work.getByRole("link", { name: /Review pending work/ })).toHaveAttribute("href", base + "/agents/tasks/one");
  });

  test("a mismatched roadmap stays hidden, retry opens the pinned revision, multiple plans require a choice", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const id = tenant!.projectId;
    await page.route(url => url.pathname === `/api/projects/${id}/activity`, route => route.fulfill({ json: { total: 2, list: [
      { id: "human", actorKind: "user", actorId: "human-actor", actorEmail: null, actorName: "Sam", action: "updated", entityType: "testcase", entityId: "case", entityName: "Checkout flow", diff: null, createdAt: "2026-12-17T12:00:00Z" },
      { id: "agent", actorKind: "agent", actorId: null, actorEmail: null, actorName: "Zyra", action: "created", entityType: "task", entityId: "task", entityName: "Review voucher coverage", diff: null, createdAt: "2026-12-17T12:01:00Z" },
    ] } }));
    const base = `/projects/${id}`;
    const uuid = (value: number) => `a1111111-1111-4111-8111-${String(value).padStart(12, "0")}`;
    const plan = { label: "Regression", nextAction: "Check the saved scope", title: "Plan",
      documentId: uuid(1), versionId: uuid(101), versionNumber: 8 };
    const second = { ...plan, documentId: uuid(2), versionId: uuid(102),
      title: "Release plan", nextAction: "Inspect release tests" };
    const other = { ...plan, documentId: uuid(3), versionId: uuid(103), label: "New work" };
    const matching = { ...plan, documentId: uuid(4), versionId: uuid(104) };
    // Exact author text can include our generated marker. These are different plans,
    // not duplicate rows; neither may steal a matching-summary choice's accessible name.
    const crafted = [1, 2].map(position => ({ ...plan,
      documentId: uuid(4 + position), versionId: uuid(104 + position),
      nextAction: `${plan.nextAction} · Matching summary ${position} of 2`,
    }));
    const distinct = [
      { ...plan, documentId: uuid(7), versionId: uuid(107), title: "Plan · Check", nextAction: "Scope" },
      { ...plan, documentId: uuid(8), versionId: uuid(108), title: "Plan", nextAction: "Check · Scope" },
      { ...plan, documentId: uuid(9), versionId: uuid(109), title: "Regression", nextAction: "Plan · Check scope" },
      { ...plan, documentId: uuid(10), versionId: uuid(110), title: "Plan", nextAction: "Check scope" },
    ];
    const fieldCollision = [
      { ...plan, documentId: uuid(11), versionId: uuid(111), title: "Plan · Next project action: Check", nextAction: "Scope" },
      { ...plan, documentId: uuid(12), versionId: uuid(112), title: "Plan", nextAction: "Check · Next project action: Scope" },
    ];
    let unicodeChoices: typeof plan[] = [];
    let malformed: unknown;
    let mode = "wrong";
    await page.route(url => url.pathname === `/api${base}/roadmap`, route => route.fulfill({ json: mode === "malformed" ? malformed : {
      projectId: mode === "wrong" ? "other" : id,
      milestones: mode === "many" ? [plan, second, other]
        : mode === "matching" ? [plan, matching] : mode === "crafted" ? [plan, matching, ...crafted]
          : mode === "distinct" ? distinct : mode === "field-collision" ? fieldCollision
            : mode === "unicode" ? unicodeChoices : mode === "empty" ? [] : [plan],
    } }));
    await page.goto(base + "/dashboard");
    const work = page.getByRole("region", { name: "Continue testing" });
    await expect(work.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    await expect.poll(() => work.evaluate(el => el.clientWidth)).toBeGreaterThan(265);
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(work).not.toContainText(plan.nextAction);
    await expect(page.getByText(/Sam updated .*Checkout flow/)).toBeVisible();
    const agentEntry = page.getByText(/Zyra created .*Review voucher coverage/);
    await expect(agentEntry).toBeHidden();
    await page.getByText("Agent activity (1)").press("Enter");
    await expect(agentEntry).toBeVisible();
    await expect(work.getByRole("link", { name: "Review agent tasks" })).toHaveCount(0);
    await work.getByText("Investigation and agent tools").press("Enter");
    mode = "single";
    await work.getByRole("button", { name: "Retry" }).click();
    await expect(work.getByRole("link", { name: /View action details · Regression · Version 8/ })).toHaveAttribute("href", `${base}/knowledge-base/documents/${plan.documentId}/versions/${plan.versionId}`);
    await expect(work.getByRole("link", { name: "Investigate change impact" })).toHaveAttribute("href", base + "/agents/zyra/changes");
    await expect(work.getByRole("link", { name: "Review agent tasks" })).toHaveAttribute("href", base + "/agents/tasks");
    // Reject the entire response, including a valid prefix, before presenting
    // counts or actionable destinations. Exercise the same normal Retry path
    // for consecutive failures, then distinguish a verified empty result.
    const malformedRows = [
      undefined, null, {}, "bad",
      [plan, { ...second, documentId: undefined }],
      [plan, { ...second, versionId: "../other/" }],
      [plan, { ...second, versionNumber: 0 }],
      [plan, { ...second, title: null }],
      [plan, { ...second, nextAction: 2 }],
      [plan, { ...second, label: " " }],
      [plan, { ...second, documentId: plan.documentId }],
      [plan, plan],
      [plan, { ...second, versionId: plan.versionId }],
    ];
    const isRoadmapResponse = (url: string) => new URL(url).pathname === `/api${base}/roadmap`;
    mode = "malformed";
    for (const [index, milestones] of malformedRows.entries()) {
      await test.step(`Reject malformed milestone response ${index + 1} without count or link`, async () => {
        malformed = { projectId: id, milestones };
        const response = page.waitForResponse(res => isRoadmapResponse(res.url()) && res.status() === 200);
        if (index === 0) await page.reload();
        else await work.getByRole("button", { name: "Retry" }).click();
        await response;
        await expect(work.getByRole("alert")).toContainText("Couldn’t load milestones.");
        await expect(work.getByRole("link", { name: /View action details|Open plan/ })).toHaveCount(0);
        await expect(work.getByText(/No milestones yet|Choose a saved plan|Loading milestones|\d+ milestones/)).toHaveCount(0);
      });
    }
    mode = "empty";
    await work.getByRole("button", { name: "Retry" }).focus();
    await page.keyboard.press("Enter");
    await expect(work.getByText(/No milestones yet/)).toBeVisible();
    await expect(work.getByRole("alert")).toHaveCount(0);

    mode = "many";
    await page.reload();
    await expect(work).toContainText("3 milestones");
    await expect(work).not.toContainText(plan.nextAction);
    mode = "malformed";
    malformed = { projectId: id, milestones: [plan, { ...second, versionId: plan.versionId }] };
    await work.getByRole("link", { name: "View roadmap" }).click();
    const roadmapAlert = page.getByRole("alert").filter({ hasText: "Couldn’t load milestones." });
    await expect(roadmapAlert).toBeVisible();
    await expect(page.getByRole("link", { name: /View action details|Open plan/ })).toHaveCount(0);
    mode = "many";
    await roadmapAlert.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("link", { name: /View action details ·/ })).toHaveCount(3);
    const checkLink = async (name: string, documentId: string, versionId: string) => {
      const link = page.getByRole("link", { name, exact: true });
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute("href", `${base}/knowledge-base/documents/${documentId}/versions/${versionId}`);
      await link.focus();
      await expect(link).toBeFocused();
      return link;
    };
    await checkLink("View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope", plan.documentId, plan.versionId);
    await checkLink("View action details · Regression · Version 8 · Title: Release plan · Next project action: Inspect release tests", second.documentId, second.versionId);
    await checkLink("View action details · New work · Version 8", other.documentId, other.versionId);
    await expect(page.getByText(/Matching summary/)).toHaveCount(0);
    mode = "matching";
    await page.reload();
    await expect(page.getByRole("link", { name: /View action details ·/ })).toHaveCount(2);
    const firstChoice = await checkLink("View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope · Matching summary 1 of 2", plan.documentId, plan.versionId);
    const secondChoice = await checkLink("View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope · Matching summary 2 of 2", matching.documentId, matching.versionId);
    await expect(firstChoice.getByText("Matching summary 1 of 2", { exact: true })).toBeVisible();
    await expect(secondChoice.getByText("Matching summary 2 of 2", { exact: true })).toBeVisible();

    mode = "crafted";
    await page.reload();
    const allChoices = page.getByRole("link", { name: /View action details ·/ });
    await expect(allChoices).toHaveCount(4);
    const finalNames = await allChoices.evaluateAll(links => links.map(link => link.getAttribute("aria-label")));
    expect(new Set(finalNames).size).toBe(4);
    await checkLink("Matching summary 1 of 2 · View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope", plan.documentId, plan.versionId);
    await checkLink("Matching summary 2 of 2 · View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope", matching.documentId, matching.versionId);
    for (const [index, item] of crafted.entries()) {
      await checkLink(`View action details · Regression · Version 8 · Title: Plan · Next project action: Check the saved scope · Matching summary ${index + 1} of 2`,
        item.documentId, item.versionId);
    }
    await expect(page.getByText("Matching summary 1 of 2", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Matching summary 2 of 2", { exact: true })).toHaveCount(1);

    mode = "distinct";
    await page.reload();
    await expect(page.getByRole("link", { name: /View action details ·/ })).toHaveCount(4);
    const fieldNames = [
      "Title: Plan · Check · Next project action: Scope",
      "Title: Plan · Next project action: Check · Scope",
      "Next project action: Plan · Check scope",
      "Title: Plan · Next project action: Check scope",
    ];
    for (const [index, item] of distinct.entries()) {
      await checkLink(`View action details · Regression · Version 8 · ${fieldNames[index]}`, item.documentId, item.versionId);
    }
    await expect(page.getByText(/Matching summary/)).toHaveCount(0);

    mode = "field-collision";
    await page.reload();
    await expect(page.getByRole("link", { name: /View action details ·/ })).toHaveCount(2);
    for (const [index, item] of fieldCollision.entries()) {
      const choice = `Choice ${index + 1} of 2`;
      const link = await checkLink(`View action details · Regression · Version 8 · Title: Plan · Next project action: Check · Next project action: Scope · ${choice}`, item.documentId, item.versionId);
      await expect(link.getByText(choice, { exact: true })).toBeVisible();
    }
    await expect(page.getByText(/Matching summary/)).toHaveCount(0);

    await test.step("Distinguish visually equivalent saved choices without changing their destinations", async () => {
      mode = "unicode";
      const pairs = [
        [{ ...plan, label: "Café", title: "Café" },
          { ...second, label: "Cafe\u200b\u0301", title: "Cafe\u200b\u0301", nextAction: plan.nextAction }],
        [plan, { ...matching, title: "Pl\u00adan" }],
        [plan, { ...matching, nextAction: "Check the saved\u2060 scope" }],
      ];
      for (const pair of pairs) {
        unicodeChoices = pair;
        await page.reload();
        const choices = page.getByRole("link", { name: /View action details ·/ });
        await expect(choices).toHaveCount(2);
        for (const [index, item] of pair.entries()) {
          const marker = "Choice " + (index + 1) + " of 2";
          const link = choices.filter({ has: page.getByText(marker, { exact: true }) });
          await expect(link).toHaveCount(1);
          await expect(link.getByText(marker, { exact: true })).toBeVisible();
          await expect(link).toHaveAccessibleName(new RegExp(marker));
          await expect(link).toHaveAttribute("href", base + "/knowledge-base/documents/" + item.documentId + "/versions/" + item.versionId);
          await link.focus();
          await expect(link).toBeFocused();
        }
        await expect(page.getByText(/Matching summary/)).toHaveCount(0);
      }
      const invisibleSuffix = { ...crafted[0], nextAction: plan.nextAction + " · Choice 1 of\u200b 2" };
      unicodeChoices = [plan, { ...matching, title: "Pl\u00adan" }, invisibleSuffix];
      await page.reload();
      const links = page.getByRole("link", { name: /View action details ·/ });
      await expect(links).toHaveCount(3);
      const first = links.filter({ has: page.getByText("Choice 1 of 2", { exact: true }) });
      await expect(first).toHaveAccessibleName(/^Choice 1 of 2 · View action details/);
      await expect(first).toHaveAttribute("href", base + "/knowledge-base/documents/" + plan.documentId + "/versions/" + plan.versionId);
      await expect(links.nth(2)).toHaveAttribute("href", base + "/knowledge-base/documents/" + invisibleSuffix.documentId + "/versions/" + invisibleSuffix.versionId);
    });

    await test.step("Retire mounted milestone links during authority changes and retry a newly refused read", async () => {
      // The real workspace-switch action changes request authority even when its
      // acknowledgement is refused. Keep the isolated workspace unchanged.
      const authorityApi = await screensApi();
      const releases: Array<() => void> = [];
      const gate = () => {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        releases.push(release);
        return { wait, release };
      };
      try {
        // Browser paths canonicalize the UUID to a readable project key,
        // while the API and generated link hrefs continue to use UUIDs.
        const routeRead = await authorityApi.get("/api/route-resolve", { params: { project: id } });
        expect(routeRead.ok()).toBeTruthy();
        const resolved = await routeRead.json();
        expect(resolved.projectId).toBe(id);
        expect(typeof resolved.projectKey).toBe("string");
        expect(resolved.projectKey).not.toBe("");
        const canonicalBase = `/projects/${encodeURIComponent(resolved.projectKey)}`;
        const workspaceRead = await authorityApi.get("/api/workspaces");
        expect(workspaceRead.ok()).toBeTruthy();
        const workspaces = await workspaceRead.json();
        const active = workspaces.find((workspace: { isActive: boolean }) => workspace.isActive);
        expect(active?.id).toBeTruthy();
        const alternate = { ...active, id: uuid(999), name: "Simulated roadmap switch", isActive: false };
        expect(workspaces.some((workspace: { id: string }) => workspace.id === alternate.id)).toBeFalsy();
        await page.route(url => url.pathname === "/api/workspaces", route =>
          route.request().method() === "GET"
            ? route.fulfill({ json: [active, alternate] }) : route.continue());
        let switchRequests = 0;
        let switchGate = gate();
        await page.route(url => url.pathname === `/api/workspaces/${alternate.id}/switch`, async route => {
          expect(route.request().method()).toBe("POST");
          switchRequests += 1;
          await switchGate.wait;
          await route.fulfill({ status: 403, json: { error: "Roadmap switch refused for this fixture" } });
        });

        const retired = { ...plan, label: "Retired delayed plan", nextAction: "Retired delayed action",
          documentId: uuid(13), versionId: uuid(113) };
        const fresh = { ...plan, label: "Current plan", nextAction: "Current project action",
          documentId: uuid(14), versionId: uuid(114) };
        let phase: "initial" | "held" | "denied" | "fresh" = "initial";
        let readGate = gate();
        let readRequests = 0;
        let heldRequests = 0;
        let denyRequests = 0;
        await page.route(url => isRoadmapResponse(url.href), async route => {
          readRequests += 1;
          if (phase === "held") {
            heldRequests += 1;
            await readGate.wait;
            // The old request can be aborted by the authority boundary. If it
            // reaches the browser, this distinct retired payload must stay hidden.
            try {
              await route.fulfill({ json: { projectId: id, milestones: [retired] } });
            } catch (error) {
              if (route.request().failure()?.errorText !== "net::ERR_ABORTED") throw error;
            }
            return;
          }
          if (phase === "denied") {
            denyRequests += 1;
            return route.fulfill({ status: 403, json: { error: "Roadmap read refused" } });
          }
          return route.fulfill({ json: { projectId: id, milestones: [phase === "fresh" ? fresh : plan] } });
        });
        // Use the normal desktop switcher and verify both Home and Roadmap
        // remain mounted on their same project routes through refused switches.
        await page.setViewportSize({ width: 1280, height: 900 });
        for (const destination of ["/dashboard", "/roadmap"]) {
          phase = "initial";
          await page.goto(base + destination);
          await expect(page).toHaveURL(url => url.pathname === canonicalBase + destination);
          const surface = destination === "/dashboard" ? work : page;
          const links = surface.getByRole("link", { name: /View action details ·/ });
          const stale = surface.getByRole("link", { name: /View action details · Regression · Version 8/ });
          await expect(stale).toBeVisible();
          await stale.focus();
          await expect(stale).toBeFocused();

          const switcher = page.getByRole("button", { name: "Switch workspace" });
          const target = page.getByRole("button", { name: /Simulated roadmap switch/ });
          async function beginSwitch() {
            switchGate = gate();
            const prior = switchRequests;
            if (!(await target.isVisible())) await switcher.click();
            await target.click();
            await expect.poll(() => switchRequests).toBe(prior + 1);
            await expect(surface.getByRole("status").filter({ hasText: "Checking your current access…" })).toBeVisible();
            await expect(links).toHaveCount(0);
            await expect(surface.getByText(plan.nextAction, { exact: true })).toHaveCount(0);
            await expect(page).toHaveURL(url => url.pathname === canonicalBase + destination);
          }
          const firstReads = readRequests;
          await beginSwitch();
          expect(readRequests).toBe(firstReads);
          phase = "held";
          readGate = gate();
          const priorHeld = heldRequests;
          switchGate.release();
          await expect.poll(() => heldRequests).toBe(priorHeld + 1);
          await expect(page.getByText("Roadmap switch refused for this fixture", { exact: true })).toBeVisible();
          await expect(links).toHaveCount(0);
          await expect(surface.getByRole("status").filter({ hasText: "Loading milestones…" })).toBeVisible();

          const beforeSecond = readRequests;
          await beginSwitch();
          expect(readRequests).toBe(beforeSecond);
          phase = "denied";
          const priorDenied = denyRequests;
          readGate.release();
          await expect(surface.getByText(retired.nextAction, { exact: true })).toHaveCount(0);
          switchGate.release();
          await expect.poll(() => denyRequests).toBe(priorDenied + 1);
          const alert = surface.getByRole("alert").filter({ hasText: "Couldn’t load milestones." });
          await expect(alert).toBeVisible();
          await expect(links).toHaveCount(0);
          await expect(surface.getByText(retired.nextAction, { exact: true })).toHaveCount(0);
          await expect(page).toHaveURL(url => url.pathname === canonicalBase + destination);

          // A newly authorized response is a new decision, not a resurrected snapshot.
          if (await target.isVisible()) await switcher.click();
          phase = "fresh";
          const retry = alert.getByRole("button", { name: "Retry" });
          await retry.focus();
          await expect(retry).toBeFocused();
          await page.keyboard.press("Enter");
          const authorized = surface.getByRole("link", { name: "View action details · Current plan · Version 8", exact: true });
          await expect(authorized).toHaveAttribute("href", `${base}/knowledge-base/documents/${fresh.documentId}/versions/${fresh.versionId}`);
          await authorized.focus();
          await expect(authorized).toBeFocused();
          await expect(links).toHaveCount(1);
          await expect(surface.getByText(retired.nextAction, { exact: true })).toHaveCount(0);
        }
      } finally {
        for (const release of releases) release();
        await authorityApi.dispose();
      }
    });
  });

  test("a failed run list offers recovery, followed by a confirmed empty list", async ({ page }) => {
    const path = `/projects/${tenant!.projectId}/cycles`;
    let failed = true;
    await page.route(url => url.pathname === "/api" + path, route =>
      failed ? route.fulfill({ status: 500, json: { error: "unavailable" } }) : route.fulfill({ json: [] }));
    await page.goto(path);
    await expect(page.getByText("Couldn’t refresh runs.", { exact: false })).toBeVisible();
    await expect(page.getByText("No test runs yet")).toHaveCount(0);
    failed = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("link", { name: "Review test cases" })).toBeVisible();
  });

  test("execution coverage distinguishes an empty repository from unexecuted cases", async ({ page }) => {
    const base = `/projects/${tenant!.projectId}`;
    let total = 0;
    await page.route(url => url.pathname === "/api" + base + "/reports/insights", route =>
      route.fulfill({ json: { healthScore: 0, healthLabel: "Fixture", flakyTests: [], coverageGaps: [], untestedP1Count: 0, coverageBySuite: [{ suiteName: "Scope", total, covered: 0, pct: 0 }] } }));
    await page.goto(base + "/reports");
    const tile = page.getByText("Execution coverage", { exact: true }).locator("..");
    await expect(tile).toContainText("No test cases");
    await expect(tile).toContainText("—");
    total = 3;
    await page.reload();
    await expect(tile).toContainText("0 of 3 cases executed");
    await expect(tile).toContainText("0%");
  });
});
