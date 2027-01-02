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
const existing = { suiteId: null, id: "existing", title: "Verify that existing case [QA-01]" };

// Exercise the real sync CLI and HTTP guard. Only the Playwright --list output and
// the Tesbo HTTP server are synthetic; the CLI is in write mode and all its
// intended effects can be independently observed at the disposable loopback server.
type FixtureSuite = { id: string; name: string; parentId: string | null };
type FixtureSpec = { file: string; title: string; line: number };
const defaultSpecs: FixtureSpec[] = [
  { file: "api/sample.spec.ts", title: "QA-01 existing case", line: 1 },
  { file: "api/sample.spec.ts", title: "QA-02 new case", line: 2 },
];
interface FixtureOptions {
  suites?: FixtureSuite[];
  bySuite?: Record<string, readonly unknown[]>;
  specs?: FixtureSpec[];
  replies?: Record<number, { status?: number; body?: unknown; raw?: string }>;
  dryRun?: boolean;
  listBanner?: boolean;
  listReport?: unknown;
  listExitCode?: number;
  listMissing?: boolean;
  collectionTargets?: "unset" | "explicit";
}
async function fixture(status: number, total: string | undefined, indexed: unknown, options: FixtureOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "tesbo-push-guard-"));
  const bin = path.join(root, "bin");
  const scripts = path.join(root, "e2e", "scripts");
  const mutations: string[] = [];
  const createdTitles: string[] = [];
  const caseDestinations: string[] = [];
  const caseAutomation: { path: string; tag: string }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const respond = (code: number, data: unknown) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== "Bearer synthetic-token") {
      respond(401, { error: "sync caller did not retain its own credential" });
    } else if (req.method === "GET" && url.pathname === prefix + "/suites") {
      respond(200, options.suites ?? []);
    } else if (req.method === "GET" && url.pathname === prefix + "/testcases" && url.searchParams.has("suiteId")) {
      const scope = url.searchParams.get("suiteId")!;
      respond(200, scope === "none" ? indexed : (options.bySuite?.[scope] ?? []));
    } else if (req.method === "GET" && url.pathname === prefix + "/testcases" && url.searchParams.get("limit") === "1") {
      if (total !== undefined) res.setHeader("x-total-count", total);
      respond(status, []);
    } else if (req.method === "POST" && url.pathname.startsWith(prefix + "/")) {
      mutations.push(url.pathname);
      let payload = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { payload += chunk; });
      req.on("end", () => {
        const data = JSON.parse(payload);
        if (url.pathname === prefix + "/testcases") {
          createdTitles.push(data.title);
          caseDestinations.push(data.suiteId);
          caseAutomation.push({ path: data.automationPath, tag: data.automationTags });
        }
        const reply = options.replies?.[mutations.length];
        if (reply?.raw !== undefined) {
          res.statusCode = reply.status ?? 201;
          res.end(reply.raw);
        } else {
          respond(reply?.status ?? 201, reply && "body" in reply ? reply.body :
            { id: "synthetic-" + mutations.length, ...data,
              ...(url.pathname === prefix + "/testcases" ? { projectId: "synthetic-project" } : {}) });
        }
      });
    } else {
      respond(500, { error: "unexpected fixture route" });
    }
  });
  try {
    await mkdir(bin, { recursive: true });
    await mkdir(scripts, { recursive: true });
    await copyFile(script, path.join(scripts, "push-to-tesbo.ts"));
    const report = options.listReport ?? { suites: [{ title: "sample.spec.ts", specs: options.specs ?? defaultSpecs }], errors: [] };
    const reportPath = path.join(root, "list-fixture.json");
    await writeFile(reportPath, JSON.stringify(report));
    const command = path.join(bin, "npx");
    await writeFile(command, [
      "#!/bin/sh",
      "[ \"$*\" = 'playwright test --list --reporter=json' ] || exit 2",
      'if [ "$SYNC_LIST_TARGETS" != unchecked ]; then',
      '  [ "$TESBO_TOKEN" = "" ] && [ "$TESBO_API_TOKEN" = "" ] && [ "$TESBO_REPORTER_ENABLED" = 0 ] || exit 3',
      '  if [ "$SYNC_LIST_TARGETS" = unset ]; then',
      '    [ "${API_BASE_URL+x}" != x ] && [ "${WEB_BASE_URL+x}" != x ] || exit 4',
      '  else',
      '    [ "$API_BASE_URL" = "https://api.example.invalid" ] && [ "$WEB_BASE_URL" = "https://web.example.invalid" ] || exit 5',
      '  fi',
      'fi',
      'if [ "$SYNC_LIST_BANNER" = yes ]; then printf "%s\\n" "e2e environment: synthetic"; fi',
      'if [ -n "$PLAYWRIGHT_JSON_OUTPUT_FILE" ]; then',
      '  [ "$SYNC_LIST_MISSING" = yes ] || cat "$SYNC_LIST_SOURCE" > "$PLAYWRIGHT_JSON_OUTPUT_FILE"',
      'else',
      '  [ "$SYNC_LIST_MISSING" = yes ] || cat "$SYNC_LIST_SOURCE"',
      'fi',
      'exit "$SYNC_LIST_EXIT"',
      "",
    ].join("\n"));
    await chmod(command, 0o700);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    let code = 0, stdout = "", stderr = "";
    try {
      ({ stdout, stderr } = await run(process.execPath, ["--experimental-strip-types", path.join(scripts, "push-to-tesbo.ts"), ...(options.dryRun ? ["--dry-run"] : [])], {
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
          TESBO_BASE_URL: "http://127.0.0.1:" + address.port, TESBO_PROJECT_ID: "synthetic-project",
          TESBO_TOKEN: "synthetic-token", TESBO_REPO: "synthetic/repo",
          ...(options.collectionTargets ? {
            API_BASE_URL: options.collectionTargets === "explicit" ? "https://api.example.invalid" : undefined,
            WEB_BASE_URL: options.collectionTargets === "explicit" ? "https://web.example.invalid" : undefined,
            TESBO_API_TOKEN: "synthetic-reporter-token", TESBO_REPORTER_ENABLED: "1",
          } : {}),
          SYNC_LIST_TARGETS: options.collectionTargets ?? "unchecked",
          SYNC_LIST_SOURCE: reportPath, SYNC_LIST_BANNER: options.listBanner ? "yes" : "no",
          SYNC_LIST_EXIT: String(options.listExitCode ?? 0), SYNC_LIST_MISSING: options.listMissing ? "yes" : "no" },
        timeout: 10_000,
      }));
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      assert.equal(typeof result.code, "number", "test harness must complete with a real CLI exit status");
      code = result.code!;
      stdout = result.stdout ?? "";
      stderr = result.stderr ?? "";
    }
    return { code, stdout, stderr, mutations, createdTitles, caseDestinations, caseAutomation };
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
  ["missing identity", [{ suiteId: null, title: "Existing case" }]],
  ["empty identity", [{ suiteId: null, id: "", title: "Existing case" }]],
  ["whitespace identity", [{ suiteId: null, id: " ", title: "Existing case" }]],
  ["numeric identity", [{ suiteId: null, id: 7, title: "Existing case" }]],
  ["missing title", [{ suiteId: null, id: existing.id }]],
  ["null title", [{ suiteId: null, id: existing.id, title: null }]],
  ["blank title", [{ suiteId: null, id: existing.id, title: " " }]],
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

