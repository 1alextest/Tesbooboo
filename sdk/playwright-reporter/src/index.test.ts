import assert from "node:assert/strict";
import { test } from "node:test";
import type { FullConfig, Suite } from "@playwright/test/reporter";
import TesboReporter, { TesboClient } from "./index";
import { ENV_BASE_URL, ENV_PROJECT_ID, ENV_TOKEN } from "./config";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { FullResult, TestCase, TestResult } from "@playwright/test/reporter";
import { PROJECT, TOKEN, RUN, CASE, withIngest, runPlaywrightFixture } from "../test-support/reporter.cjs";

const BASE = "https://api-app-stage.tesbo.io";

/** Minimal stand-ins: every assertion below is reached before the suite or config is inspected. */
const fakeConfig = { shard: null } as unknown as FullConfig;
const emptySuite = { allTests: () => [] } as unknown as Suite;

/**
 * Runs `body` with the three env vars forced to a known state.
 *
 * Necessary because `resolveConfig` reads `process.env`, and this machine's own shell may export
 * them — a test that passed only because the developer had a token exported would be worthless.
 */
async function withEnv(vars: Record<string, string | undefined>, body: () => Promise<void>): Promise<void> {
  const names = [ENV_BASE_URL, ENV_PROJECT_ID, ENV_TOKEN];
  const saved = new Map(names.map((n) => [n, process.env[n]]));
  try {
    for (const name of names) {
      const value = vars[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Swallows the reporter's console output so the test log stays readable, and returns what it said. */
async function captureLogs(body: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const realLog = console.log;
  const realWarn = console.warn;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await body();
  } finally {
    console.log = realLog;
    console.warn = realWarn;
  }
  return lines.join("\n");
}

/* ─────────────────────────── partial config is a hard failure ─────────────────────────── */

/*
 * The behaviour the whole config split exists for. A run that reported nothing while exiting 0 is
 * indistinguishable from a run that reported everything, so a half-configured reporter must stop the
 * suite — with `requireConfig` off, which is the default.
 */
test("a missing token throws at collection time, even with requireConfig off", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter({ baseUrl: BASE, projectId: PROJECT });
    await assert.rejects(() => reporter.onBegin(fakeConfig, emptySuite), /TESBO_API_TOKEN is missing/);
  });
});

test("a missing base url throws — it is never assumed", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter({ projectId: PROJECT, token: TOKEN });
    await assert.rejects(() => reporter.onBegin(fakeConfig, emptySuite), /TESBO_BASE_URL is missing/);
  });
});

test("a missing project id throws", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter({ baseUrl: BASE, token: TOKEN });
    await assert.rejects(() => reporter.onBegin(fakeConfig, emptySuite), /TESBO_PROJECT_ID is missing/);
  });
});

test("an unusable base url throws rather than being retried against all run", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter({ baseUrl: "not-a-url", projectId: PROJECT, token: TOKEN });
    await assert.rejects(() => reporter.onBegin(fakeConfig, emptySuite), /must start with http/);
  });
});

/* ─────────────────────────── nothing configured is an opt-out ─────────────────────────── */

/*
 * Card §7's case: a fork's pull request build has no secrets and must still be able to run the
 * suite. This is the one state allowed to degrade quietly.
 */
test("nothing configured disables the reporter without failing the suite", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter();
    const logs = await captureLogs(async () => {
      await reporter.onBegin(fakeConfig, emptySuite);
      await reporter.onEnd({ status: "passed" } as never);
    });
    assert.match(logs, /not configured/);
  });
});

test("requireConfig turns that opt-out into an error", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
    const reporter = new TesboReporter({ requireConfig: true });
    await assert.rejects(() => reporter.onBegin(fakeConfig, emptySuite), /not configured/);
  });
});

test("enabled: false short-circuits before any config is looked at", async () => {
  await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: PROJECT, [ENV_TOKEN]: undefined }, async () => {
    // This env would otherwise be `incomplete` and throw; opting out must win over that.
    const reporter = new TesboReporter({ enabled: false, requireConfig: true });
    await reporter.onBegin(fakeConfig, emptySuite);
  });
});

/* ─────────────────────────── env vars are honoured ─────────────────────────── */

/*
 * Reaches the "no tagged tests" guard, which proves config resolution succeeded from the environment
 * alone and stopped before opening a run — so this test makes no network call.
 */
