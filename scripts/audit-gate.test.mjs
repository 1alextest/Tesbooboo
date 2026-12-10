import assert from "node:assert/strict";
import test from "node:test";
import {
  advisoriesFromAudit,
  auditFromProcessResult,
  evaluateAudit,
  exceptionsForScope,
  ghsaFromUrl,
  parseAuditJson
} from "./audit-gate.mjs";

const NOW = new Date("2026-11-17T12:00:00.000Z");

function auditFixture({ packageName = "picomatch", severity = "high", id = "GHSA-fc5q-39xc-vjpf" } = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      [packageName]: {
        name: packageName,
        severity,
        isDirect: false,
        via: [
          {
            source: 1113909,
            name: packageName,
            dependency: packageName,
            title: "picomatch vulnerable to ReDoS through single-branch repeated extglobs",
            url: `https://github.com/advisories/${id}`,
            severity,
            range: "<=4.0.7"
          },
          "dependency-cruiser"
        ],
        effects: ["dependency-cruiser"],
        range: "<=4.0.7",
        nodes: [`node_modules/${packageName}`],
        fixAvailable: false
      },
      "dependency-cruiser": {
        name: "dependency-cruiser",
        severity,
        isDirect: true,
        via: [packageName],
        effects: [],
        range: "*",
        nodes: ["node_modules/dependency-cruiser"],
        fixAvailable: false
      }
    },
    metadata: { vulnerabilities: { [severity]: 2 } }
  };
}

const exception = {
  id: "GHSA-fc5q-39xc-vjpf",
  package: "picomatch",
  reason: "no patched release; dev-only",
  expires: "2027-02-17"
};

test("reads GHSA ids from advisory urls", () => {
  assert.equal(ghsaFromUrl("https://github.com/advisories/GHSA-fc5q-39xc-vjpf"), "GHSA-fc5q-39xc-vjpf");
  assert.equal(ghsaFromUrl("https://github.com/advisories/GHSA-FC5Q-39XC-VJPF"), "GHSA-FC5Q-39XC-VJPF");
  assert.equal(ghsaFromUrl("https://example.com/not-an-advisory"), null);
  assert.equal(ghsaFromUrl(undefined), null);
});

test("counts an advisory once even when several packages reference it", () => {
  const advisories = advisoriesFromAudit(auditFixture());
  assert.equal(advisories.length, 1);
  assert.equal(advisories[0].package, "picomatch");
  assert.equal(advisories[0].severity, "high");
});

