import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = path.resolve(existsSync("scripts/push-to-tesbo.ts") ? "scripts/push-to-tesbo.ts" : "e2e/scripts/push-to-tesbo.ts");
const prefix = "/api/projects/synthetic-project";
const existing = { id: "existing", title: "Verify that existing case [QA-01]" };

// Exercise the real sync CLI and HTTP guard. Only the Playwright --list output and
// the Tesbo HTTP server are synthetic; the CLI is in write mode and all its
// intended effects can be independently observed at the disposable loopback server.
async function fixture(status: number, total: string | undefined, indexed: unknown) {
  const root = await mkdtemp(path.join(tmpdir(), "tesbo-push-guard-"));
  const bin = path.join(root, "bin");
  const scripts = path.join(root, "e2e", "scripts");
  const mutations: string[] = [];
  const createdTitles: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const respond = (code: number, data: unknown) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.pathname === prefix + "/suites") {
      respond(200, []);
    } else if (req.method === "GET" && url.pathname === prefix + "/testcases" && url.searchParams.get("suiteId") === "none") {
      respond(200, indexed);
    } else if (req.method === "GET" && url.pathname === prefix + "/testcases" && url.searchParams.get("limit") === "1") {
      if (total !== undefined) res.setHeader("x-total-count", total);
      respond(status, []);
    } else if (req.method === "POST" && url.pathname.startsWith(prefix + "/")) {
      mutations.push(url.pathname);
      let payload = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { payload += chunk; });
      req.on("end", () => {
        if (url.pathname === prefix + "/testcases") createdTitles.push(JSON.parse(payload).title);
        respond(201, { id: "synthetic-" + mutations.length });
      });
    } else {
      respond(500, { error: "unexpected fixture route" });
    }
  });
  try {
    await mkdir(bin, { recursive: true });
    await mkdir(scripts, { recursive: true });
    await copyFile(script, path.join(scripts, "push-to-tesbo.ts"));
    const report = { suites: [{ title: "sample.spec.ts", specs: [
      { file: "api/sample.spec.ts", title: "QA-01 existing case", line: 1 },
      { file: "api/sample.spec.ts", title: "QA-02 new case", line: 2 },
    ] }] };
    const command = path.join(bin, "npx");
    await writeFile(command, "#!/bin/sh\n[ \"$*\" = 'playwright test --list --reporter=json' ] || exit 2\nprintf '%s\\n' '" + JSON.stringify(report) + "'\n");
    await chmod(command, 0o700);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    let code = 0, stdout = "", stderr = "";
    try {
      ({ stdout, stderr } = await run(process.execPath, ["--experimental-strip-types", path.join(scripts, "push-to-tesbo.ts")], {
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
          TESBO_BASE_URL: "http://127.0.0.1:" + address.port, TESBO_PROJECT_ID: "synthetic-project",
          TESBO_TOKEN: "synthetic-token", TESBO_REPO: "synthetic/repo" },
        timeout: 10_000,
      }));
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      assert.equal(typeof result.code, "number", "test harness must complete with a real CLI exit status");
      code = result.code!;
      stdout = result.stdout ?? "";
      stderr = result.stderr ?? "";
    }
    return { code, stdout, stderr, mutations, createdTitles };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

for (const [label, status, total, indexed] of [
  ["unavailable read", 503, undefined, [existing]],
  ["error despite plausible count", 503, "1", [existing]],
  ["missing count", 200, undefined, [existing]],
  ["malformed count", 200, "invalid", [existing]],
  ["blank count", 200, "", [existing]],
  ["negative count", 200, "-1", [existing]],
  ["fractional count", 200, "0.5", [existing]],
  ["exponent count", 200, "1e0", [existing]],
  ["unsafe count", 200, "9007199254740992", [existing]],
  ["short index", 200, "2", [existing]],
  ["index larger than current count", 200, "0", [existing]],
] as const) {
  test("Verify that suite sync refuses writes when case inventory is not established: " + label, async () => {
    const result = await fixture(status, total, [...indexed]);
    assert.deepEqual(result.mutations, [], "unverified inventory must cause no writes, even in write mode");
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /test case inventory|project reports/);
  });
}

test("Verify that complete inventory preserves an existing case and creates only the missing case", async () => {
  const result = await fixture(200, "1", [existing]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Created: 1/);
  assert.match(result.stdout, /Already present, left alone: 1/);
  assert.deepEqual(result.mutations, [prefix + "/suites", prefix + "/suites", prefix + "/testcases"]);
  assert.deepEqual(result.createdTitles, ["Verify that new case [QA-02]"]);
});

test("Verify that a confirmed empty inventory permits legitimate first-time sync", async () => {
  const result = await fixture(200, "0", []);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Created: 2/);
  assert.deepEqual(result.mutations, [prefix + "/suites", prefix + "/suites", prefix + "/testcases", prefix + "/testcases"]);
  assert.deepEqual(result.createdTitles, ["Verify that existing case [QA-01]", "Verify that new case [QA-02]"]);
});

for (const [label, indexed] of [
  ["non-array collection", {}],
  ["null row", [null]],
  ["missing identity", [{ title: "Existing case" }]],
  ["empty identity", [{ id: "", title: "Existing case" }]],
  ["whitespace identity", [{ id: " ", title: "Existing case" }]],
  ["numeric identity", [{ id: 7, title: "Existing case" }]],
  ["missing title", [{ id: existing.id }]],
  ["null title", [{ id: existing.id, title: null }]],
  ["blank title", [{ id: existing.id, title: " " }]],
  ["conflicting titles for one identity", [existing, { ...existing, title: "Different title" }]],
] as const) {
  test("Verify that malformed case inventory cannot authorize any synchronization writes: " + label, async () => {
    const result = await fixture(200, "1", indexed);
    assert.deepEqual(result.mutations, [], "malformed inventory must cause zero suite and case writes");
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /test case inventory/);
  });
}

test("Verify that repeated identical case reads preserve one distinct existing case", async () => {
  const result = await fixture(200, "1", [existing, { ...existing }]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Created: 1/);
  assert.match(result.stdout, /Already present, left alone: 1/);
  assert.deepEqual(result.mutations, [prefix + "/suites", prefix + "/suites", prefix + "/testcases"]);
  assert.deepEqual(result.createdTitles, ["Verify that new case [QA-02]"]);
});