test("a complete environment resolves, then stops on an untagged suite", async () => {
  await withEnv({ [ENV_BASE_URL]: BASE, [ENV_PROJECT_ID]: PROJECT, [ENV_TOKEN]: TOKEN }, async () => {
    const reporter = new TesboReporter();
    const logs = await captureLogs(async () => {
      await reporter.onBegin(fakeConfig, emptySuite);
      await reporter.onEnd({ status: "passed" } as never);
    });
    assert.match(logs, /no test carries a/);
  });
});

test("an untagged suite is reported as untagged, not as a config problem", async () => {
  await withEnv({ [ENV_BASE_URL]: BASE, [ENV_PROJECT_ID]: PROJECT, [ENV_TOKEN]: TOKEN }, async () => {
    const reporter = new TesboReporter();
    const logs = await captureLogs(async () => {
      await reporter.onBegin(fakeConfig, emptySuite);
      await reporter.onEnd({ status: "passed" } as never);
    });
    assert.equal(logs.includes("not configured"), false);
  });
});

/*
 * strict mode is about the *suite* (untagged tests), requireConfig about the *environment*. Keeping
 * them separate matters: a fully-tagged suite with no credentials and a fully-credentialled run over
 * an untagged suite are different problems with different fixes.
 */
test("strict mode fails an untagged suite even when the config is complete", async () => {
  await withEnv({ [ENV_BASE_URL]: BASE, [ENV_PROJECT_ID]: PROJECT, [ENV_TOKEN]: TOKEN }, async () => {
    const suite = {
      allTests: () => [{ tags: [], annotations: [], titlePath: () => ["file.spec.ts", "a test"] }]
    } as unknown as Suite;
    const reporter = new TesboReporter({ strict: true });
    await assert.rejects(() => reporter.onBegin(fakeConfig, suite), /strict mode/);
  });
});

function linkedTest(): TestCase {
  return { tags: [`@tesbo.testId("${CASE}")`], annotations: [], titlePath: () => ["close fixture"] } as unknown as TestCase;
}

async function runLifecycle(baseUrl: string, status: FullResult["status"] = "passed", extra: { retries?: number; unlinked?: boolean; evidence?: string; strict?: boolean } = {}) {
  const reporter = new TesboReporter({ baseUrl, projectId: PROJECT, token: TOKEN, retries: extra.retries ?? 1, strict: extra.strict, timeoutMs: 1_000, attachEvidence: extra.evidence ? "always" : "never" });
  const tagged = linkedTest();
  const unlinked = { tags: [], annotations: [], titlePath: () => ["unlinked fixture"] } as unknown as TestCase;
  const suite = { allTests: () => extra.unlinked ? [tagged, unlinked] : [tagged] } as unknown as Suite;
  return captureLogs(async () => {
    await reporter.onBegin(fakeConfig, suite);
    reporter.onTestEnd(tagged, {
      status: "passed", duration: 1, retry: 0,
      attachments: extra.evidence ? [{ name: "screenshot", path: extra.evidence, contentType: "image/png" }] : []
    } as unknown as TestResult);
    if (extra.unlinked) reporter.onTestEnd(unlinked, { status: "passed", duration: 1, retry: 0, attachments: [] } as unknown as TestResult);
    await reporter.onEnd({ status } as FullResult);
  });
}

