// Shared by the checkout lifecycle tests and the installed-package consumer smoke.
// Keep this outside src/dist: it is test infrastructure, not part of the published SDK.
const { createServer } = require("node:http");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");

const PROJECT = "41dba2a2-a60b-4917-8d63-9f8a86986703";
const TOKEN = "tsbo_f89c09aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUN = "55555555-5555-4555-8555-555555555555";
const CASE = "CLOSE-TC-1";

/** Actual loopback HTTP, not mocked fetch or a real Tesbo/PostgreSQL installation. */
async function withIngest(outcome, body) {
  const calls = [];
  const fixture = { closureApplied: false, evidenceAdmissions: 0 };
  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = chunks.length && req.headers["content-type"]?.includes("application/json")
      ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    calls.push({ method: req.method ?? "", url: req.url ?? "", body: parsed });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { json(res, 403, { error: "Fixture token required" }); return; }
    if (req.url?.endsWith("/cases/resolve")) {
      if (outcome === "resolve-redirect" && !req.url.startsWith("/fixture-redirect/")) {
        res.writeHead(307, { location: "/fixture-redirect/cases/resolve" }); res.end(); return;
      }
      if (outcome === "resolve-unavailable") { json(res, 503, { error: "Fixture resolution unavailable" }); return; }
      if (outcome === "resolve-invalid-json") { res.writeHead(200, { "content-type": "application/json" }); res.end("synthetic-untrusted-response"); return; }
      const requested = [...new Set(parsed.caseIds.map(id => String(id ?? "").trim()).filter(Boolean))];
      const row = { caseId: CASE, title: "Synthetic case", status: "Approved" };
      const normal = { requested: requested.length,
        known: requested.filter(id => id.toLowerCase() === CASE.toLowerCase()).map(() => row),
        unknown: requested.filter(id => id.toLowerCase() !== CASE.toLowerCase()) };
      const variants = {
        "resolve-null": null, "resolve-empty": {}, "resolve-array": [],
        "resolve-missing-unknown": { ...normal, unknown: undefined },
        "resolve-string-unknown": { ...normal, unknown: "FOREIGN" },
        "resolve-foreign": { ...normal, known: [], unknown: ["FOREIGN"] },
        "resolve-count": { ...normal, requested: normal.requested + 1 },
        "resolve-duplicate": { ...normal, known: [row, row] },
        "resolve-missing-case": { ...normal, known: [], unknown: [] },
        "resolve-invalid-known": { ...normal, known: [{ caseId: CASE, title: "Synthetic case" }] },
        "resolve-conflict": { ...normal, known: [row], unknown: [CASE.toLowerCase()] },
        "resolve-alias-identity": { ...normal, known: [row, { ...row, caseId: CASE.toLowerCase() }], unknown: [] },
        "resolve-alias-title": { ...normal, known: [row, { ...row, title: "Different synthetic case" }], unknown: [] },
        "resolve-alias-status": { ...normal, known: [row, { ...row, status: "Draft" }], unknown: [] },
        "resolve-duplicate-unknown": { ...normal, known: [], unknown: ["MISSING", "MISSING"] },
        "resolve-foreign-known": { ...normal, known: [{ ...row, caseId: "FOREIGN" }], unknown: [] },
        "resolve-unknown": { ...normal, known: [], unknown: requested }
      };
      json(res, 200, Object.hasOwn(variants, outcome) ? variants[outcome] : normal); return;
    }
    if (req.url?.endsWith("/runs")) {
      if (outcome === "run-invalid-json") { res.writeHead(200, { "content-type": "application/json" }); res.end("synthetic-untrusted-response"); return; }
      if (outcome === "run-local-legacy") { json(res, 201, { runId: RUN, reused: false }); return; }
      const normal = { runId: RUN, reused: outcome === "run-reused", name: "original label", externalId: parsed.externalId?.trim() || null, unknownCaseIds: [] };
      const variants = {
        "run-null": null, "run-empty": {}, "run-array": [],
        "run-unsafe-id": { ...normal, runId: "../another/run" },
        "run-wrong-external": { ...normal, externalId: "synthetic-ci-attempt-1" },
        "run-missing-external": { ...normal, externalId: undefined },
        "run-invalid-reused": { ...normal, reused: "false" }
      };
      json(res, 201, Object.hasOwn(variants, outcome) ? variants[outcome] : normal); return;
    }
    if (req.url?.endsWith("/evidence")) {
      const redirectStatus = { "evidence-redirect-307": 307, "evidence-redirect-308": 308, "evidence-redirect-303": 303 }[outcome];
      if (redirectStatus) {
        if (req.method === "POST") fixture.evidenceAdmissions += 1;
        if (!req.url.startsWith("/fixture-redirect/")) {
          res.writeHead(redirectStatus, { location: "/fixture-redirect/synthetic-untrusted-location/evidence" });
          res.end("synthetic-untrusted-response"); return;
        }
        json(res, 200, { total: 2, skipped: null }); return;
      }
      // Model distinct native admissions independently of their HTTP acknowledgements.
      // A replay after the first ambiguous response would admit another batch.
      const uncertain = ["evidence-lost-ack", "evidence-timeout-after-admission",
        "evidence-503-after-admission", "evidence-500-after-admission", "evidence-429-before-admission"];
      if (uncertain.includes(outcome)) {
        const first = calls.filter(call => call.url.endsWith("/evidence")).length === 1;
        if (first && outcome === "evidence-429-before-admission") {
          json(res, 429, { error: "Fixture rate limit before admission" }); return;
        }
        fixture.evidenceAdmissions += 1;
        if (first && outcome === "evidence-lost-ack") { req.socket.destroy(); return; }
        if (first && outcome === "evidence-timeout-after-admission") return;
        if (first) { json(res, outcome === "evidence-500-after-admission" ? 500 : 503,
          { error: "synthetic-untrusted-response" }); return; }
        json(res, 200, { total: 2, skipped: null }); return;
      }
      if (outcome === "evidence-stored-two") fixture.evidenceAdmissions += 1;
      if (outcome === "evidence-invalid-json") { res.writeHead(200, { "content-type": "application/json" }); res.end("synthetic-untrusted-response"); return; }
      if (outcome === "evidence-denied") { json(res, 403, { error: "Fixture evidence denied" }); return; }
      const variants = {
        "evidence-stored-two": { total: 2, skipped: null, marker: "metadata-preserved" },
        "evidence-null": null,
        "evidence-empty": {},
        "evidence-array": [],
        "evidence-short": { total: 1, skipped: null },
        "evidence-extra": { total: 3, skipped: null },
        "evidence-negative": { total: -1, skipped: null },
        "evidence-string": { total: "2", skipped: null },
        "evidence-quota-count": { total: 2, skipped: "quota" },
        "evidence-unknown-skip": { total: 0, skipped: "unknown" },
        "evidence-missing-skip": { total: 2 }
      };
      json(res, 200, Object.hasOwn(variants, outcome) ? variants[outcome] : { total: 0, skipped: "quota" });
      return;
    }
    if (req.url?.endsWith("/results")) {
      if (outcome === "unknown-result") { json(res, 404, { error: "Fixture case disappeared" }); return; }
      // Match the actual recordResult response, including the requested status and retry.
      const status = { pass: "Passed", fail: "Failed", skip: "Skipped", blocked: "Blocked", timedOut: "Failed", interrupted: "Blocked" }[parsed.status];
      const ack = { runId: RUN, caseId: CASE, executionId: "66666666-6666-4666-8666-666666666666",
        status, retryCount: parsed.retryCount ?? 0, runClosed: false };
      if (outcome === "result-invalid-json") { res.writeHead(200, { "content-type": "application/json" }); res.end("not-json"); return; }
      if (outcome === "result-empty" || outcome === "result-null") { json(res, 200, outcome === "result-empty" ? {} : null); return; }
      if (outcome === "result-legacy") { json(res, 200, { executionId: ack.executionId, status, retryCount: ack.retryCount }); return; }
      json(res, 200, {
        ...ack,
        ...(outcome === "result-wrong-run" ? { runId: PROJECT } : {}),
        ...(outcome === "result-wrong-case" ? { caseId: "OTHER-TC-1" } : {}),
        ...(outcome === "result-wrong-status" ? { status: "Skipped" } : {}),
        ...(outcome === "result-wrong-retry" ? { retryCount: ack.retryCount + 1 } : {}),
        ...(outcome === "result-missing-execution" ? { executionId: undefined } : {}),
        ...(outcome === "result-closed" ? { runClosed: true } : {}),
        ...(outcome === "result-negative-retry" ? { retryCount: -1 } : {})
      }); return;
    }
    if (!req.url?.endsWith("/close")) { json(res, 404, { error: "Unexpected fixture route" }); return; }
    if (outcome === "denied" || outcome === "unavailable" || outcome === "unknown-result" ||
        outcome === "retry-then-accepted" && calls.filter((call) => call.url.endsWith("/close")).length === 1) {
      json(res, outcome === "denied" ? 403 : 503, { error: "Fixture closure unavailable" }); return;
    }
    if (outcome === "disconnect") { req.socket.destroy(); return; }
    if (outcome === "lost-ack") { fixture.closureApplied = true; req.socket.destroy(); return; }
    if (outcome === "timeout") return; // Real AbortController deadline; cleanup closes the socket.
    if (outcome === "invalid-json") { res.writeHead(200, { "content-type": "application/json" }); res.end("not-json"); return; }
    if (outcome === "empty" || outcome === "null") { json(res, 200, outcome === "empty" ? {} : null); return; }
    if (outcome === "array") { json(res, 200, []); return; }
    if (outcome === "missing-mismatch") { json(res, 200, { runId: RUN }); return; }
    if (outcome === "minimal" || outcome === "already-unknown") {
      json(res, 200, { runId: RUN, mismatch: null, ...(outcome === "already-unknown" ? { alreadyClosed: true } : {}) }); return;
    }
    fixture.closureApplied = true;
    json(res, 200, {
      runId: outcome === "wrong-run" ? PROJECT : RUN,
      mismatch: outcome === "invalid-mismatch" ? "not-a-summary" : outcome === "invalid-pair" ? { total: { reported: "1", stored: 0 } } : outcome === "mismatch" ? { total: { reported: 1, stored: 0 } } : null,
      alreadyClosed: outcome === "invalid-already" ? "yes" : outcome === "already-incomplete" || outcome === "already-null-status",
      closeStatus: outcome === "invalid-status" ? "not-a-close-status" : outcome === "already-incomplete" || outcome === "reported-incomplete" ? "incomplete" : outcome === "null-status" || outcome === "already-null-status" ? null : parsed.status
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    await body(`http://127.0.0.1:${server.address().port}`, calls, fixture);
  } finally {
    const stopped = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await stopped;
  }
}

/** Never invoke a shell: Node, npm's JS entrypoint and Playwright all accept argument arrays. */
function runNode(args, { cwd, env = process.env, timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd, env, encoding: "utf8", timeout, shell: false, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") { reject(error); return; }
      resolve({ code: error?.code ?? 0, output: `${stdout}\n${stderr}` });
    });
  });
}

/** One browser-free test; callers choose checkout paths or installed package names explicitly. */
async function runPlaywrightFixture({ dir, reporter, playwrightCli, playwrightTest, reporterOptions, failingTest = false, env }) {
  const config = path.join(dir, "playwright.config.cjs");
  await fs.writeFile(config, `module.exports = { workers: 1, retries: 0, reporter: [["list"], [${JSON.stringify(reporter)}, ${JSON.stringify(reporterOptions)}]] };`);
  await fs.writeFile(path.join(dir, "close.spec.cjs"), `const { test } = require(${JSON.stringify(playwrightTest)}); test("close fixture", { tag: '@tesbo.testId("${CASE}")' }, () => { ${failingTest ? 'throw new Error("Expected fixture failure");' : ""} });`);
  return runNode([playwrightCli, "test", "-c", config], { cwd: dir, env });
}

module.exports = { PROJECT, TOKEN, RUN, CASE, withIngest, runNode, runPlaywrightFixture };