const apiSuite = { id: "api-parent", name: "API", parentId: null };
const sampleSuite = { id: "sample-child", name: "Sample", parentId: apiSuite.id };
const otherParent = { id: "ui-parent", name: "UI", parentId: null };
const spec = (title: string, file = "api/sample.spec.ts", line = 1) => ({ title, file, line });
const suitePath = [apiSuite, sampleSuite];

const inParent = { ...existing, suiteId: apiSuite.id };
const inChild = { ...existing, suiteId: sampleSuite.id };
const otherChildCase = { id: "other", title: "Verify that other case [QA-03]", suiteId: sampleSuite.id };
const withoutSuite = { id: existing.id, title: existing.title };

// The total always matches the number of distinct IDs. A repeated ID can change
// partitions between reads even when each response matches its own filter.
for (const dryRun of [true, false]) {
  const mode = dryRun ? "dry run" : "write";
  for (const [label, parent, child, unassigned, total] of [
    ["wrong suite", [inChild], [], [], "1"],
    ["swapped suites", [otherChildCase], [inParent], [], "2"],
    ["assigned in unassigned results", [], [], [inChild], "1"],
    ["null in assigned results", [existing], [], [], "1"],
    ["missing assigned membership", [withoutSuite], [], [], "1"],
    ["missing unassigned membership", [], [], [withoutSuite], "1"],
    ["empty membership", [], [], [{ ...existing, suiteId: "" }], "1"],
    ["numeric membership", [{ ...existing, suiteId: 7 }], [], [], "1"],
    ["same case moved between suites", [inParent], [inChild], [], "1"],
    ["same case moved out of a suite", [inParent], [], [existing], "1"],
  ] as const) {
    test(`Verify that suite sync refuses inconsistent inventory before planning or writing (${mode}): ${label}`, async () => {
      const result = await fixture(200, total, unassigned, {
        suites: suitePath, dryRun, bySuite: { [apiSuite.id]: parent, [sampleSuite.id]: child },
      });
      assert.deepEqual({
        code: result.code, mutations: result.mutations, createdTitles: result.createdTitles,
        reportedPlan: /Would create: [1-9]/.test(result.stdout),
      }, { code: 1, mutations: [], createdTitles: [], reportedPlan: false });
      assert.match(result.stderr, /inventory|membership|partition/i);
    });
  }

  for (const [label, child, unassigned] of [
    ["assigned", [inChild], []],
    ["unassigned", [], [existing]],
    ["repeated in the same suite", [inChild, { ...inChild }], []],
  ] as const) {
    test(`Verify that suite sync preserves one existing case and targets only QA-02 (${mode}): ${label}`, async () => {
      const result = await fixture(200, "1", unassigned, {
        suites: suitePath, dryRun, bySuite: { [sampleSuite.id]: child },
      });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Already present, left alone: 1/);
      assert.match(result.stdout, dryRun ? /Would create: 1/ : /Created: 1/);
      assert.deepEqual(result.mutations, dryRun ? [] : [prefix + "/testcases"]);
      assert.deepEqual(result.createdTitles, dryRun ? [] : ["Verify that new case [QA-02]"]);
      assert.deepEqual(result.caseDestinations, dryRun ? [] : [sampleSuite.id]);
    });
  }
}

