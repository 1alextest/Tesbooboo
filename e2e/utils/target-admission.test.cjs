"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { admitE2eTargets, rejectApprovalKeysInTargetFile } = require("./target-admission.cjs");
const api = "https://api.qa.invalid", web = "https://web.qa.invalid";
const approved = { E2E_APPROVED_API_ORIGIN: api, E2E_APPROVED_WEB_ORIGIN: web };
const localApi = "http://127.0.0.1:7000", localWeb = "http://localhost:3000";
const cases = [
  ["exact approved remote pair", api, web, approved, "any", false],
  ["same approved origin", api, api, { ...approved, E2E_APPROVED_WEB_ORIGIN: api }, "remote", false],
  ["exact loopback pair", localApi, localWeb, {}, "any", true],
  ["local launcher", localApi, localWeb, {}, "local", true],
  ["remote launcher", api, web, approved, "remote", false],
  ["unconfigured remote", api, web, {}, "any"],
  ["missing second approval", api, web, { E2E_APPROVED_API_ORIGIN: api }, "any"],
  ["wrong API", "https://api.prod.invalid", web, approved, "any"],
  ["wrong web", api, "https://web.prod.invalid", approved, "any"],
  ["misleading stage substring", "https://production-stage.invalid", web, approved, "any"],
  ["misleading dev substring", "https://device.invalid", web, approved, "any"],
  ["misleading test substring", api, "https://contest.invalid", approved, "any"],
  ["fake localhost", "http://localhost.example.invalid", localWeb, {}, "any"],
  ["fake loopback prefix", "http://127.0.0.1.example.invalid", localWeb, {}, "any"],
  ["unsupported scheme", "ftp://api.qa.invalid", web, approved, "any"],
  ["insecure remote HTTP", "http://api.qa.invalid", web, { ...approved, E2E_APPROVED_API_ORIGIN: "http://api.qa.invalid" }, "any"],
  ["embedded userinfo", "https://user:synthetic@api.qa.invalid", web, approved, "any"],
  ["query", api + "?x=y", web, approved, "any"],
  ["fragment", api + "#x", web, approved, "any"],
  ["path", api + "/api", web, approved, "any"],
  ["trailing slash", api + "/", web, approved, "any"],
  ["normalized IPv4", "http://127.1:7000", localWeb, {}, "any"],
  ["whitespace", " " + api, web, approved, "any"],
  ["mixed remote and local", api, localWeb, approved, "any"],
  ["wrong remote mode", localApi, localWeb, {}, "remote"],
  ["wrong local mode", api, web, approved, "local"],
  ["retired override", api, web, { ...approved, E2E_ALLOW_PROD: "yes" }, "any"],
  ["legacy explicit no", api, web, { ...approved, E2E_ALLOW_PROD: "no" }, "any", false],
  ["swapped approval pair", web, api, approved, "any"],
  ["approval includes path", api, web, { ...approved, E2E_APPROVED_API_ORIGIN: api + "/x" }, "any"],
];
for (const [name, a, w, env, mode, expected] of cases) {
  test(name, () => {
    if (expected === undefined) assert.throws(() => admitE2eTargets(a, w, env, mode));
    else assert.deepEqual(admitE2eTargets(a, w, env, mode), { local: expected });
  });
}
test("target file cannot self-approve either origin, including blank values", () => {
  for (const key of Object.keys(approved)) {
    assert.throws(() => rejectApprovalKeysInTargetFile({ [key]: approved[key] }));
    assert.throws(() => rejectApprovalKeysInTargetFile({ [key]: "" }));
  }
  assert.doesNotThrow(() => rejectApprovalKeysInTargetFile({ API_BASE_URL: api, WEB_BASE_URL: web }));
});
test("CLI admits approved targets and refuses invalid targets without logging supplied credentials", () => {
  const script = path.join(__dirname, "target-admission.cjs");
  const valid = spawnSync(process.execPath, [script, "any"], { env: { ...approved, API_BASE_URL: api, WEB_BASE_URL: web }, encoding: "utf8" });
  assert.equal(valid.status, 0);
  const denied = spawnSync(process.execPath, [script, "any"], { env: { ...approved, API_BASE_URL: "https://user:synthetic-marker@api.qa.invalid", WEB_BASE_URL: web }, encoding: "utf8" });
  assert.equal(denied.status, 1);
  assert.doesNotMatch(denied.stdout + denied.stderr, /synthetic-marker/);
});

test("Jenkins publishes only current-build report outputs and preserves other workspace state", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const pipeline = fs.readFileSync(path.join(__dirname, "../../Jenkinsfile.e2e"), "utf8");
  assert.match(pipeline, /def reportOutputsReady = false\s+pipeline \{/);
  const checkout = pipeline.split("stage('Checkout')")[1].split("stage('Preflight')")[0];
  const cleanup = checkout.match(/sh '(rm -f -- [^'\n]+)'\s+reportOutputsReady = true/);
  assert.ok(cleanup, "cleanup must succeed before report custody is established");
  assert.ok(checkout.indexOf("checkout scm") < checkout.indexOf(cleanup[0]));
  const post = pipeline.split("  post {")[1].split("    unstable {")[0];
  assert.match(post, /if \(reportOutputsReady\) \{[\s\S]*junit allowEmptyResults:[\s\S]*publishHTML\([\s\S]*archiveArtifacts[\s\S]*\} else \{/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-report-custody-"));
  const stale = ["e2e/.run-logs/junit.xml", "e2e/.run-logs/previous.log",
    "e2e/playwright-report/index.html", "e2e/test-results/example/trace.zip",
    "e2e/test-results/example/failure.png"];
  const keep = ["e2e/.run-logs/historical.command", "e2e/.auth/context.json",
    "e2e/environments/stage.env"];
  try {
    for (const file of [...stale, ...keep]) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "synthetic fixture");
    }
    const run = spawnSync("sh", ["-eu", "-c", cleanup[1]], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    for (const file of stale) assert.equal(fs.existsSync(path.join(dir, file)), false, file);
    for (const file of keep) assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "synthetic fixture", file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
