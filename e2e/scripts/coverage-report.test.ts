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


test("requested thresholds reject invalid values and empty inventory without treating report-only as a gate", () => {
  fixture("", {}, cwd => {
    const diagnostic = JSON.parse(report(cwd, "--json"));
    assert.deepEqual(diagnostic.api.paths, { covered: 0, total: 0 });
    assert.deepEqual(diagnostic.ui.pages, { covered: 0, total: 0 });
    for (const [flag, label] of [["--min-api", "API path"], ["--min-ui", "UI page"]]) {
      for (const value of [[], ["--json"], [""], [" "], ["invalid"], ["NaN"], ["Infinity"], ["-Infinity"], ["-1"], ["101"]]) {
        const outcome = spawnSync(process.execPath, [...args, flag, ...value], { cwd, encoding: "utf8" });
        assert.equal(outcome.status, 1, flag + " " + JSON.stringify(value));
        assert.match(outcome.stderr, new RegExp(flag + " requires a finite percentage from 0 to 100"));
      }
      for (const value of ["0", "100"]) {
        const outcome = spawnSync(process.execPath, [...args, "--json", flag, value], { cwd, encoding: "utf8" });
        assert.equal(outcome.status, 1, flag + " empty inventory");
        assert.match(outcome.stderr, new RegExp(label + " coverage threshold cannot be evaluated: no declared inventory"));
        assert.deepEqual(JSON.parse(outcome.stdout), diagnostic);
      }
    }
  });
});

test("valid requested thresholds preserve genuine shortfalls and independently selected dimensions", () => {
  fixture('@Get("/api/items")', { "items.spec.ts": 'api.get("/api/items");' }, cwd => {
    // A complete API dimension is sufficient for an API-only gate, even if UI is empty.
    assert.doesNotThrow(() => report(cwd, "--min-api", "100"));
    const emptyUi = spawnSync(process.execPath, [...args, "--min-api", "100", "--min-ui", "0"], { cwd, encoding: "utf8" });
    assert.equal(emptyUi.status, 1);
    assert.match(emptyUi.stderr, /UI page coverage threshold cannot be evaluated/);

    const controller = path.join(cwd, "Tesbo-Backend-Nest/src/sample.controller.ts");
    fs.appendFileSync(controller, '\n@Get("/api/missing")');
    const pageDir = path.join(cwd, "Tesbo-Frontend/app/example");
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(pageDir, "page.tsx"), "export default function Page() {}");
    const diagnostic = JSON.parse(report(cwd, "--json"));
    assert.deepEqual(diagnostic.api.paths, { covered: 1, total: 2 });
    assert.deepEqual(diagnostic.ui.pages, { covered: 0, total: 1 });
    assert.doesNotThrow(() => report(cwd, "--min-api", "0", "--min-ui", "0"));
    assert.doesNotThrow(() => report(cwd, "--min-api", "50.0"));
    const shortfall = spawnSync(process.execPath, [...args, "--min-api", "100", "--min-ui", "100"], { cwd, encoding: "utf8" });
    assert.equal(shortfall.status, 1);
    assert.match(shortfall.stderr, /API path coverage 50\.0% is below the 100% threshold/);
    assert.match(shortfall.stderr, /UI page coverage 0\.0% is below the 100% threshold/);

    const ui = path.join(cwd, "e2e/ui");
    fs.mkdirSync(ui, { recursive: true });
    fs.writeFileSync(path.join(ui, "example.spec.ts"), 'page.goto("/example");');
    assert.doesNotThrow(() => report(cwd, "--min-ui", "100"));
    fs.writeFileSync(controller, '@Get("/api/items")');
    assert.doesNotThrow(() => report(cwd, "--min-api", "100", "--min-ui", "100"));
  });
});