for (const outcome of ["denied", "unavailable", "disconnect", "timeout", "lost-ack", "invalid-json", "empty", "null", "array", "wrong-run", "missing-mismatch", "invalid-mismatch", "invalid-pair", "invalid-status", "invalid-already"] as const) {
  test(`close ${outcome} is non-fatal and never claims confirmed closure`, async () => {
    await withEnv({ [ENV_BASE_URL]: undefined, [ENV_PROJECT_ID]: undefined, [ENV_TOKEN]: undefined }, async () => {
      await withIngest(outcome, async (baseUrl, calls, fixture) => {
        const exitCode = process.exitCode;
        const logs = await runLifecycle(baseUrl);
        assert.match(logs, /reporting 1 linked test\(s\) to run/);
        assert.equal(calls.filter((call) => call.url.endsWith("/close")).length, 1);
        if (outcome === "lost-ack") assert.equal(fixture.closureApplied, true, "lost acknowledgement is not proof that the server stayed open");
        assert.match(logs, /closure unconfirmed/);
        assert.doesNotMatch(logs, /\[tesbo\] run .* (?:already )?closed \(/);
        assert.doesNotMatch(logs, /run .* (?:is|remains|stayed|still) open|run .* not closed/);
        assert.match(logs, /1 passed, 0 failed, 0 skipped/);
        assert.match(logs, /1 request\(s\) to Tesbo failed/);
        assert.equal(process.exitCode, exitCode);
        assert.equal(logs.includes(TOKEN), false, "credentials must not be printed");
      });
    });
  });
}

for (const endBeforeReady of [false, true]) {
  test(`results delivered during asynchronous startup are retained before closure (earlyEnd=${endBeforeReady})`, async () => {
    await withIngest("accepted", async (baseUrl, calls) => {
      const reporter = new TesboReporter({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 0, timeoutMs: 1_000, attachEvidence: "never" });
      const tagged = linkedTest(), suite = { allTests: () => [tagged] } as unknown as Suite;
      const logs = await captureLogs(async () => {
        // Playwright does not await onBegin. A fast test can finish while resolve/create is pending.
        const beginning = reporter.onBegin(fakeConfig, suite);
        reporter.onTestEnd(tagged, { status: "passed", duration: 1, retry: 0, attachments: [] } as unknown as TestResult);
        if (endBeforeReady) await Promise.all([beginning, reporter.onEnd({ status: "passed" } as FullResult)]);
        else { await beginning; await reporter.onEnd({ status: "passed" } as FullResult); }
      });
      assert.deepEqual(calls.map((call) => `${call.method} ${call.url.split("/automation")[1]}`), [
        "POST /cases/resolve", "POST /runs", `POST /runs/${RUN}/results`, `PATCH /runs/${RUN}/close`
      ]);
      assert.deepEqual(calls[calls.length - 1].body, { status: "completed", summary: { total: 1, passed: 1, failed: 0, skipped: 0 } });
      assert.match(logs, /run .* closed \(completed\): 1 passed, 0 failed, 0 skipped/);
      assert.doesNotMatch(logs, /closure unconfirmed|request\(s\) to Tesbo failed/);
      assert.equal(logs.includes(TOKEN), false);
    });
  });
}

test("confirmed close retains success logging and drains results before sending the summary", async () => {
  await withIngest("accepted", async (baseUrl, calls) => {
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /run .* closed \(completed\): 1 passed, 0 failed, 0 skipped/);
    assert.doesNotMatch(logs, /closure unconfirmed/);
    assert.deepEqual(calls.map((call) => `${call.method} ${call.url.split("/automation")[1]}`), [
      "POST /cases/resolve", "POST /runs", `POST /runs/${RUN}/results`, `PATCH /runs/${RUN}/close`
    ]);
    assert.deepEqual(calls[calls.length - 1].body, { status: "completed", summary: { total: 1, passed: 1, failed: 0, skipped: 0 } });
  });
});

test("a retried test contributes one final result to the close summary, not one per attempt", async () => {
  await withIngest("accepted", async (baseUrl, calls) => {
    const reporter = new TesboReporter({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 1, timeoutMs: 1_000, attachEvidence: "never" });
    const tagged = linkedTest();
    const suite = { allTests: () => [tagged] } as unknown as Suite;
    const logs = await captureLogs(async () => {
      await reporter.onBegin(fakeConfig, suite);
      // Playwright reports each attempt; the ingest upserts on (run, case), so only the last stands.
      reporter.onTestEnd(tagged, { status: "failed", duration: 1, retry: 0, attachments: [] } as unknown as TestResult);
      reporter.onTestEnd(tagged, { status: "passed", duration: 1, retry: 1, attachments: [] } as unknown as TestResult);
      await reporter.onEnd({ status: "passed" } as FullResult);
    });
    const results = calls.filter((call) => call.url.endsWith("/results"));
    assert.equal(results.length, 2, "both attempts are still submitted, so the last upserts over the first");
    assert.deepEqual(results.map((call) => (call.body as { retryCount: number }).retryCount), [0, 1]);
    assert.deepEqual(calls[calls.length - 1].body, { status: "completed", summary: { total: 1, passed: 1, failed: 0, skipped: 0 } });
    assert.match(logs, /run .* closed \(completed\): 1 passed, 0 failed, 0 skipped/);
  });
});