test("fails a high advisory with no exception", () => {
  const result = evaluateAudit({ audit: auditFixture(), exceptions: [], now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /GHSA-fc5q-39xc-vjpf/);
});

test("allows exactly the matching, unexpired exception and reports it", () => {
  const result = evaluateAudit({ audit: auditFixture(), exceptions: [exception], now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.allowed.length, 1);
  assert.match(result.warnings[0], /allowed until 2027-02-17/);
});

test("fails when the exception has expired", () => {
  const result = evaluateAudit({
    audit: auditFixture(),
    exceptions: [{ ...exception, expires: "2026-11-16" }],
    now: NOW
  });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /expired on 2026-11-16/);
});

test("fails a stale exception that no advisory matches", () => {
  const result = evaluateAudit({
    audit: auditFixture(),
    exceptions: [exception, { ...exception, id: "GHSA-aaaa-bbbb-cccc" }],
    now: NOW
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /stale exception GHSA-aaaa-bbbb-cccc/);
});

test("keeps failing a different advisory on the same package", () => {
  const result = evaluateAudit({
    audit: auditFixture({ id: "GHSA-zzzz-zzzz-zzzz" }),
    exceptions: [exception],
    now: NOW
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /GHSA-zzzz-zzzz-zzzz/);
});

test("does not fail on moderate or low advisories", () => {
  const result = evaluateAudit({
    audit: auditFixture({ packageName: "left-pad", severity: "moderate", id: "GHSA-low1-low2-low3" }),
    exceptions: [],
    now: NOW
  });
  assert.equal(result.ok, true);
  assert.equal(result.blocking.length, 0);
});

test("applies an exception only in the trees it names", () => {
  const scoped = { ...exception, scopes: ["root", "backend"] };
  assert.equal(exceptionsForScope([scoped], "root").length, 1);
  assert.equal(exceptionsForScope([scoped], "backend").length, 1);
  assert.equal(exceptionsForScope([scoped], "frontend").length, 0);
  const frontend = evaluateAudit({
    audit: auditFixture(),
    exceptions: exceptionsForScope([scoped], "frontend"),
    now: NOW
  });
  assert.equal(frontend.ok, false);
});

test("does not apply an exception that names no scopes", () => {
  assert.equal(exceptionsForScope([exception], "root").length, 0);
});

test("a malformed expiry is treated as expired rather than trusted", () => {
  const result = evaluateAudit({
    audit: auditFixture(),
    exceptions: [{ ...exception, expires: "November 2027" }],
    now: NOW
  });
  assert.equal(result.ok, false);
});

test("an audit that failed to run never reads as clean", () => {
  assert.throws(() => parseAuditJson('{"error":{"code":"ENOLOCK","summary":"This command requires an existing lockfile."}}'), /ENOLOCK|lockfile/);
  assert.throws(() => parseAuditJson("not json"), /did not produce JSON/);
  assert.throws(() => parseAuditJson('{"metadata":{}}'), /no vulnerabilities map/);
  assert.deepEqual(parseAuditJson('{"vulnerabilities":{}}').vulnerabilities, {});
});

test("unknown high advisory identity cannot be silently discarded", () => {
  const audit = auditFixture();
  audit.vulnerabilities.picomatch.via[0].url = "https://example.com/CVE-2026-1234";
  assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
});
test("missing critical advisory identity cannot be silently discarded", () => {
  const audit = auditFixture({severity: "critical"});
  delete audit.vulnerabilities.picomatch.via[0].url;
  assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
});
test("unresolved transitive reference fails closed", () => {
  const audit = auditFixture();
  delete audit.vulnerabilities.picomatch;
  assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
});
test("high aggregate without any via evidence fails closed", () => {
  const audit = auditFixture();
  audit.vulnerabilities.picomatch.via = [];
  assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
});
test("high aggregate with only moderate advisory evidence fails closed", () => {
  const audit = auditFixture();
  audit.vulnerabilities.picomatch.via[0].severity = "moderate";
  assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
});
test("duplicate advisory cannot downgrade the strongest severity", () => {
  for (const reverse of [false, true]) {
    const audit = auditFixture();
    const high = audit.vulnerabilities.picomatch.via[0];
    const entries = [high, {...high, severity: "low"}];
    if (reverse) entries.reverse();
    audit.vulnerabilities.picomatch.via = entries;
    assert.equal(evaluateAudit({audit, now: NOW}).ok, false);
  }
});
test("invalid vulnerability inventory cannot pass", () => {
  assert.throws(() => parseAuditJson('{"vulnerabilities":[]}'), /vulnerabilities map/);
});
test("high metadata cannot contradict an empty inventory", () => {
  assert.equal(evaluateAudit({audit: {vulnerabilities:{}, metadata:{vulnerabilities:{high:1}}}, now: NOW}).ok, false);
});
test("impossible calendar dates do not authorize exceptions", () => {
  for (const expires of ["2027-99-01", "2027-02-30"]) {
    assert.equal(evaluateAudit({audit:auditFixture(), exceptions:[{...exception, expires}], now: NOW}).ok, false);
  }
});
test("abnormal audit process termination cannot pass clean JSON", () => {
  for (const result of [{status:null,signal:"SIGTERM"},{status:2},{status:0,error:new Error("spawn failed")},{status:1}]) {
    assert.throws(() => auditFromProcessResult({...result,stdout:'{"vulnerabilities":{}}'}), /audit/);
  }
  assert.deepEqual(auditFromProcessResult({status:0,stdout:'{"vulnerabilities":{}}'}).vulnerabilities,{});
  assert.equal(auditFromProcessResult({status:1,stdout:JSON.stringify(auditFixture())}).vulnerabilities.picomatch.severity,"high");
});

test("a waived high advisory cannot explain a critical direct aggregate", () => {
  const audit = auditFixture();
  audit.vulnerabilities.picomatch.severity = "critical";
  audit.metadata.vulnerabilities = {high: 1, critical: 1};
  const result = evaluateAudit({audit, exceptions:[exception], now: NOW});
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /unexplained high\/critical vulnerability: picomatch/);
});
test("a waived high advisory cannot explain a critical transitive aggregate", () => {
  const audit = auditFixture();
  audit.vulnerabilities["dependency-cruiser"].severity = "critical";
  audit.metadata.vulnerabilities = {high: 1, critical: 1};
  const result = evaluateAudit({audit, exceptions:[exception], now: NOW});
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /unexplained high\/critical vulnerability: dependency-cruiser/);
});
test("a critical direct advisory can support a critical transitive aggregate with an exact exception", () => {
  const result = evaluateAudit({audit:auditFixture({severity:"critical"}), exceptions:[exception], now: NOW});
  assert.equal(result.ok, true);
  assert.equal(result.allowed.length, 1);
});
test("a reference cycle without recognized evidence does not authorize a critical aggregate", () => {
  const audit = {vulnerabilities:{a:{severity:"critical",via:["b"]},b:{severity:"critical",via:["a"]}}};
  const result = evaluateAudit({audit, now: NOW});
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 2);
});
test("deep transitive chains with valid evidence are iterative and retain exception semantics", () => {
  const audit = auditFixture({severity:"critical"});
  let previous = "dependency-cruiser";
  for (let i=0; i<12000; i++) {
    const name = "parent-" + i;
    audit.vulnerabilities[name] = {severity:"critical",via:[previous]};
    previous = name;
  }
  audit.metadata.vulnerabilities = {critical:12002};
  const result = evaluateAudit({audit, exceptions:[exception], now: NOW});
  assert.equal(result.ok, true);
  assert.equal(result.allowed.length, 1);
});