// Legacy ASCII matching is useful for detecting a possible duplicate. It cannot
// prove that credentials, roles, locales or devices describe the same scenario.
for (const [native, source] of [
  ["café opens", "caf opens"], ["設定", "削除"], ["فتح", "حذف"], ["✅", "❌"],
  ["select 東京", "select 大阪"], ["sign in [mobile]", "sign in [desktop]"],
  ["delete plan [owner]", "delete plan [viewer]"], ["delete plan", "delete plan [viewer]"],
] as const) {
  test(`Verify that a lossy match between "${native}" and "${source}" stops the entire sync`, async () => {
    const rows = [{ ...existing, title: "Verify that " + native }];
    const specs = [spec("QA-02 new case"), spec(source, "api/sample.spec.ts", 2)];
    const result = await fixture(200, "1", rows, { specs });
    assert.deepEqual(result.mutations, []);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /ambiguous.*identity/i);
  });
}

// Literal punctuation can change the input, URL, identifier or expected data value.
for (const [left, right] of [
  ["reject quantity -1", "reject quantity 1"], ["open /admin", "open admin"],
  ["open api/v1", "open api-v1"], ["validate A_B", "validate A-B"],
  ["accept value 1.5", "accept value 1-5"], ["visit item?a=1", "visit item/a=1"],
  ["reject a@b.com", "reject a/b.com"],
] as const) {
  for (const [native, source] of [[left, right], [right, left], [left, "QA-02 " + right]]) {
    test(`Verify that literal-sensitive identity refuses lossy matching: "${native}" vs "${source}"`, async () => {
      const result = await fixture(200, "1", [{ ...existing, title: "Verify that " + native }], {
        specs: [spec(source)],
      });
      assert.deepEqual(result.mutations, []);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /ambiguous.*identity/i);
    });
  }
}