for (const status of ["interrupted", "timedout"] as const) {
  test(`${status} confirms incomplete closure when acknowledged`, async () => {
    await withIngest("accepted", async (baseUrl, calls) => {
      const logs = await runLifecycle(baseUrl, status);
      assert.equal(calls[calls.length - 1].body.status, "incomplete");
      assert.match(logs, /closed \(incomplete\)/);
      assert.doesNotMatch(logs, /closure unconfirmed/);
    });
  });

  test(`${status} still requests an incomplete close without changing suite status`, async () => {
    await withIngest("denied", async (baseUrl, calls) => {
      const logs = await runLifecycle(baseUrl, status);
      assert.equal(calls[calls.length - 1].body.status, "incomplete");
      assert.match(logs, /closure unconfirmed.*incomplete/);
    });
  });
}

test("an already-closed response reports the server's actual incomplete status, not the requested completed status", async () => {
  await withIngest("already-incomplete", async (baseUrl) => {
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /already closed \(incomplete\)/);
    assert.doesNotMatch(logs, /closed \(completed\)/);
  });
});

test("a legacy minimal valid close acknowledgement remains accepted", async () => {
  await withIngest("minimal", async (baseUrl) => {
    assert.match(await runLifecycle(baseUrl), /run .* closed \(completed\)/);
  });
});

test("an already-closed response without a status does not invent the requested status", async () => {
  await withIngest("already-unknown", async (baseUrl) => {
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /already closed \(status not reported\)/);
    assert.doesNotMatch(logs, /closed \(completed\)/);
  });
});

for (const outcome of ["null-status", "already-null-status"] as const) {
  test(`${outcome} accepts a historical nullable status without inventing completed`, async () => {
    await withIngest(outcome, async (baseUrl) => {
      const logs = await runLifecycle(baseUrl);
      assert.match(logs, /closed \(status not reported\)/);
      assert.equal(logs.includes("already closed"), outcome === "already-null-status");
      assert.doesNotMatch(logs, /closed \(completed\)|closure unconfirmed|request\(s\) to Tesbo failed/);
    });
  });
}

test("a supplied server status is used even without the already-closed flag", async () => {
  await withIngest("reported-incomplete", async (baseUrl) => {
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /closed \(incomplete\)/);
    assert.doesNotMatch(logs, /closed \(completed\)/);
  });
});

test("transient retry followed by an acknowledgement still reports confirmed success", async () => {
  await withIngest("retry-then-accepted", async (baseUrl, calls) => {
    const logs = await runLifecycle(baseUrl, "passed", { retries: 2 });
    assert.equal(calls.filter((call) => call.url.endsWith("/close")).length, 2);
    assert.match(logs, /run .* closed \(completed\)/);
    assert.doesNotMatch(logs, /closure unconfirmed|request\(s\) to Tesbo failed/);
  });
});

test("stored-count mismatch diagnostics remain visible after a confirmed close", async () => {
  await withIngest("mismatch", async (baseUrl) => {
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /stored counts differ/);
    assert.match(logs, /"reported":1,"stored":0/);
  });
});

test("closure failure does not suppress unlinked, unknown-case or request-failure diagnostics", async () => {
  await withIngest("unknown-result", async (baseUrl) => {
    const logs = await runLifecycle(baseUrl, "passed", { unlinked: true });
    assert.match(logs, /closure unconfirmed/);
    assert.match(logs, /1 test\(s\) not linked/);
    assert.match(logs, /1 result\(s\) had no matching test case/);
    assert.match(logs, /2 request\(s\) to Tesbo failed/);
  });
});

test("an unusable successful close acknowledgement is counted once without replay or response-body logging", async () => {
  await withIngest("invalid-pair", async (baseUrl, calls) => {
    const logs: string[] = [];
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, timeoutMs: 1_000, log: (line) => logs.push(line) });
    const closed = await client.closeRun(RUN, "completed", { total: 1 });
    assert.equal(closed.ok, false);
    assert.equal(client.failures, 1);
    assert.equal(calls.filter((call) => call.url.endsWith("/close")).length, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /invalid close acknowledgement/);
    assert.doesNotMatch(logs[0], /reported|stored/);
    assert.equal(logs[0].includes(TOKEN), false);
  });
});

