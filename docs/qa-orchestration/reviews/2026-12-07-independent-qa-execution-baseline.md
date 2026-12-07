# Independent QA execution baseline — 2026-12-07

## Scope and evidence boundary
Independent QA execution, read-only against the owner-designated production URL (no application writes), isolated pure-function execution using retrieved repository source. Repository development commit `3b9ae59f6c46b9598fe3eff04297a349814ac378`; deployed build and authenticated role unknown. This is a run-specific review receipt in the existing QA orchestration review family, not a new product ledger, native test result or approval. No native records or case IDs invented. No screenshot available. Existing [E2E inventory](../../e2e-coverage-waves.md), [suite instructions](../../../e2e/README.md), [canonical principles](../../../AGENTS.md) and [operational mandates](../../../CLAUDE.md) remain authoritative. Existing native IDs and requirements must be reconciled using authenticated access; source references alone are not coverage.

## Attempted operational baseline
| Check | Expected | Actual | Disposition |
| --- | --- | --- | --- |
| Anonymous dashboard navigation at https://tesbooboo-production.up.railway.app/projects/TESBOPROJECT/dashboard | Reach login gate without protected data | Browser Use insufficient credits, no browser run; Skyvern session creation HTTP 402, no browser; web reader inaccessible | Blocked |
| HTTP reachability | Receive an HTTP response from target | curl -IL --max-time 12 returned code 6, DNS could not resolve host in executor; no HTTP response | Blocked |
| Authenticated /api/auth/me and unauthenticated 401 control | Correct test identity and 401 when anonymous | Existing auth.spec.ts references TES-TC-24/25, no verified reachable API target or authorized identity in executor | Not executed |
| Authenticated UI, MCP, native ingestion | Authorized scoped read/execution/result readback | No verified session or native MCP connection, no isolated test target | Not executed |

Browser and DNS faults are execution prerequisites, not evidence of a Tesbo outage or authorization vulnerability. Do not run global setup blindly against production: existing suite can provision accounts/workspaces and perform writes. No password guessing, production fixtures, load or DB access.

## Executed SDK case attribution controls
Source: [tag.ts at exact head](../../../sdk/playwright-reporter/src/tag.ts) (blob `2b1ba894bcc0aecd58820886f1be1150499099f4`, 4380 characters). Existing [tag.test.ts](../../../sdk/playwright-reporter/src/tag.test.ts) covers normal tags, malformed unquoted/empty tags, conflicting IDs, annotation fallback and precedence; it does not cover mismatched quote pairs. No open non-release PR touched tag.ts/tag.test.ts at reconciliation; #406 owns evidence upload retry and touches distinct files. Existing SDK owner remains responsible for parser fix. Test type: unit/negative/contract, evidence-attribution integrity. No native run, installed SDK, Node test runner, or real Playwright collection executed.

Method: fetch exact source by commit, erase only the TaggedTest interface, two function type signatures, and Set<string> type argument; evaluate the original function bodies and regex in isolated V8; compare caseId and Boolean(malformed) against independently selected controls. No transport mocks needed. Existing positive and negative behavior is retained in the oracle, including documented tag precedence over annotation. Results:

| Control | Expected case / malformed | Observed | Verdict |
| --- | --- | --- | --- |
| Valid double quotes | TES-1 / false | same | Pass |
| Valid single quotes and spaces | LOGIN_01 / false | same | Pass |
| tesboTag round trip | abc123 / false | same | Pass |
| Unrelated tag | null / false | same | Pass |
| Lookalike prefix | null / false | same | Pass |
| Unquoted | null / true | same | Pass |
| Empty | null / true | same | Pass |
| Two different IDs | null / true | same | Pass |
| Repeated same ID | TES-1 / false | same | Pass |
| Annotation fallback | TES-2 / false | same | Pass |
| Tag precedence | TES-1 / false | same | Pass |
| Double-open single-close | null / true | TES-1 / false | Fail |
| Single-open double-close | null / true | TES-1 / false | Fail |
| Unclosed quote | null / true | same | Pass |

14 controls: 12 passed, 2 failed; the two failures share one mechanism, not two independent defects. The documented marker accepts single or double quoted forms; the regex independently matches opening and closing quote characters without requiring agreement. Observed parser behavior reproducible with both directions. Potential impact: mistyped marker silently accepted as case attribution if case resolves. Real downstream admission and production impact unverified. Proposed severity low (data attribution correctness, no evidence of actual misattribution). Development handoff: review intended syntax and add these controls at existing tag.test.ts owner with parser correction, then run SDK tests and relevant reporter/ingestion controls. No intentional failing CI test added alone and no product fix made by QA.

Reproduction candidate (not committed as executable test; use existing unit suite):
```ts
for (const marker of [`@tesbo.testId("TES-1')`, `@tesbo.testId('TES-1")`]) {
  const result = extractCaseId([marker], []);
  assert.equal(result.caseId, null);
  assert.match(result.malformed ?? "", /could not be read/);
}
```

## Continuation / coverage
- Confirmed only parser boundary; no requirement coverage denominator established. Historical source inventory counts are not current execution coverage. Independent operational acceptance remains outstanding.
- Auth/RBAC, isolation, projects, cases, requirements, cycles, defects, Zyra, skills, knowledge, graph, manuals/policies and dashboards: live functionality unverified. MCP/ingestion: parser subset only; actual ingestion unverified.
- Next: secure authorized isolated QA target and role accounts, browser executor access, native MCP project-scoped read/write as appropriate, reporter configuration through trusted secret injection, known build ID. Then execute existing anonymous and authenticated controls and native receipt roundtrip before expanding.
- Reuse AGENTS principles 7/9/10: syntactic rejection at the attribution boundary, valid neighboring controls, distinguish observed execution from application verdict. No new Skill or activation.
- PR queue at observation: #406, #240, #191, #155. No claim of their independent qualification or CI recovery. No protected merge/deploy, DB mutation, or native synchronization. Independent full-team review not performed.