test("Verify that identical literal punctuation retains its identity", async () => {
  const exact = ["reject quantity -1", "open /admin", "open api/v1", "validate A_B",
    "accept value 1.5", "visit item?a=1", "reject a@b.com"];
  const rows = exact.map((title, i) => ({ id: String(i), title: "Verify that " + title, suiteId: null }));
  const specs = exact.map((title, i) => spec(title, "api/sample.spec.ts", i + 1));
  const result = await fixture(200, String(rows.length), rows, { specs });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Already present, left alone: 7/);
  assert.deepEqual(result.mutations, []);
});

test("Verify that equivalent Unicode, punctuation and qualified titles retain their identities", async () => {
  const titles = ["café opens", "設定", "delete plan [owner]", "sign in now"];
  const rows = titles.map((title, i) => ({ id: String(i), title: "Verify that " + title, suiteId: null }));
  const specs = ["CAFE\u0301 opens", "設定", "delete plan [owner]", "Sign in, now!"].map((title, i) =>
    spec(title, "api/sample.spec.ts", i + 1));
  const result = await fixture(200, "4", rows, { specs });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Already present, left alone: 4/);
  assert.deepEqual(result.mutations, []);
});

// The preceding literal-punctuation regression covers separators within inputs;
// terminal punctuation on a structured literal is not ordinary prose formatting.
for (const [left, right] of [["open /admin?", "open /admin"], ["run /admin!", "run /admin"], ["read api/path, now", "read api/path now"]] as const) {
  for (const dryRun of [true, false]) {
    test(`Verify that structured punctuation ambiguity stops synchronization (dry run ${dryRun}): ${left} vs ${right}`, async () => {
      const result = await fixture(200, "1", [{ ...existing, title: "Verify that " + left }], {
        specs: [spec(right)], dryRun,
      });
      assert.deepEqual(result.mutations, []);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /ambiguous case identity/i);
      assert.doesNotMatch(result.stdout, /Would create: [1-9]/);
    });
  }
}

test("Verify that the Unicode shadow key only detects ambiguity", async () => {
  const result = await fixture(200, "1", [{ suiteId: null, id: "legacy", title: "Verify that 開く /管理 [owner] [QA-01]" }], {
    suites: suitePath, specs: [spec("開く 管理 [owner]")],
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /ambiguous case identity/i);
  assert.deepEqual(result.mutations, []);
});

for (const collectionTargets of ["unset", "explicit"] as const) {
  test(`Verify that collection excludes sync and reporting credentials, preserves target provenance: ${collectionTargets}`, async () => {
    const result = await fixture(200, "1", [existing], { suites: suitePath, collectionTargets });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.createdTitles, ["Verify that new case [QA-02]"]);
    assert.deepEqual(result.caseDestinations, [sampleSuite.id]);
  });
}