test("case resolution accounts for the entire native partition, including case aliases and exact duplicates", async () => {
  await withIngest("accepted", async (baseUrl, calls) => {
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 1 });
    const alias = CASE.toLowerCase();
    const outcome = await client.resolveCases([CASE, alias, ` ${CASE} `, "MISSING", "missing", "MISSING", " "]);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) throw new Error("Expected complete correlated resolution");
    assert.equal(outcome.data.requested, 4);
    assert.deepEqual(outcome.data.known.map(row => row.caseId), [CASE, CASE]);
    assert.deepEqual(outcome.data.unknown, ["MISSING", "missing"]);
    assert.equal(client.failures, 0);
    assert.equal(calls.length, 1);
    assert.equal((await client.resolveCases([])).ok, true);
  });
});

for (const outcome of ["resolve-invalid-json", "resolve-null", "resolve-empty", "resolve-array",
  "resolve-missing-unknown", "resolve-string-unknown", "resolve-foreign", "resolve-count",
  "resolve-duplicate", "resolve-missing-case", "resolve-invalid-known", "resolve-conflict",
  "resolve-alias-identity", "resolve-alias-title", "resolve-alias-status", "resolve-duplicate-unknown",
  "resolve-foreign-known"] as const) {
  test(`unconfirmed case resolution ${outcome} cannot classify or open a run`, async () => {
    await withIngest(outcome, async (baseUrl, calls) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, log: line => logs.push(line) });
      const ids = outcome === "resolve-conflict" || outcome.startsWith("resolve-alias-") ? [CASE, CASE.toLowerCase()]
        : outcome === "resolve-duplicate-unknown" ? ["MISSING", "missing"] : [CASE];
      const result = await client.resolveCases(ids);
      assert.equal(result.ok, false);
      assert.equal(client.failures, 1);
      assert.equal(calls.length, 1);
      assert.match(logs.join("\n"), /invalid case resolution acknowledgement/);
      assert.doesNotMatch(logs.join("\n"), /FOREIGN|synthetic-untrusted-response/);
      const exitCode = process.exitCode;
      for (const strict of [false, true]) {
        const reporterLogs = await runLifecycle(baseUrl, "passed", { retries: 3, strict });
        assert.match(reporterLogs, /case resolution unconfirmed/);
        assert.doesNotMatch(reporterLogs, /not found in Tesbo|reporting 1 linked test/);
        assert.equal(process.exitCode, exitCode);
      }
      assert.equal(calls.length, 3);
      assert.ok(calls.every(call => call.url.endsWith("/cases/resolve")));
    });
  });
}

test("case resolution preserves actual unknown case handling and unavailable-lookup fallback", async () => {
  await withIngest("resolve-unknown", async (baseUrl, calls) => {
    const strict = new TesboReporter({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 1, strict: true });
    await assert.rejects(() => strict.onBegin(fakeConfig, { allTests: () => [linkedTest()] } as unknown as Suite), /case ids do not exist/);
    assert.equal(calls.length, 1);
    const logs = await runLifecycle(baseUrl);
    assert.match(logs, /1 tagged case id\(s\) not found in Tesbo/);
    assert.ok(calls.some(call => call.url.endsWith("/runs")));
  });
  await withIngest("resolve-unavailable", async (baseUrl, calls) => {
    const logs = await runLifecycle(baseUrl, "passed", { strict: true });
    assert.match(logs, /POST \/cases\/resolve failed/);
    assert.doesNotMatch(logs, /case resolution unconfirmed|not found in Tesbo/);
    assert.ok(calls.some(call => call.url.endsWith("/runs")));
    assert.ok(calls.some(call => call.url.endsWith("/close")));
  });
});

test("run acknowledgement matches the submitted external identity and preserves a legitimate reused run", async () => {
  for (const outcome of ["accepted", "run-reused"] as const) {
    await withIngest(outcome, async (baseUrl, calls) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, timeoutMs: 1_000, log: line => logs.push(line) });
      const result = await client.createRun({ name: "new label", externalId: "  synthetic-ci-attempt-2  ", caseIds: [CASE] });
      assert.equal(result.ok, true);
      if (!result.ok) throw new Error("Expected a correlated run acknowledgement");
      assert.equal(result.data.runId, RUN);
      assert.equal(result.data.reused, outcome === "run-reused");
      assert.equal(client.failures, 0);
      assert.deepEqual(logs, []);
      assert.equal(calls.filter(call => call.url.endsWith("/runs")).length, 1);
    });
  }
  await withIngest("run-local-legacy", async (baseUrl) => {
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 1, timeoutMs: 1_000 });
    assert.equal((await client.createRun({ name: "local invocation" })).ok, true);
  });
});