test("duplicate raw JSON keys cannot overwrite blocking audit evidence", () => {
  for (const stdout of [
    '{"vulnerabilities":{"p":{"severity":"high","via":[]}},"vulnerabilities":{}}',
    '{"vulnerabilities":{"p":{"severity":"high","via":[]},"p":{"severity":"low","via":[]}}}',
    '{"vulnerabilities":{"p":{"severity":"critical","severity":"low","via":[]}}}',
    '{"vulnerabilities":{"p":{"severity":"high","via":[]}},"vulnerabilit\\u0069es":{}}',
    '{"vulnerabilities":{},"metadata":{"vulnerabilities":{"high":1,"high":0}}}',
    '{"vulnerabilities":{},"metadata":{"items":[{"x":1,"x":2}]}}'
  ]) {
    assert.throws(() => auditFromProcessResult({status:0, stdout}), /duplicate object keys/);
  }
});

test("unique keys in distinct objects and key-like string content are accepted", () => {
  for (const stdout of [
    '{"vulnerabilities":{},"metadata":{"vulnerabilities":{"high":0,"critical":0}}}',
    '{"vulnerabilities":{"a":{"severity":"low","via":[]},"b":{"severity":"low","via":[]}}}',
    '{"vulnerabilities":{},"note":"literal \\"vulnerabilities\\": {} and brackets [ ]"}',
    '{"vulnerabilities":{},"metadata":{"items":[{"x":1},{"x":2}],"escaped\\u0020key":3}}'
  ]) {
    assert.equal(evaluateAudit({audit:auditFromProcessResult({status:0,stdout}),now:NOW}).ok,true);
  }
});
