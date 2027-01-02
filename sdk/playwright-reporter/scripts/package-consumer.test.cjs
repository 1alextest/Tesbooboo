const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const { runNode } = require("../test-support/reporter.cjs");
const { consumerTempRoot } = require("../test-support/temp.cjs");

// Prove the smoke refuses incomplete builds. These are newly-created, minimal package fixtures;
// never rename/remove checkout artifacts to simulate a broken publish.
for (const missing of ["dist/index.js", "dist/index.d.ts", "dist/cli.js"]) {
  test(`packed consumer smoke fails, without a skip or rebuild, when ${missing} is missing`, async () => {
    const root = await fs.mkdtemp(path.join(consumerTempRoot(), "tesbo consumer missing-"));
    try {
      for (const dir of ["scripts", "test-support", "dist"]) await fs.mkdir(path.join(root, dir));
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({
        name: "@tesbox/playwright-reporter",
        main: "dist/index.js",
        types: "dist/index.d.ts",
        bin: { "playwright-reporter": "dist/cli.js", "tesbo-playwright": "dist/cli.js" }
      }));
      for (const artifact of ["dist/index.js", "dist/index.d.ts", "dist/cli.js"]) {
        if (artifact !== missing) await fs.writeFile(path.join(root, artifact), "// fixture\n");
      }
      for (const file of ["scripts/package-consumer.cjs", "test-support/reporter.cjs", "test-support/temp.cjs"]) {
        await fs.writeFile(path.join(root, file), await fs.readFile(path.resolve(__dirname, "..", file)));
      }
      const result = await runNode([path.join(root, "scripts", "package-consumer.cjs")], { cwd: root });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /\[package-consumer\] FAILED:.*ENOENT/);
      assert.ok(result.output.includes(path.basename(missing)), result.output);
      assert.doesNotMatch(result.output, /external consumer created|npm pack contains/);
      await assert.rejects(fs.stat(path.join(root, missing)), { code: "ENOENT" });
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
}

// The checkout is another real consumer. Exercise its actual Playwright configuration with
// the same disposable loopback ingest receipt, never the application's global setup or credentials.
// Copy only its configuration inputs and SDK source to a fresh directory: no dist, registry reporter,
// project fixtures, .env or mutable native data can be observed from the child.
const { PROJECT, TOKEN, RUN, CASE, withIngest } = require("../test-support/reporter.cjs");
const repoRoot = path.resolve(__dirname, "../../..");

async function checkoutFixture(outcome, token, enabled) {
  const root = await fs.mkdtemp(path.join(consumerTempRoot(), "tesbo checkout reporter-"));
  const e2e = path.join(root, "e2e");
  try {
    for (const dir of ["utils", "api", ".auth"]) await fs.mkdir(path.join(e2e, dir), { recursive: true });
    for (const file of ["playwright.config.ts", "utils/env.ts", "utils/env-file.ts", "utils/target-admission.cjs"]) {
      await fs.copyFile(path.join(repoRoot, "e2e", file), path.join(e2e, file));
    }
    const sdkDir = path.join(root, "sdk/playwright-reporter");
    await fs.mkdir(sdkDir, { recursive: true });
    await fs.cp(path.join(repoRoot, "sdk/playwright-reporter/src"), path.join(sdkDir, "src"), { recursive: true });
    await fs.copyFile(path.join(repoRoot, "sdk/playwright-reporter/package.json"), path.join(sdkDir, "package.json"));
    // Reuse the installed, locked Playwright tooling of this SDK test; not the packed package.
    await fs.symlink(path.resolve(__dirname, "../node_modules"), path.join(e2e, "node_modules"), "junction");
    await fs.writeFile(path.join(e2e, "global-setup.ts"), "export default async function setup() {}\n");
    await fs.writeFile(path.join(e2e, ".auth/state.json"), JSON.stringify({ cookies: [], origins: [] }));
    await fs.writeFile(path.join(e2e, "api/reporter.spec.ts"), `
import {test, expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
test("synthetic attached assertion", { tag: '@tesbo.testId("${CASE}")' }, async ({}, info) => {
  const target = info.outputPath("first.txt");
  await writeFile(target, "synthetic attachment");
  await info.attach("first.txt", { path: target, contentType: "text/plain" });
  expect(1).toBe(2);
});`);
    await withIngest(outcome, async (baseUrl, calls, fixture) => {
      // Allowlist OS/tool variables only. CI identity, API tokens, target approvals, npm config,
      // database/storage settings and other workspace data are intentionally not inherited.
      const env = {};
      for (const key of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      Object.assign(env, { HOME: root, USERPROFILE: root, FORCE_COLOR: "0",
        API_BASE_URL: baseUrl, WEB_BASE_URL: baseUrl, TESBO_BASE_URL: baseUrl, TESBO_PROJECT_ID: PROJECT,
        ...(token ? { TESBO_API_TOKEN: TOKEN } : {}), ...(enabled === undefined ? {} : { TESBO_REPORTER_ENABLED: enabled }) });
      const result = await runNode([require.resolve("@playwright/test/cli"), "test", "api/reporter.spec.ts",
        "--project=api", "--workers=1", "--retries=0", "--config=playwright.config.ts"], { cwd: e2e, env, timeout: 40_000 });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /synthetic attached assertion/);
      assert.match(result.output, /Expected: 2[\s\S]*Received: 1/);
      // Playwright creates its own error-context.md as the second log attachment.
      assert.match(result.output, /attachment #1: first\.txt/);
      assert.match(result.output, /Error Context: .*error-context\.md/);
      if (token && enabled !== "0") {
        const prefix = `/api/projects/${PROJECT}/automation`;
        assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), [
          `POST ${prefix}/cases/resolve`, `POST ${prefix}/runs`, `POST ${prefix}/runs/${RUN}/results`,
          `POST ${prefix}/runs/${RUN}/results/${CASE}/evidence`, `PATCH ${prefix}/runs/${RUN}/close`
        ], result.output);
        assert.equal(fixture.evidenceAdmissions, 1, "an unconfirmed upload must never be replayed");
        assert.equal(fixture.closureApplied, true);
        assert.equal(calls[2].body.status, "fail");
        assert.deepEqual(calls[4].body, { status: "completed", summary: { total: 1, passed: 0, failed: 1, skipped: 0 } });
        if (outcome === "evidence-503-after-admission") {
          assert.match(result.output, /evidence upload outcome unconfirmed; not retried/);
        } else {
          assert.doesNotMatch(result.output, /evidence upload outcome unconfirmed|request\(s\) to Tesbo failed/);
        }
      } else {
        assert.deepEqual(calls, [], result.output);
        assert.equal(fixture.evidenceAdmissions, 0);
      }
      assert.equal(result.output.includes(TOKEN), false, "fixture token must not be logged");
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

test("checkout reporter sends evidence once when the receipt is unconfirmed", () => checkoutFixture("evidence-503-after-admission", true));
test("checkout reporter still admits acknowledged evidence and closes", () => checkoutFixture("evidence-stored-two", true));
test("checkout reporter opt-out with a token sends nothing", () => checkoutFixture("evidence-stored-two", true, "0"));
test("checkout reporter without an injected token sends nothing", () => checkoutFixture("evidence-stored-two", false));