const sourceLabels = [
  "KBU-ROAD-01", "KBU-ROAD-02", "KBU-ROAD-03", "KBU-ARCH-01",
  "KBU-P1", "KBU-P2", "KBU-P3", "KBU-P4", "BUG-A-SEV-01", "BUG-A-SEV-02", "BUG-A-SEV-03",
];
for (const format of ["leading", "house prefix", "terminal", "both"]) {
  test("Verify that edited case titles keep their source IDs without new writes: " + format, async () => {
    const specs = sourceLabels.map((id, i) => spec(id + " original wording", "api/sample.spec.ts", i + 1));
    const rows = sourceLabels.map((id, i) => ({
      id: String(i), suiteId: null,
      title: format === "terminal" ? `Verify that edited wording [${id}]`
        : format === "both" ? `${id} edited wording [${id}]`
        : (format === "leading" ? "" : "Verify that ") + id + " edited wording",
    }));
    const result = await fixture(200, String(rows.length), rows, { specs });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Already present, left alone: 11/);
    assert.deepEqual(result.mutations, []);
  });
}

for (const dryRun of [true, false]) {
  for (const titles of [["Verify that QA-01 changed [QA-02]"], ["QA-01 changed", "Verify that original [QA-01]"]]) {
    test(`Verify that conflicting case identifiers stop sync before writes (dry run ${dryRun}): ${titles.join(", ")}`, async () => {
      const rows = titles.map((title, i) => ({ id: String(i), suiteId: null, title }));
      const result = await fixture(200, String(rows.length), rows, { dryRun });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /ambiguous|conflicting/i);
      assert.deepEqual(result.mutations, []);
      assert.doesNotMatch(result.stdout, /Would create: [1-9]/);
    });
  }
}

test("Verify that different explicit case IDs with identical prose preserve both identities", async () => {
  const result = await fixture(200, "1", [existing], {
    suites: suitePath, specs: [spec("QA-01 existing case"), spec("QA-02 existing case", "api/sample.spec.ts", 2)],
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.createdTitles, ["Verify that existing case [QA-02]"]);
  assert.deepEqual(result.caseDestinations, [sampleSuite.id]);
});

test("Verify that both new explicit case IDs with identical prose are created and a re-run leaves both alone", async () => {
  const specs = [spec("QA-01 same prose"), spec("QA-02 same prose", "api/sample.spec.ts", 2)];
  const first = await fixture(200, "0", [], { suites: suitePath, specs });
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.createdTitles, ["Verify that same prose [QA-01]", "Verify that same prose [QA-02]"]);
  const second = await fixture(200, "2", first.createdTitles.map((title, i) => ({ suiteId: null, id: String(i + 1), title })), { suites: suitePath, specs });
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(second.mutations, []);
});

