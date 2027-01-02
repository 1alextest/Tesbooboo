"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { admitE2eTargets, rejectApprovalKeysInTargetFile, admitCiPostgresFixture, admitCiPostgresDestination } = require("./target-admission.cjs");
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

const ciFixtureUrl = "postgresql://fixture:synthetic-marker@localhost:5432/tesbo_ci";
const ciFixtureCases = [
  ["plain CI target", ciFixtureUrl, true, true, true],
  ["IPv4 target", ciFixtureUrl.replace("localhost", "127.0.0.1"), true, true, true],
  ["postgres alias", ciFixtureUrl.replace("postgresql:", "postgres:"), true, true, true],
  ["encoded user and password", "postgresql://fixture%40x:p%3F%23@localhost:5432/tesbo_ci", true, true, true],
  ["host override", ciFixtureUrl + "?host=example.invalid", true, true, false],
  ["encoded host override", ciFixtureUrl + "?%68ost=example.invalid", true, true, false],
  ["port override", ciFixtureUrl + "?port=5442", true, true, false],
  ["wrong explicit port", ciFixtureUrl.replace(":5432", ":5442"), true, true, false],
  ["missing explicit port", ciFixtureUrl.replace(":5432", ""), true, true, false],
  ["socket scheme", ciFixtureUrl.replace("postgresql:", "socket:"), true, true, false],
  ["remote host", ciFixtureUrl.replace("localhost", "example.invalid"), true, true, false],
  ["wrong database", ciFixtureUrl.replace("/tesbo_ci", "/other"), true, true, false],
  ["fragment", ciFixtureUrl + "#other", true, true, false],
  ["empty query", ciFixtureUrl + "?", true, true, false],
  ["empty fragment", ciFixtureUrl + "#", true, true, false],
  ["missing credentials", ciFixtureUrl.replace("fixture:synthetic-marker@", ""), true, true, false],
  ["malformed encoding", "postgresql://fixture:%FF@localhost:5432/tesbo_ci", true, true, false],
  ["noncanonical normalized path", ciFixtureUrl.replace("/tesbo_ci", "/other/../tesbo_ci"), true, true, false],
  ["remote API target", ciFixtureUrl, true, false, false],
  ["not CI", ciFixtureUrl, false, true, false],
  ["missing URL", undefined, true, true, false],
];
for (const [name, value, ci, local, expected] of ciFixtureCases) {
  test("native CI database: " + name, () => {
    // Native fixtures have no API transport. Only the E2E wrapper requires
    // the independently admitted local API/web origin pair.
    if (expected || (ci === true && local === false)) {
      const parsed = new URL(value);
      assert.deepEqual(admitCiPostgresDestination(value, ci), {
        host: parsed.hostname, port: 5432, database: "tesbo_ci",
        user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
      });
    } else {
      assert.throws(() => admitCiPostgresDestination(value, ci), error =>
        error.message.includes("disposable CI PostgreSQL") && !error.message.includes("synthetic-marker"));
    }
  });
  test("held-transaction CI database: " + name, () => {
    if (expected) {
      const parsed = new URL(value);
      assert.deepEqual(admitCiPostgresFixture(value, ci, local), {
        host: parsed.hostname, port: 5432, database: "tesbo_ci",
        user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
      });
    } else {
      assert.throws(() => admitCiPostgresFixture(value, ci, local), error =>
        error.message.includes("disposable CI PostgreSQL") && !error.message.includes("synthetic-marker"));
    }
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

test("CI launcher refuses failed selection even with a positive partial count", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const root = path.join(__dirname, "../..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-collection-status-"));
  try {
    const mkdir = rel => fs.mkdirSync(path.join(dir, rel), { recursive: true });
    const write = (rel, content) => fs.writeFileSync(path.join(dir, rel), content, { mode: 0o700 });
    for (const folder of ["scripts", "e2e/utils", "e2e/.auth", "bin"]) mkdir(folder);
    fs.copyFileSync(path.join(root, "scripts/e2e-ci.sh"), path.join(dir, "scripts/e2e-ci.sh"));
    fs.copyFileSync(path.join(__dirname, "target-admission.cjs"), path.join(dir, "e2e/utils/target-admission.cjs"));
    write("bin/npm", "#!/bin/sh\nexit 0\n");
    write("bin/npx", [
      "#!/bin/sh",
      'if [ "$#" -eq 4 ] && [ "$4" = "--list" ]; then',
      '  printf "%s\\n" "$FIXTURE_COUNT"',
      '  [ "$FIXTURE_EXIT" -eq 0 ] || echo "synthetic collection error" >&2',
      '  exit "$FIXTURE_EXIT"',
      'fi',
      'if [ "$#" -eq 3 ] && [ "$3" = "--list" ]; then',
      '  echo "Total: 100 tests in 20 files"',
      '  exit "$FULL_EXIT"',
      'fi',
      'echo DISPATCHED_SYNTHETIC_TEST',
      'exit 0',
      ""
    ].join("\n"));
    const scenarios = [
      ["normal selection", true, 0, "Total: 2 tests in 1 file", 0, true, false],
      ["partial count with error", true, 1, "Total: 2 tests in 1 file", 0, false, false],
      ["interrupted count", true, 130, "Total: 2 tests in 1 file", 0, false, false],
      ["zero selection", true, 0, "Total: 0 tests in 0 files", 0, false, false],
      ["no count", true, 1, "banner", 0, false, false],
      ["first-run setup exception", false, 1, "Total: 0 tests in 0 files", 1, true, false],
      ["first-run successful count", false, 0, "Total: 2 tests in 1 file", 0, true, false],
      ["first-run interrupted collection", false, 130, "Total: 2 tests in 1 file", 0, false, false],
      ["first-run terminated collection", false, 143, "", 0, false, false],
      ["first-run unexpected exit", false, 2, "", 0, false, false],
      ["first-run malformed successful count", false, 0, "Total: unavailable", 0, false, false],
      ["malformed successful count", true, 0, "Total: unavailable", 0, false, false],
      ["positive test count with zero files", true, 0, "Total: 2 tests in 0 files", 0, false, false],
      ["full-suite count unavailable", true, 0, "Total: 2 tests in 1 file", 1, true, true],
      ["single test", true, 0, "Total: 1 test in 1 file", 0, true, false]
    ];
    for (const [name, boot, status, count, full, dispatch, unavailable] of scenarios) {
      const context = path.join(dir, "e2e/.auth/context.json");
      fs.rmSync(context, { force: true });
      if (boot) fs.writeFileSync(context, "{}");
      const run = spawnSync("bash", [path.join(dir, "scripts/e2e-ci.sh"), "selected.spec.ts"], {
        cwd: dir, encoding: "utf8", timeout: 15000,
        env: {
          PATH: [path.join(dir, "bin"), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
          HOME: dir, API_BASE_URL: localApi, WEB_BASE_URL: localWeb,
          E2E_TEST_EMAIL: "synthetic@example.invalid", E2E_TEST_PASSWORD: "synthetic",
          E2E_SKIP_BROWSER_INSTALL: "yes", FIXTURE_COUNT: count,
          FIXTURE_EXIT: String(status), FULL_EXIT: String(full)
        }
      });
      assert.ifError(run.error);
      assert.equal(run.status === 0, dispatch, name + ": " + run.stderr);
      assert.equal(run.stdout.includes("DISPATCHED_SYNTHETIC_TEST"), dispatch, name);
      if (!dispatch && status !== 0) assert.match(run.stderr, /synthetic collection error/, name);
      if (unavailable) assert.match(run.stdout, /Suite:\s+unavailable \(full-suite collection failed\)/, name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("behavioral database qualification admits the CI destination before setup or migrations", () => {
  const fs = require("node:fs");
  const root = path.join(__dirname, "../..");
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/behavioral-quality.yml"), "utf8");
  const job = workflow.split("\n  database-integrity:\n")[1]?.split("\n  api-mcp-contracts:")[0];
  assert.ok(job, "database-integrity job must be present");
  const gate = /^      - name: Admit disposable CI PostgreSQL destination\n        working-directory: \.\n        run: (.+)$/m.exec(job);
  assert.ok(gate, "unconditional destination admission must precede fixture effects");
  assert.equal(gate[1], `node -e 'require("./e2e/utils/target-admission.cjs").admitCiPostgresDestination(process.env.DATABASE_URL, process.env.GITHUB_ACTIONS === "true")'`);
  const setup = job.indexOf("      - uses: actions/setup-node@");
  const install = job.indexOf("      - run: npm ci --ignore-scripts");
  const migrations = [...job.matchAll(/^        run: npm run migrate$/gm)];
  assert.ok(setup >= 0 && setup < gate.index && gate.index < install);
  assert.equal(gate.index + gate[0].length + 1, install, "admission must not have conditional or tolerated-failure overrides");
  assert.equal(migrations.length, 2);
  assert.ok(migrations.every(m => m.index > gate.index));
  // Exercise the actual checked-in step command, replacing migration with a
  // harmless marker. Native admission does not require a local E2E API target.
  for (const [name, value, ci, local, expected] of ciFixtureCases) {
    const admitted = expected || (ci === true && local === false);
    const env = { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      GITHUB_ACTIONS: String(ci), ...(value === undefined ? {} : { DATABASE_URL: value }) };
    const run = spawnSync("sh", ["-eu", "-c", gate[1] + "\nprintf 'SYNTHETIC_MIGRATION_MARKER\\n'"],
      { cwd: root, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(run.error);
    assert.equal(run.status === 0, admitted, name);
    assert.equal(run.stdout.includes("SYNTHETIC_MIGRATION_MARKER"), admitted, name);
    assert.doesNotMatch(run.stdout + run.stderr, /synthetic-marker/, name);
  }
});