for (const outcome of ["run-invalid-json", "run-null", "run-empty", "run-array", "run-unsafe-id",
  "run-wrong-external", "run-missing-external", "run-invalid-reused"] as const) {
  test(`unconfirmed run ${outcome} is never replayed and cannot authorize dependent operations`, async () => {
    await withIngest(outcome, async (baseUrl, calls) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, timeoutMs: 1_000, log: line => logs.push(line) });
      const result = await client.createRun({ name: "synthetic", externalId: "synthetic-ci-attempt-2", caseIds: [CASE] });
      assert.equal(result.ok, false);
      assert.equal(client.failures, 1);
      assert.equal(calls.filter(call => call.url.endsWith("/runs")).length, 1);
      assert.match(logs.join("\n"), /invalid run acknowledgement/);
      assert.equal(logs.join("\n").includes(TOKEN), false);
      // A real reporter startup uses the same client; with the malformed
      // responses that do not depend on a CI environment, no write follows.
      if (["run-invalid-json", "run-null", "run-empty", "run-array", "run-unsafe-id", "run-invalid-reused"].includes(outcome)) {
        const exitCode = process.exitCode;
        const reporterLogs = await runLifecycle(baseUrl, "passed", { retries: 3 });
        assert.match(reporterLogs, /invalid run acknowledgement/);
        assert.doesNotMatch(reporterLogs, /reporting 1 linked test/);
        assert.equal(calls.filter(call => /\/(results|evidence|close)$/.test(call.url)).length, 0);
        assert.equal(calls.filter(call => call.url.endsWith("/runs")).length, 2);
        assert.equal(process.exitCode, exitCode);
      }
    });
  });
}

test("result acknowledgement matches the native run, canonical case, stored status and submitted retry", async () => {
  await withIngest("accepted", async (baseUrl, calls) => {
    const logs: string[] = [];
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 1, timeoutMs: 1_000, log: (line) => logs.push(line) });
    const pairs = [["pass", "Passed"], ["fail", "Failed"], ["skip", "Skipped"], ["blocked", "Blocked"], ["timedOut", "Failed"], ["interrupted", "Blocked"]] as const;
    for (const [status, stored] of pairs) {
      const result = await client.recordResult(RUN, { caseId: CASE.toLowerCase(), status, retryCount: 2 });
      assert.equal(result.ok, true);
      if (!result.ok) throw new Error("Expected correlated acknowledgement");
      assert.equal(result.data.status, stored);
      assert.equal(result.data.retryCount, 2);
    }
    const legacyRequest = await client.recordResult(RUN, { caseId: CASE, status: "pass" });
    assert.equal(legacyRequest.ok, true, "optional retry on the request remains supported");
    assert.equal(calls.filter((call) => call.url.endsWith("/results")).length, 7);
    assert.equal(client.failures, 0);
    assert.deepEqual(logs, []);
  });
});

for (const outcome of ["result-invalid-json", "result-empty", "result-null", "result-legacy", "result-wrong-run", "result-wrong-case", "result-wrong-status", "result-wrong-retry", "result-missing-execution", "result-closed", "result-negative-retry"] as const) {
  test(`unconfirmed result ${outcome} never triggers dependent evidence or an automatic replay`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesbo-reporter-result-ack-"));
    try {
      const evidence = path.join(dir, "fixture.png");
      await fs.writeFile(evidence, "synthetic result evidence");
      await withIngest(outcome, async (baseUrl, calls) => {
        const exitCode = process.exitCode;
        const logs = await runLifecycle(baseUrl, "passed", { evidence, retries: 3 });
        assert.equal(calls.filter((call) => call.url.endsWith("/results")).length, 1, "do not replay an unusable successful response");
        assert.equal(calls.filter((call) => call.url.endsWith("/evidence")).length, 0, "no dependent evidence on an uncorrelated result");
        assert.equal(calls.filter((call) => call.url.endsWith("/close")).length, 1, "the normal close still runs");
        assert.match(logs, /invalid result acknowledgement/);
        assert.match(logs, /1 request\(s\) to Tesbo failed/);
        assert.equal(logs.includes(TOKEN), false);
        assert.equal(process.exitCode, exitCode);
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}


test("evidence acknowledgement distinguishes complete admission from quota refusal", async () => {
  const files = ["a.txt", "b.txt"].map(name => ({ name, body: new Uint8Array([1, 2]), contentType: "text/plain" }));
  for (const outcome of ["evidence-stored-two", "accepted"] as const) {
    await withIngest(outcome, async (baseUrl, calls) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, log: line => logs.push(line) });
      const result = await client.uploadEvidence(RUN, CASE, "log", files);
      assert.equal(result.ok, true);
      if (!result.ok) throw new Error("Expected a valid evidence acknowledgement");
      assert.equal(result.data.total, outcome === "accepted" ? 0 : files.length);
      assert.equal(result.data.skipped, outcome === "accepted" ? "quota" : null);
      if (outcome === "evidence-stored-two") assert.equal((result.data as unknown as { marker: string }).marker, "metadata-preserved");
      assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 1);
      assert.equal(client.failures, 0);
      assert.deepEqual(logs, []);
    });
  }
});

