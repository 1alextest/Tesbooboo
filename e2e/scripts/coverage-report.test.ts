import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// Run the actual CLI against an isolated source tree; no server, database or customer data.
const script = path.resolve(fs.existsSync("scripts/coverage-report.ts") ? "scripts/coverage-report.ts" : "e2e/scripts/coverage-report.ts");
function fixture(controller: string, specs: Record<string, string>, run: (cwd: string) => void) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-coverage-report-"));
  try {
    const write = (file: string, content: string) => {
      const target = path.join(cwd, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    write("Tesbo-Backend-Nest/src/sample.controller.ts", controller);
    for (const [file, source] of Object.entries(specs)) {
      write("e2e/api/" + file, 'import {test, type APIRequestContext} from "@playwright/test"; declare const api: APIRequestContext;\n' + source);
    }
    run(cwd);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}
const args = ["--experimental-strip-types", "--no-warnings", script];
function report(cwd: string, ...extra: string[]) {
  return execFileSync(process.execPath, [...args, ...extra], { cwd, encoding: "utf8" });
}

test("explicit methods are not inferred from shared path, ANY or another file", () => {
  fixture('@Get("/api/items")\n@Post("/api/items")\n@Delete("/api/items")\n@Options("/api/options")\n@All("/api/all")', {
    "a.spec.ts": 'api.get("/api/items"); api.options("/api/options");',
    "b.spec.ts": 'api.post("/api/items");',
    "unknown.spec.ts": 'const url = "/api/items"; api.get("/api/all");',
    "missing.spec.ts": 'api.delete("/api/not-declared");',
  }, cwd => {
    const result = JSON.parse(report(cwd, "--json")).api;
    assert.deepEqual(result.paths, { covered: 3, total: 3 });
    assert.deepEqual(result.routes, { covered: 3, total: 5 });
    assert.equal(result.basis, "static_references_not_execution_or_assertion_coverage");
    const rows = Object.fromEntries(result.routeReferences.map((r: {method: string; route: string; files: string[]}) => [r.method + " " + r.route, r.files]));
    assert.deepEqual(rows["GET /api/items"], ["api/a.spec.ts"]);
    assert.deepEqual(rows["POST /api/items"], ["api/b.spec.ts"]);
    assert.deepEqual(rows["DELETE /api/items"], []);
    assert.deepEqual(rows["ALL /api/all"], []);
    assert.deepEqual(rows["OPTIONS /api/options"], ["api/a.spec.ts"]);
    assert.deepEqual(result.dangling, [{ reference: "/api/not-declared", files: ["api/missing.spec.ts"] }]);
    assert.ok(result.unresolved.some((x: {method: string; files: string[]}) => x.method === "ANY" && x.files.includes("api/unknown.spec.ts")));
    const cli = report(cwd, "--audit", "--uncovered");
    assert.match(cli, /not execution or assertion coverage/);
    assert.match(cli, /Dangling API path references: 1/);
    assert.ok(cli.includes("Unresolved API references: " + result.unresolved.length));
    assert.match(cli, /GET \/api\/items\n\s+api\/a\.spec\.ts/);
    assert.match(cli, /POST \/api\/items\n\s+api\/b\.spec\.ts/);
    assert.doesNotThrow(() => report(cwd, "--min-api", "100"));
  });
});

test("unknown segments and equally specific routes cannot get arbitrary literal credit", () => {
  const declarations = ['@Get("/api/modes/red")', '@Get("/api/modes/blue")', '@Get("/api/cross/:id/end")',
    '@Get("/api/cross/fixed/:id")', '@Get("/api/projects/:id")', '@Get("/api/literal/:id")', '@Get("/api/literal/fixed")'];
  const specs = { "routes.spec.ts": 'api.get(`/api/modes/${selected}`); api.get("/api/cross/fixed/end"); api.get("/api/projects/123"); api.get("/api/literal/fixed");' };
  for (const order of [declarations, [...declarations].reverse()]) {
    fixture(order.join("\n"), specs, cwd => {
      const result = JSON.parse(report(cwd, "--json")).api;
      assert.deepEqual(result.paths, { covered: 2, total: 7 });
      assert.deepEqual(result.routes, { covered: 2, total: 7 });
      assert.ok(result.unresolved.some((x: {reference: string; reason: string}) => x.reference === "/api/modes/:x" && x.reason === "ambiguous_or_unknown_path"));
      assert.ok(result.unresolved.some((x: {reference: string; candidates: string[]}) => x.reference === "/api/cross/fixed/end" && x.candidates.length === 2));
      assert.ok(result.uncovered.includes("GET /api/literal/:x"));
      assert.equal(spawnSync(process.execPath, [...args, "--min-api", "100"], { cwd, encoding: "utf8" }).status, 1);
    });
  }
});

test("method attribution requires a supported call and exact local argument binding", () => {
  fixture('@Get("/api/items")\n@Post("/api/items")\n@Delete("/api/items")\n@Post("/api/records")\n@Post("/api/other")', {
    "direct.spec.ts": 'api.get("/api/items");',
    "comment.spec.ts": '// api.get("/api/items");\n/* api.post("/api/items"); */',
    "string.spec.ts": 'const example = `api.get("/api/items")`;',
    "non-http.spec.ts": 'const cache = new Map(); cache.get("/api/items");',
    "shadow.spec.ts": '{const api = new Map(); api.get("/api/items");}',
    "const.spec.ts": 'const endpoint = "/api/other"; {const endpoint = "/api/records"; api.post(endpoint);}',
    "mutable.spec.ts": 'let endpoint = "/api/items"; api.post(endpoint);',
    "fixture.spec.ts": 'test("sample", async ({request: client}) => { await client.delete("/api/items"); });',
    "fake-fixture.spec.ts": 'function unrelated({request: client}) { client.delete("/api/items"); }',
    "fetch.spec.ts": 'api.fetch("/api/items", {method: "POST"});',
    "nested.spec.ts": 'api.post(builder("/api/items"));',
  }, cwd => {
    const result = JSON.parse(report(cwd, "--json")).api;
    assert.deepEqual(result.paths, { covered: 3, total: 3 });
    assert.deepEqual(result.routes, { covered: 3, total: 5 });
    const rows = Object.fromEntries(result.routeReferences.map((r: {method: string; route: string; files: string[]}) => [r.method + " " + r.route, r.files]));
    assert.deepEqual(rows["GET /api/items"], ["api/direct.spec.ts"]);
    assert.deepEqual(rows["POST /api/items"], []);
    assert.deepEqual(rows["DELETE /api/items"], ["api/fixture.spec.ts"]);
    assert.deepEqual(rows["POST /api/records"], ["api/const.spec.ts"]);
    assert.deepEqual(rows["POST /api/other"], []);
    for (const name of ["comment", "string", "non-http", "shadow", "mutable", "fake-fixture", "fetch", "nested"]) {
      assert.ok(result.unresolved.some((x: {method: string; files: string[]}) =>
        x.method === "ANY" && x.files.includes("api/" + name + ".spec.ts")), name);
    }
    assert.doesNotThrow(() => report(cwd, "--min-api", "100"));
  });
});


test("static literal spelling is decoded once with exact source attribution", () => {
  fixture('@Get("/api/records")\n@Post("/api/records")', {
      "direct.spec.ts": "api.get(\"/api/record\\u0073\");",
      "template.spec.ts": "api.get(`/api/record\\u0073`);",
      "const.spec.ts": "const endpoint = \"/api/record\\u0073\"; api.get(endpoint);",
      "prefix.spec.ts": "api.get(\"/\\u0061pi/records\");",
      "plain.spec.ts": "api.get(\"/api/records\");",
      "literal-backslash.spec.ts": "api.get(\"/api/record\\\\u0073\");",
      "percent.spec.ts": "api.get(\"/api/record%73\");"
  }, cwd => {
    const result = JSON.parse(report(cwd, "--json")).api;
    assert.deepEqual(result.paths, { covered: 1, total: 1 });
    assert.deepEqual(result.routes, { covered: 1, total: 2 });
    const rows = Object.fromEntries(result.routeReferences.map((r: {method: string; route: string; files: string[]}) => [r.method + " " + r.route, r.files]));
    assert.deepEqual(rows["GET /api/records"], ["api/const.spec.ts", "api/direct.spec.ts", "api/plain.spec.ts", "api/prefix.spec.ts", "api/template.spec.ts"]);
    assert.deepEqual(rows["POST /api/records"], []);
    assert.deepEqual(result.dangling.map((r: {reference: string; files: string[]}) => r.reference).sort(), ["/api/record%73", "/api/record\\u0073"].sort());
    const dangling = Object.fromEntries(result.dangling.map((r: {reference: string; files: string[]}) => [r.reference, r.files]));
    assert.deepEqual(dangling["/api/record%73"], ["api/percent.spec.ts"]);
    assert.deepEqual(dangling["/api/record\\u0073"], ["api/literal-backslash.spec.ts"]);
  });
});