test("Verify that one legacy untagged prose match is retained rather than duplicated", async () => {
  const result = await fixture(200, "1", [{ suiteId: null, id: "legacy", title: "Verify that existing case" }], {
    suites: suitePath, specs: [spec("QA-01 existing case")],
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.mutations, []);
});

test("Verify that ambiguous legacy matching aborts before any writes", async () => {
  const result = await fixture(200, "1", [{ suiteId: null, id: "legacy", title: "Verify that same prose" }], {
    suites: suitePath, specs: [spec("QA-01 same prose"), spec("QA-02 same prose", "api/sample.spec.ts", 2)],
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(result.mutations, []);
  assert.match(result.stderr, /ambiguous|multiple/i);
});

test("Verify that the same explicit source identity on distinct native cases is refused", async () => {
  const result = await fixture(200, "2", [existing, { suiteId: null, id: "other", title: "Verify that edited case [QA-01]" }], {
    suites: suitePath, specs: [spec("QA-01 existing case")],
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(result.mutations, []);
  assert.match(result.stderr, /ambiguous|multiple/i);
});

test("Verify that conflicting explicit source IDs in the collection are refused before writes", async () => {
  const result = await fixture(200, "0", [], { suites: suitePath,
    specs: [spec("QA-01 first"), spec("QA-01 second", "api/sample.spec.ts", 2)] });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(result.mutations, []);
  assert.match(result.stderr, /duplicat|ambiguous/i);
});

for (const reversed of [false, true]) {
  test("Verify that ambiguous suite destinations are refused before even an earlier valid write: " + reversed, async () => {
    const duplicates = [
      { id: "later-one", name: "Later", parentId: apiSuite.id },
      { id: "later-two", name: "lAtEr", parentId: apiSuite.id },
    ];
    if (reversed) duplicates.reverse();
    const result = await fixture(200, "0", [], { suites: [...suitePath, ...duplicates],
      specs: [spec("QA-01 first"), spec("QA-02 second", "api/later.spec.ts")] });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.deepEqual(result.mutations, []);
    assert.match(result.stderr, /ambiguous.*suite/i);
  });
}

test("Verify that ambiguous root suites are refused before any writes", async () => {
  const result = await fixture(200, "0", [], { suites: [...suitePath, { id: "other-api", name: "api", parentId: null }] });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(result.mutations, []);
  assert.match(result.stderr, /ambiguous.*suite/i);
});

test("Verify that equally named suites under unrelated parents are not mistaken for the destination", async () => {
  const result = await fixture(200, "0", [], { suites: [...suitePath, otherParent,
    { id: "other-child", name: "sample", parentId: otherParent.id }] });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.caseDestinations, [sampleSuite.id, sampleSuite.id]);
});

for (const [label, reply, writeIndex, attempted] of [
  ["missing suite identity", { body: {} }, 1, 1],
  ["empty suite identity", { body: { id: "" } }, 1, 1],
  ["missing case identity", { body: {} }, 3, 3],
  ["empty case response", { status: 204, raw: "" }, 3, 3],
  ["malformed case response", { raw: "invalid" }, 3, 3],
  ["uncertain case HTTP response", { status: 503, body: {} }, 3, 3],
  ["duplicate case acknowledgement", { body: { id: "synthetic-3" } }, 4, 4],
  ["duplicate suite acknowledgement", { body: { id: "synthetic-1" } }, 2, 2],
  ["wrong case response destination", { body: { id: "unrelated", title: "Verify that existing case [QA-01]", suiteId: "wrong-suite", projectId: "synthetic-project" } }, 3, 3],
  ["wrong case response project", { body: { id: "unrelated", title: "Verify that existing case [QA-01]", suiteId: "synthetic-2", projectId: "other-project" } }, 3, 3],
  ["wrong suite response destination", { body: { id: "unrelated", name: "API", parentId: "wrong-parent" } }, 1, 1],
] as const) {
  test("Verify that synchronization stops and requests reconciliation after " + label, async () => {
    const result = await fixture(200, "0", [], { replies: { [writeIndex]: reply } });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.equal(result.mutations.length, attempted, "no later mutations after uncertain acknowledgement");
    assert.match(result.stderr, /not confirmed|not acknowledged|uncertain/i);
    assert.match(result.stderr, /refresh|reconcile/i);
    assert.match(result.stdout + result.stderr, /acknowledged.*(?:0|1)/i);
  });
}

test("Verify that forbidden machine suite publication does not trigger case creation or a retry", async () => {
  const result = await fixture(200, "0", [], {
    replies: { 1: { status: 403, body: { code: "HUMAN_REVIEW_REQUIRED" } } },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(result.mutations, [prefix + "/suites"]);
  assert.match(result.stderr, /human review/i);
});

test("Verify that dry run reports planned work without any mutation", async () => {
  const result = await fixture(200, "0", [], { dryRun: true });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.mutations, []);
  assert.match(result.stdout, /Would create: 2/);
});

test("Verify that Playwright environment output cannot corrupt the authoritative JSON collection", async () => {
  const result = await fixture(200, "0", [], { suites: suitePath, listBanner: true });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.createdTitles, ["Verify that existing case [QA-01]", "Verify that new case [QA-02]"]);
});

for (const [label, options] of [
  ["reported collection errors", { listReport: { suites: [{ title: "sample.spec.ts", specs: defaultSpecs }], errors: [{ message: "synthetic collection error" }] } }],
  ["missing collection", { listReport: { errors: [] } }],
  ["missing report output", { listMissing: true }],
  ["nonzero collection exit", { listExitCode: 1 }],
] as const) {
  test("Verify that unavailable Playwright collection stops synchronization: " + label, async () => {
    const result = await fixture(200, "0", [], options);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.deepEqual(result.mutations, []);
    assert.match(result.stderr, /collection|collect/i);
  });
}

test("Verify that configured API/UI and regression source paths retain their automation identity", async () => {
  const sources = [
    { file: "api/sample.spec.ts", tag: "api" },
    { file: "ui/display.spec.ts", tag: "ui" },
    { file: "regression/api/inventory.spec.ts", tag: "api" },
    { file: "regression/ui/recovery.spec.ts", tag: "ui" },
  ];
  const result = await fixture(200, "0", [], {
    specs: sources.map((source, index) => spec("QA-0" + (index + 1) + " source " + (index + 1), source.file)),
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.createdTitles.length, sources.length);
  assert.deepEqual(
    result.caseAutomation.map(record => record.path + ":" + record.tag).sort(),
    sources.map(source => "e2e/" + source.file + ":" + source.tag).sort(),
  );
});

for (const [label, file] of [
  ["parent traversal", "../api/sample.spec.ts"],
  ["absolute POSIX path", "/api/sample.spec.ts"],
  ["absolute drive path", "C:/api/sample.spec.ts"],
  ["embedded traversal", "api/../ui/sample.spec.ts"],
  ["not a specification", "api/sample.ts"],
  ["unclassified source", "other/sample.spec.ts"],
  ["empty specification name", "api/.spec.ts"],
  ["empty suite name", "api/-.spec.ts"],
  ["mixed API/UI classification", "api/ui/sample.spec.ts"],
  ["noncanonical backslash", "api\\sample.spec.ts"],
  ["duplicate separator", "api//sample.spec.ts"],
  ["control character", "api/\x01sample.spec.ts"],
  ["outside configured projects", "ci-smoke.spec.ts"],
] as const) {
  test("Verify that malformed Playwright source paths refuse synchronization before any writes: " + label, async () => {
    const result = await fixture(200, "0", [], {
      specs: [spec("QA-01 valid first"), spec("QA-02 invalid second", file)],
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.deepEqual(result.mutations, []);
    assert.match(result.stderr, /collection: invalid or ambiguous source path/i);
  });
}

for (const reversed of [false, true]) {
  test("Verify that a planned explicit case cannot invalidate an existing untagged match: " + reversed, async () => {
    const specs = [spec("opens menu"), spec("QA-02 opens menu", "api/sample.spec.ts", 2)];
    if (reversed) specs.reverse();
    const rows = [{ suiteId: null, id: "existing-tagged", title: "Verify that opens menu [QA-01]" }];
    for (const dryRun of [false, true]) {
      const result = await fixture(200, "1", rows, { suites: suitePath, specs, dryRun });
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.deepEqual(result.mutations, []);
      assert.match(result.stderr, /ambiguous.*identity|ambiguous.*matching/i);
    }
  });
}

test("Verify that a new distinct explicit case preserves the existing untagged match on repeat sync", async () => {
  const specs = [spec("opens menu"), spec("QA-02 closes menu", "api/sample.spec.ts", 2)];
  const rows = [{ suiteId: null, id: "existing-tagged", title: "Verify that opens menu [QA-01]" }];
  const first = await fixture(200, "1", rows, { suites: suitePath, specs });
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.createdTitles, ["Verify that closes menu [QA-02]"]);
  assert.deepEqual(first.mutations, [prefix + "/testcases"]);
  const second = await fixture(200, "2", [...rows, { suiteId: null, id: "created", title: first.createdTitles[0] }], { suites: suitePath, specs });
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(second.mutations, []);
});