for (const outcome of ["evidence-invalid-json", "evidence-null", "evidence-empty", "evidence-array",
  "evidence-short", "evidence-extra", "evidence-negative", "evidence-string", "evidence-quota-count",
  "evidence-unknown-skip", "evidence-missing-skip", "evidence-denied"] as const) {
  test(`unconfirmed evidence ${outcome} is counted without replay`, async () => {
    await withIngest(outcome, async (baseUrl, calls) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3, log: line => logs.push(line) });
      const files = ["a.txt", "b.txt"].map(name => ({ name, body: new Uint8Array([1, 2]), contentType: "text/plain" }));
      const result = await client.uploadEvidence(RUN, CASE, "log", files);
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("Unexpected evidence acknowledgement");
      assert.equal(result.status, outcome === "evidence-denied" ? 403 : null);
      assert.equal(client.failures, 1);
      assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 1);
      assert.equal(logs.length, 1);
      if (outcome !== "evidence-denied") assert.match(logs[0], /invalid evidence acknowledgement/);
      assert.equal(logs[0].includes(TOKEN), false);
      assert.doesNotMatch(logs[0], /synthetic-untrusted-response/);
    });
  });
}

for (const [outcome, status, admissions] of [
  ["evidence-lost-ack", null, 1],
  ["evidence-timeout-after-admission", null, 1],
  ["evidence-503-after-admission", 503, 1],
  ["evidence-500-after-admission", 500, 1],
  ["evidence-429-before-admission", 429, 0],
  ["evidence-redirect-307", 307, 1],
  ["evidence-redirect-308", 308, 1],
  ["evidence-redirect-303", 303, 1]
] as const) {
  test(`ambiguous evidence transport ${outcome} never replays a non-idempotent admission`, async () => {
    await withIngest(outcome, async (baseUrl, calls, fixture) => {
      const logs: string[] = [];
      const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3,
        timeoutMs: 1_000, log: line => logs.push(line) });
      const files = ["a.txt", "b.txt"].map(name => ({ name, body: new Uint8Array([1, 2]), contentType: "text/plain" }));
      const result = await client.uploadEvidence(RUN, CASE, "log", files);
      assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 1);
      assert.equal(fixture.evidenceAdmissions, admissions, "an unconfirmed response is not proof of rollback");
      assert.equal(calls.some(call => call.url.startsWith("/fixture-redirect/")), false);
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("Unexpected evidence acknowledgement");
      assert.equal(result.status, status);
      assert.match(result.error, /evidence upload outcome unconfirmed; not retried/);
      assert.equal(client.failures, 1);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /outcome unconfirmed; not retried/);
      assert.doesNotMatch(logs[0], /synthetic-untrusted-response|synthetic-untrusted-location/);
      assert.equal(logs[0].includes(TOKEN), false);
    });
  });
}

test("non-evidence case resolution retains existing same-origin redirect behavior", async () => {
  await withIngest("resolve-redirect", async (baseUrl, calls) => {
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3 });
    const result = await client.resolveCases([CASE]);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "/fixture-redirect/cases/resolve");
    assert.deepEqual(calls.map(call => call.method), ["POST", "POST"]);
    assert.deepEqual(calls[1].body, calls[0].body);
    assert.equal(client.failures, 0);
  });
});

test("separately requested evidence uploads with equal bytes remain distinct", async () => {
  await withIngest("evidence-stored-two", async (baseUrl, calls, fixture) => {
    const client = new TesboClient({ baseUrl, projectId: PROJECT, token: TOKEN, retries: 3 });
    const files = ["a.txt", "b.txt"].map(name => ({ name, body: new Uint8Array([1, 2]), contentType: "text/plain" }));
    for (let i = 0; i < 2; i++) assert.equal((await client.uploadEvidence(RUN, CASE, "log", files)).ok, true);
    assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 2);
    assert.equal(fixture.evidenceAdmissions, 2);
    assert.equal(client.failures, 0);
  });
});