test("area option cannot consume a threshold or another flag", () => {
  fixture('@Get("/api/items")\n@Get("/api/missing")', {}, cwd => {
    const page = path.join(cwd, "Tesbo-Frontend/app/example");
    fs.mkdirSync(page, { recursive: true });
    fs.writeFileSync(path.join(page, "page.tsx"), "export default function Page() {}");
    const diagnostic = JSON.parse(report(cwd, "--json"));
    assert.deepEqual(diagnostic.api.paths, { covered: 0, total: 2 });
    assert.deepEqual(diagnostic.ui.pages, { covered: 0, total: 1 });
    for (const malformed of [
      ["--area"], ["--area", ""], ["--area", " "],
      ["--area", "--min-api", "100"], ["--area", "--min-ui", "100"],
      ["--area", "--json"], ["--area", "--audit"], ["--area", "--uncovered"],
      ["--area", "--area", "sample"], ["--area", "-x"],
      ["--min-api", "0", "--area"],
    ]) {
      const result = spawnSync(process.execPath, [...args, ...malformed], { cwd, encoding: "utf8" });
      assert.equal(result.status, 1, JSON.stringify(malformed));
      assert.match(result.stderr, /--area requires a nonblank area name, not another option/);
      assert.equal(result.stdout, "", "invalid arguments must not publish an inventory");
    }
    for (const flag of ["--min-api", "--min-ui"]) {
      const result = spawnSync(process.execPath, [...args, "--area", "sample", flag, "100"], { cwd, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /coverage 0\.0% is below the 100% threshold/);
    }
    assert.doesNotThrow(() => report(cwd, "--area", "sample", "--min-api", "0", "--min-ui", "0"));
    assert.doesNotThrow(() => report(cwd, "--uncovered", "--area", "sample"));
    assert.deepEqual(JSON.parse(report(cwd, "--json", "--area", "sample")), diagnostic);
  });
});


test("UI route attribution refuses unknown literal siblings and retains file provenance", () => {
  const pages = ["settings/jira", "settings/linear", "settings/sole/only",
    "cross/[id]/end", "cross/fixed/[id]", "projects/[id]", "literal/[id]", "literal/fixed",
    "loop/red", "loop/blue"];
  fixture("", {}, cwd => {
    for (const route of pages) {
      const dir = path.join(cwd, "Tesbo-Frontend/app", route);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "page.tsx"), "export default function Page() {}");
    }
    const ui = path.join(cwd, "e2e/ui");
    fs.mkdirSync(ui, { recursive: true });
    fs.writeFileSync(path.join(ui, "unknown.spec.ts"),
      'page.goto(\x60/settings/${provider}\x60); page.goto(\x60/settings/sole/${provider}\x60); page.goto("/cross/fixed/end"); page.goto("/not-declared");');
    fs.writeFileSync(path.join(ui, "known.spec.ts"),
      'page.goto("/projects/123"); page.goto(\x60/projects/${id}\x60); page.goto("/literal/fixed");');
    fs.writeFileSync(path.join(ui, "loop.spec.ts"),
      'for (const color of ["red", "blue"]) { page.goto(\x60/loop/${color}\x60); }');
    const result = JSON.parse(report(cwd, "--json")).ui;
    assert.deepEqual(result.pages, { covered: 4, total: 10 });
    assert.equal(result.basis, "static_references_not_execution_or_assertion_coverage");
    const rows = Object.fromEntries(result.pageReferences.map((r: { route: string; files: string[] }) => [r.route, r.files]));
    assert.deepEqual(rows["/projects/:x"], ["ui/known.spec.ts"]);
    assert.deepEqual(rows["/literal/fixed"], ["ui/known.spec.ts"]);
    assert.deepEqual(rows["/literal/:x"], []);
    for (const color of ["red", "blue"]) assert.deepEqual(rows["/loop/" + color], ["ui/loop.spec.ts"]);
    for (const route of ["/settings/jira", "/settings/linear", "/settings/sole/only", "/cross/:x/end", "/cross/fixed/:x"]) {
      assert.deepEqual(rows[route], [], route);
    }
    assert.ok(result.unresolved.some((x: { reference: string; candidates: string[]; files: string[] }) =>
      x.reference === "/settings/:x" && x.candidates.length === 2 && x.files.includes("ui/unknown.spec.ts")));
    assert.ok(result.unresolved.some((x: { reference: string; candidates: string[] }) =>
      x.reference === "/settings/sole/:x" && x.candidates.length === 1));
    assert.ok(result.unresolved.some((x: { reference: string; candidates: string[] }) =>
      x.reference === "/cross/fixed/end" && x.candidates.length === 2));
    assert.deepEqual(result.dangling, [{ reference: "/not-declared", files: ["ui/unknown.spec.ts"] }]);
    const cli = report(cwd, "--audit");
    assert.ok(cli.includes("Unresolved UI references: " + result.unresolved.length));
    assert.match(cli, /Dangling UI path references \(in-scope inventory\): 1/);
    assert.match(cli, /\/projects\/:x\n\s+ui\/known\.spec\.ts/);
    const shortfall = spawnSync(process.execPath, [...args, "--min-ui", "100"], { cwd, encoding: "utf8" });
    assert.equal(shortfall.status, 1);
    assert.match(shortfall.stderr, /UI page coverage 40\.0% is below the 100% threshold/);
  });
});

test("a single possible UI literal cannot satisfy a 100% static page gate", () => {
  fixture("", {}, cwd => {
    const dir = path.join(cwd, "Tesbo-Frontend/app/settings/jira");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "page.tsx"), "export default function Page() {}");
    const ui = path.join(cwd, "e2e/ui");
    fs.mkdirSync(ui, { recursive: true });
    fs.writeFileSync(path.join(ui, "unknown.spec.ts"), 'page.goto(\x60/settings/${provider}\x60);');
    assert.deepEqual(JSON.parse(report(cwd, "--json")).ui.pages, { covered: 0, total: 1 });
    const rejected = spawnSync(process.execPath, [...args, "--min-ui", "100"], { cwd, encoding: "utf8" });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /UI page coverage 0\.0% is below the 100% threshold/);
    fs.writeFileSync(path.join(ui, "known.spec.ts"), 'page.goto("/settings/jira");');
    assert.doesNotThrow(() => report(cwd, "--min-ui", "100"));
  });
});