test("reporter retains lost evidence acknowledgement and closes without replay", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesbo-reporter-evidence-lost-"));
  try {
    const evidence = path.join(dir, "fixture.png");
    await fs.writeFile(evidence, "synthetic evidence");
    await withIngest("evidence-lost-ack", async (baseUrl, calls, fixture) => {
      const exitCode = process.exitCode;
      const logs = await runLifecycle(baseUrl, "passed", { evidence, retries: 3 });
      assert.deepEqual(calls.slice(-2).map(call => call.url.split("/").pop()), ["evidence", "close"]);
      assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 1);
      assert.equal(fixture.evidenceAdmissions, 1);
      assert.equal(fixture.closureApplied, true);
      assert.match(logs, /evidence upload outcome unconfirmed; not retried/);
      assert.match(logs, /1 request\(s\) to Tesbo failed/);
      assert.doesNotMatch(logs, /workspace's storage quota is full/);
      assert.equal(process.exitCode, exitCode);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

for (const outcome of ["evidence-null", "evidence-quota-count"] as const) {
  test(`reporter retains unconfirmed evidence diagnostic and closes for ${outcome}`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesbo-reporter-evidence-ack-"));
    try {
      const evidence = path.join(dir, "fixture.png");
      await fs.writeFile(evidence, "synthetic evidence");
      await withIngest(outcome, async (baseUrl, calls) => {
        const exitCode = process.exitCode;
        const logs = await runLifecycle(baseUrl, "passed", { evidence, retries: 3 });
        assert.deepEqual(calls.slice(-2).map(call => call.url.split("/").pop()), ["evidence", "close"]);
        assert.equal(calls.filter(call => call.url.endsWith("/evidence")).length, 1);
        assert.match(logs, /invalid evidence acknowledgement/);
        assert.match(logs, /1 request\(s\) to Tesbo failed/);
        assert.doesNotMatch(logs, /workspace's storage quota is full/);
        assert.equal(process.exitCode, exitCode);
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

test("closure failure retains quota diagnostics and drains evidence before closing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesbo-reporter-evidence-"));
  try {
    const evidence = path.join(dir, "fixture.png");
    await fs.writeFile(evidence, "fixture upload bytes; no browser capture");
    await withIngest("denied", async (baseUrl, calls) => {
      const logs = await runLifecycle(baseUrl, "passed", { evidence });
      assert.deepEqual(calls.slice(-2).map((call) => call.url.split("/").pop()), ["evidence", "close"]);
      assert.match(logs, /closure unconfirmed/);
      assert.match(logs, /1 evidence file\(s\) were skipped: the workspace's storage quota is full/);
      assert.match(logs, /1 request\(s\) to Tesbo failed/);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }); // Only this test's newly-created directory.
  }
});

for (const outcome of ["denied", "null", "lost-ack"] as const) {
  for (const failingTest of [false, true]) {
    test(`a real Playwright ${failingTest ? "failing" : "passing"} suite keeps its own exit code for close ${outcome}`, async () => {
      await withIngest(outcome, async (baseUrl, calls) => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesbo-reporter-close-"));
        try {
          const result = await runPlaywrightFixture({
            dir, failingTest,
            reporter: path.resolve(__dirname, "../dist/index.js"),
            playwrightCli: require.resolve("@playwright/test/cli"),
            playwrightTest: require.resolve("@playwright/test"),
            reporterOptions: { baseUrl, projectId: PROJECT, token: TOKEN, retries: 1, timeoutMs: 1_000, attachEvidence: "never" }
          });
          assert.equal(result.code, failingTest ? 1 : 0, result.output);
          assert.equal(calls.filter((call) => call.url.endsWith("/close")).length, 1, result.output);
          assert.match(result.output, /reporting 1 linked test\(s\) to run/);
          assert.match(result.output, /closure unconfirmed/);
          assert.doesNotMatch(result.output, /\[tesbo\] run .* closed \(/);
          assert.equal(result.output.includes(TOKEN), false);
        } finally {
          await fs.rm(dir, { recursive: true, force: true }); // Only this test's newly-created directory.
        }
      });
    });
  }
}