test("finite API loop expansion is bound to the exact declaration, not a file-wide name", () => {
  const paths = ["/api/first/red", "/api/first/blue", "/api/second/red", "/api/second/blue",
    "/api/outside/red", "/api/shadow/red", "/api/mixed/red", "/api/comment/red",
    "/api/builder/yes", "/api/unbound/yes", "/api/literal"];
  const source = [
    'for (const color of ["red"]) { api.get(\x60/api/first/${color}\x60); }',
    'for (const color of ["blue"]) { api.get(\x60/api/second/${color}\x60); }',
    'api.get(\x60/api/outside/${color}\x60);',
    'for (const color of ["red"]) { { const color = unknown; api.get(\x60/api/shadow/${color}\x60); } }',
    'for (const color of ["red", unknown]) { api.get(\x60/api/mixed/${color}\x60); }',
    '// for (const color of ["red"]) {}',
    'api.get(\x60/api/comment/${color}\x60);',
    'function build(suffix: string) { return \x60/api/builder${suffix}\x60; }',
    'for (const suffix of ["/yes"]) { api.get(build(suffix)); }',
    'function unbound(suffix: string) { return \x60/api/unbound${suffix}\x60; }',
    'function other(suffix: string) { api.get(unbound(suffix)); }',
    'api.get("/api/literal");',
  ].join("\n");
  fixture(paths.map(route => '@Get("' + route + '")').join("\n"), { "loops.spec.ts": source }, cwd => {
    const result = JSON.parse(report(cwd, "--json")).api;
    assert.deepEqual(result.paths, { covered: 4, total: paths.length });
    assert.deepEqual(result.routes, { covered: 1, total: paths.length });
    const credited = result.unresolved.filter((x: {method: string; candidates: string[]}) =>
      x.method === "ANY" && x.candidates.length === 1).map((x: {reference: string}) => x.reference);
    for (const route of ["/api/first/red", "/api/second/blue", "/api/builder/yes"]) {
      assert.ok(credited.includes(route), route);
    }
    for (const route of paths.filter(p => !["/api/first/red", "/api/second/blue", "/api/builder/yes", "/api/literal"].includes(p))) {
      assert.ok(!credited.includes(route), route);
    }
    assert.equal(spawnSync(process.execPath, [...args, "--min-api", "100"], { cwd, encoding: "utf8" }).status, 1);
  });
});

test("finite UI loop expansion keeps sibling, shadowed, mixed and non-code references separate", () => {
  const pages = ["first/red", "first/blue", "second/red", "second/blue", "outside/red",
    "shadow/red", "mixed/red", "comment/red", "string/red", "repeated/red/red", "known"];
  fixture("", {}, cwd => {
    for (const route of pages) {
      const dir = path.join(cwd, "Tesbo-Frontend/app", route);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "page.tsx"), "export default function Page() {}");
    }
    const ui = path.join(cwd, "e2e/ui");
    fs.mkdirSync(ui, { recursive: true });
    fs.writeFileSync(path.join(ui, "loops.spec.ts"), [
      'for (const color of ["red"]) { page.goto(\x60/first/${color}\x60); }',
      'for (const color of ["blue"]) { page.goto(\x60/second/${color}\x60); }',
      'page.goto(\x60/outside/${color}\x60);',
      'for (const color of ["red"]) { { const color = unknown; page.goto(\x60/shadow/${color}\x60); } }',
      'for (const color of ["red", unknown]) { page.goto(\x60/mixed/${color}\x60); }',
      '// for (const color of ["red"]) {}',
      'page.goto(\x60/comment/${color}\x60);',
      'const example = \x27for (const color of ["red"]) {}\x27;',
      'page.goto(\x60/string/${color}\x60);',
      'for (const color of ["red"]) { page.goto(\x60/repeated/${color}/${ color }\x60); }',
      'page.goto("/known");',
    ].join("\n"));
    const result = JSON.parse(report(cwd, "--json")).ui;
    assert.deepEqual(result.pages, { covered: 4, total: pages.length });
    const rows = Object.fromEntries(result.pageReferences.map((r: {route: string; files: string[]}) => [r.route, r.files]));
    for (const route of pages) {
      assert.deepEqual(rows["/" + route], ["first/red", "second/blue", "repeated/red/red", "known"].includes(route) ? ["ui/loops.spec.ts"] : [], route);
    }
    assert.equal(spawnSync(process.execPath, [...args, "--min-ui", "100"], { cwd, encoding: "utf8" }).status, 1);
  });
});
