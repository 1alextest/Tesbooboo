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


## Independent QA cycle 002 — 2026-12-07, 08:53 Jamaica (run context)
### Parser fix candidate retest (#408)
Development remains `3b9ae59f6c46b9598fe3eff04297a349814ac378`; #408 exact candidate `375b874a64718bfa8d551c5a810d7dc09f0e8b61`, parser blob `9b966f0067da57a74bfac9d381ee176890108b54`. #408 owns product fix and regression tests; #406 transport replay, #407 independent QA evidence; #191/#240 infrastructure, #155 release. No competing implementation edits. Independently executed 84 controls on each revision (168 executions), exact source retrieved and only TS type annotations/interface erased. Oracle built from marker grammar and expected attribution, not the implementation regex:
- Cartesian product of two opening and two closing quote types, four IDs (TES-1, local.case_42, Ω-9, A/B:3) and two whitespace variants (empty, space+tab on both sides): 32 controls, 16 valid / 16 mismatched.
- For each mismatched marker, add valid OTHER tag on either side (32 controls), and valid OTHER annotation fallback (16).
- Four controls: valid conflicting IDs, identical duplicate, unrelated prefix, annotation-only with whitespace.
- Base: **20/84 pass, 64/84 fail**; candidate: **84/84 pass**. All 64 expanded negative failures resolve in candidate. The 20 unaffected controls remain passing. Same root cause as cycle 001, not 64 defects. Candidate parser independently retested, not full SDK or native acceptance; pending exact-head CI and deployed integration. No claim of merged/deployed fix.

### New scheduler temporal-boundary finding (QA-002 candidate reference only)
Source [local-time.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/Tesbo-Backend-Nest/src/schedules/local-time.ts), blob `6eb390b4c9f36022810c2669cb2d92e314d5826a`; existing test owner [schedules.service.spec.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/Tesbo-Backend-Nest/src/schedules/schedules.service.spec.ts), blob `73de7e45db2c99dd044aef7880d230f828d24c42`. Historical #142 introduced the behavior. Existing tests cover New York DST and Tokyo normal time; issue/PR searches for local-time/DST, fall back/schedule and Lord Howe found no matching issue or open fix. GitHub issue creation attempted, returned HTTP 410 (issues disabled); retain finding here and hand off in #407 conversation instead. No native case ID fabricated.

Expected per source contract: first matching instant for an ambiguous wall time, once per local day; if first instant already passed, advance to next allowed day. Execute exact function in isolated V8 with only type erasure. Independent oracle enumerates UTC minutes starting 36h before reference and up to 9d after, formats via Intl in target zone, retains first match per local calendar date before checking strict future and weekday. Same runtime timezone database, different algorithm. Test type: unit/temporal boundary/contract. All timestamps UTC; all daily unless marked weekly.

| Zone / time | From | Expected | Actual | Result |
|---|---|---|---|---|
| New York 01:30 | 2026-11-01 00:00 | 2026-11-01 05:30 | same | Pass |
| New York 01:30 after first | 2026-11-01 05:45 | 2026-11-02 06:30 | same | Pass |
| Berlin 02:30 | 2026-10-24 22:00 | 2026-10-25 00:30 | 2026-10-25 01:30 | Fail |
| Berlin 02:30 after first | 2026-10-25 00:45 | 2026-10-26 01:30 | 2026-10-25 01:30 | Fail |
| London 01:30 | 2026-10-25 00:00 | 2026-10-25 00:30 | 2026-10-25 01:30 | Fail |
| Lord Howe 01:45 | 2026-04-04 12:00 | 2026-04-04 14:45 | 2026-04-04 15:15 | Fail |
| Sydney 02:30 | 2026-04-04 12:00 | 2026-04-04 15:30 | 2026-04-04 16:30 | Fail |
| Berlin 02:30 spring gap | 2026-03-28 22:00 | 2026-03-30 00:30 | same | Pass |
| New York 02:30 spring gap | 2026-03-08 00:00 | 2026-03-09 06:30 | same | Pass |
| Jamaica 09:00 | 2026-12-07 12:00 | 2026-12-07 14:00 | same | Pass |
| Kathmandu 09:00 | 2026-12-07 00:00 | 2026-12-07 03:15 | same | Pass |
| Berlin 02:30 weekly Sunday gap | 2026-03-28 22:00 | 2026-04-05 00:30 | same | Pass |

**7/12 pass, 5/12 fail**, one mechanism. Proposed severity Medium: wrong occurrence can be one hour or 30 minutes late, or same-day second occurrence returned after first passed. Actual worker double dispatch/deployment impact not demonstrated. Development to correct existing local-time owner, add regression cases in existing suite; independent QA to retest. Do not introduce a new scheduler or change the documented policy. Transferable refinement to existing boundary/oracle principles: sample timezone transition shapes, offsets and before/between/after positions, not just representative zones; local calendar validity and occurrence order are distinct. No new skill activation.

### Operational and coverage status
Authenticated connected browser attempted: originating browser context required; no interactive execution this cycle. Earlier cloud/DNS blocks remain historical, not reverified in this cycle. No verified isolated QA URL, role credentials, MCP session or native evidence readback; no production writes, no hosted workflow dispatch, no deployment/merge. Live module verification and native requirement coverage denominator remain unknown; no independent multi-team review. Next: retest scheduler correction when available, qualify SDK candidate through real installed SDK/ingestion, pursue authorized QA environment and live browser/MCP access. Keep roadmap design detour separate from the main operational QA programme. Cycle counts: 180 isolated executions (168 parser comparative + 12 scheduler), 111 pass/69 fail across both versions; base failures are intentional comparison, not candidate failures. Distinct controls 96; do not treat aggregate as application pass rate.

## Independent QA cycle 003 — 2026-12-07, 09:55 Jamaica
### SDK evidence replay candidate (#406)
Development head unchanged `3b9ae59f6c46b9598fe3eff04297a349814ac378`; candidate `ee348a66e369dd7ab1fad5dd23c6576fb06e84e4`. Live open PRs #409/#408/#407/#406/#240/#191/#155; no scheduler correction identified in this queue. #406 already owns transport replay and redirect fixes; existing client and index.test.ts plus reporter test-support own regression coverage. Assurance Watch reports terminal success on this candidate (PR comment 7483599524); that is separate from independent execution. No competing fix or duplicate test PR.

Executed comparative source-level contract controls on [client.ts base](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/sdk/playwright-reporter/src/client.ts) (blob 6b9101b050f0485aa20d494a80c8bd7073075f6f) and [candidate](https://github.com/1alextest/Tesbooboo/blob/ee348a66e369dd7ab1fad5dd23c6576fb06e84e4/sdk/playwright-reporter/src/client.ts) (blob 4cbf6876c7f1adcee2608e427203eb33521f8804). Retrieved actual request/readError/uploadEvidence/isRecord bodies and retry statuses, erased TS types, evaluated in isolated V8 with synthetic client settings (retries 3), mocked fetch, FormData/Blob, AbortController and timers. First harness attempt failed on unerased generic call before a verdict; corrected harness and excluded that attempt. This is a simulated transport unit contract, not a real HTTP loopback, installed reporter, database, deployment or native receipt.

Steps: submit two synthetic files to a fresh client, return specified first response or exception, model an admitted batch separately from response, permit a subsequent successful response if SDK replays; inspect dispatch count, modeled admissions, return verdict, failure count and log count. Redirect fixture simulates Fetch follow: 307/308 repeat POST, 301/302/303 substitute successful follow-up; manual mode returns original status. Oracle: one dispatch, no automatic replay of uncertain write, uncertainty result and one failure/log; valid full-count or explicit zero quota ack succeeds; malformed ack or denial fails once. No network side effects.

| Control | Base | Candidate | Candidate actual |
| --- | --- | --- | --- |
| 408, 425, 500, 502, 503, 504 (6) | 0/6 | 6/6 | One dispatch, one modeled admission, failure with original status |
| 429 before admission | Fail | Pass | One dispatch, zero admissions, failure 429 |
| 301, 302, 303 (3) | 0/3 | 3/3 | One dispatch, no modeled follow, original status |
| 307, 308 (2) | 0/2 | 2/2 | One dispatch, one modeled admission, original status |
| Lost response, AbortError (2) | 0/2 | 2/2 | One dispatch, failure status null |
| Full count, explicit quota (2) | 2/2 | 2/2 | Success, no failure logs |
| Short, extra, missing skipped, null ack (4) | 4/4 | 4/4 | Failure, no replay |
| 403 denial | Pass | Pass | Failure status 403, zero admissions |

42 comparative executions, 21 distinct controls: base 7/21 pass, candidate 21/21 pass. Base uncertain scenarios return success after simulated second dispatch/follow; ten modeled duplicate admissions (6 retryable statuses excluding 429, 2 POST redirects, 2 exceptions). This is the known #406 mechanism, not a new defect or proof of native duplication. Candidate independently satisfies bounded simulated controls; real redirect/timeout behavior, native persistence and release acceptance not independently established here. Additional cases extend existing tests' mechanism (408/425/502/504 and 301/302), not a separate suite or skill. Existing principles: non-idempotent side-effect admission and acknowledgement are different facts; verify both and preserve valid neighbors.

### Access and continuation
Connected browser still requires originating context; Browser Use reports insufficient credits; curl read-only HEAD failed DNS (exit 6), no HTTP response. No authenticated role, isolated target, native MCP or deployed build verified. No writes to production, merges, deployments or skill activation. No new native case IDs, independent full-team review, or requirement coverage claims. Native sync gap remains. Next: independent real SDK/loopback and native ingestion when authorized access exists; scheduler correction retest when available; #409 closure authority candidate and broader RBAC/functional baseline. Cumulative comparative/isolated executions 236 (previous 194 + 42); two earlier QA-discovered mechanisms, one additional existing candidate independently bounded-retested (#406); no deployed fixes verified. Do not use aggregate pass rate as application coverage.


## Independent QA cycle 004 — 2026-12-07, 10:51–10:55 Jamaica
### Measurement integrity: route coverage attribution
Exact development basis `3b9ae59f6c46b9598fe3eff04297a349814ac378` (read back from #409 base); [coverage-report.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/e2e/scripts/coverage-report.ts) blob `61ec4118e82ab28e4348d96e62eb3efb340557a0`. Existing owners: e2e/scripts/coverage-report.ts, docs/e2e-coverage-waves.md, e2e/README.md. AGENTS.md and CLAUDE.md read at basis. The tracker explicitly warns that a coverage counter needs its own tests and that route references are not execution evidence. README November 25 snapshot is historical. Open queue #411/#410/#409/#408/#407/#406/#240/#191/#155; #409 owns closure authority, #410 decision guidance, #411 roadmap spec, none identified as coverage-report fix. Search for coverage-report and method PRs returned no matching focused open fix. Two likely co-located test filenames returned 404; complete test inventory not available, so no claim that no other test exists. GitHub issues previously disabled; use this existing QA record and handoff, not a new registry.

Method: independently execute exact retrieved coveredRoutePatterns and main bodies in isolated V8, erasing TypeScript signatures, generic type arguments and non-null assertions only. For main JSON output inject synthetic declaration and reference inventories matching RouteDecl/PathReference, empty UI inventory, explicit JSON args and capture console output. No network, real filesystem scan, Playwright test execution, native case lookup or live coverage measurement. Test types: unit, negative, measurement/data integrity, metamorphic (declaration-order permutation). Oracle: count only attributable references; unresolved variable with no normalized parameter route or verified concrete value must not credit a specific literal route. Method-plus-path count must distinguish explicit verbs; path count remains separate. Source currently intentionally chooses path-only attribution to avoid pessimism on ANY; this is an output-contract/measurement gap, not proof that application routes fail.

| Fixture (synthetic) | Expected | Actual |
| --- | --- | --- |
| /api/projects/current against parameter and literal, both orders (2) | literal only | pass (2) |
| /api/projects/abc against /api/projects/:x | parameter | pass |
| /api/projects/other against /api/projects/current | no credit | pass |
| /api/projects/:x against parameter and literal | parameter only | pass |
| /api/projects/abc/details against /api/projects/:x | no credit | pass |
| /api/providers/:x against literal jira and linear, both orders (2) | no attributable literal | first declared literal credited; changes when order reversed (2 fail) |
| /api/providers/:x against jira only | no attributable literal | jira credited (fail) |
| /api/projects/:x/:x against /api/projects/:x/settings | no attributable literal | settings credited (fail) |
| GET-only references; GET and POST declared at /api/records | 1 method/2; 1 path/1 | 2/2 methods, 1/1 path; empty uncovered list (fail) |
| POST-only same declarations | 1 method/2 | 2/2 (fail) |
| GET and POST same declarations | 2 methods/2 | 2/2 (pass) |
| DELETE-only same declarations | 0 method/2 | 2/2 (fail) |

15 executed controls: 7 pass, 8 fail; two measurement mechanisms, not eight product defects. For the method cases injected hits = Map([["/api/records", {methods: new Set(verbs), files: new Set(["fixture.spec.ts"])}]]), declared routes = [{route:"/api/records",method:"GET",area:"records"},{route:"/api/records",method:"POST",area:"records"}]. The actual JSON reports api.routes.covered=2 and uncovered=[] for all four. Reproduction for ambiguity: call coveredRoutePatterns(["/api/providers/jira","/api/providers/linear"], ["/api/providers/:x"]), then reverse declaration order. Both iterations falsely credit a different literal without an observed concrete argument. This is not a measurement of current real route inflation. Proposed priority Medium for QA reporting integrity, not a production incident. Handoff: reconcile existing measurement contract and existing tests; distinguish exact attribution, uncertain reference and true assertion/execution coverage; keep the path-only threshold policy unless separately authorized to change it. Add positive/negative/permutation fixtures at the existing measurement owner and rerun whole inventory; report exact before/after denominators, unresolved references and limitations. Do not silently treat ANY as verified method coverage, or fix by counting all wildcard matches. No product fix, new test project or approval from QA. Refine existing AGENTS evidence/boundary principles and tracker measurement lesson: test the measurement itself with deliberately incomplete observations and metamorphic inputs that should not change attribution; distinguish a permissive discovery lead from a confirmed metric. No skill activation.

### Operational access and continuity
This cycle Browser Use returned insufficient_credits; Skyvern session creation HTTP 402 requires payment card; web reader inaccessible; read-only curl HEAD returned exit 6 (DNS failure) at 15:51:11 UTC; Git clone reachability also failed DNS. No browser session, target HTTP response, screenshots, authorized identity or deployed build. No production verdict, POM/HTTP/native execution, authenticated native reconciliation, isolated DB run, hosted dispatch, merges or writes to real data. Existing locator ledger not independently reconciled due access/inventory limitations. #408 prior isolated candidate retest is unchanged; Assurance Watch reported 204 SDK + 3 installed consumer tests from hosted job, not independently executed this cycle. #406 previous retest unchanged; scheduler defect still pending. #409 authority closure candidate remains independent retest target; prioritize real isolated auth/RBAC/closure races over simulated authority claims once access exists. Cumulative isolated/comparative controls 251 (236 previous + 15); no current requirement/execution denominator, AI reasoning score, or production pass rate. Native sync gap remains. No full-team independent review claimed.


## Independent QA cycle 005 — 2026-12-07, 11:17 Jamaica (request context)
### Automation close authority candidate (#409)
Open PR queue reconciled: #411 roadmap, #410 skill, #409 closure authority (Development), #408 SDK parser, #407 QA evidence, #406 SDK replay, #240/#191 CI, #155 release. No scheduler correction found by focused open PR search; no coverage fix identified in queue. Existing cycle 004 owners and principles remain applicable. Base 3b9ae59f6c46b9598fe3eff04297a349814ac378, candidate 6f4f19a03bba0085f082b99a2aec5a53c6b759ed; automation.service.ts blobs 7c53b0497e0e2f0d464ce497cc4bbe3c123cf51f and 1173b07a0006f8b87d67e18ea140176e5e200c7c. Candidate patch includes existing unit/DB/API regression suites; no competing product edits or duplicate suite.

Method: retrieve exact closeRun and requireEvidenceAuthority methods from both refs, erase TS parameter types, generic query type and non-null assertion, execute in isolated V8 with synthetic transaction, SQL lock/update, access/authority, exact-token, result count, summary, actor and audit doubles. Cartesian product of open/closed × human_session/api_token/oauth/missing × live/lost simulated authority, 16 controls each revision. Initial access admitted in double, current authority state independently controlled; token double checks exact token ID "old". Base lacks principal parameter, so invoke its original service signature; unsupported/missing-principal cases characterize defense in depth only, not reachable HTTP exploit. Not actual concurrent PostgreSQL lock/revocation, guard, token validation, runSummary SQL or API test. Oracle: only live human or write token may close/replay; fresh closure exactly one update/audit/summary, replay no update/audit and one summary; denied requests no update, summary or audit. Candidate permitted summary called with transaction runner before transaction ends (four allowed controls). All denied candidate calls return ForbiddenException; lock trace precedes current authority, exact token check follows authority for API token. Unsupported/missing principal rejected before admission. Base permitted every simulated request, including six denied open fixtures (one update, audit and summary each) and six denied closed fixtures (summary only). Base 4/16, candidate 16/16; 32 comparative executions, 12 baseline failures and zero candidate failures. OAuth/missing rows include redundant live/lost variants intentionally for complete matrix, not distinct mechanisms. Candidate retest bounded, not approved/deployed. Reuse existing evidence-boundary principle: revalidate both mutation and sensitive replay disclosure after contention, independently assert side effects and supported positive neighbors. No new skill or activation.

### Access, ledger and next risk
Browser Use retried: insufficient_credits (no browser run); direct curl HEAD exit 6 DNS resolution failed (no HTTP response). Container has Node but no psql executable; no verified isolated DB target, authenticated role, deployed build or native MCP. No production writes, real DB test, hosted workflow dispatch, native synchronization, protected merges/deploys or full-team review. Locator ledger and native requirements/case/defect reconciliation remain blocked. Cumulative isolated/comparative executions 283 (251 + 32), not requirement coverage or an application pass rate. Earlier parser/SDK replay candidates remain bounded verified, scheduler and coverage findings awaiting correction, no new defect claimed in this run. Next priority: actual PostgreSQL lock-wait and token revocation, authorized browser RBAC/isolation, scheduler/coverage retests when candidates exist. Assurance Watch owns CI; Development owns #409 product change.


## Independent QA cycle 006 — 2026-12-07, 11:59 Jamaica
### Automation read authority and result projection (adjacent regression)
Reconciled prior #407 evidence, AGENTS.md, CLAUDE.md, exact #409 base/head (unchanged), and open queue #411/#410/#409/#408/#407/#406/#240/#191/#155. No scheduler/measurement correction identified in queue. #409 owns closure, not GET; existing automation.spec.ts (blob e6fbb95800ae4ff2e90dd2b9d99c78c707f0ca14) covers AUT-01 revoked/successor, AUT-52 read-only, AUT-53 isolation, AUT-70 soft-deletion; native case references TES-TC-1145/1146 already exist, not asserted as executed. Existing api-token.service.spec.ts blob c8dba5a9f206fafb5eea891390789ada9071fec1 and existing authority owners reused. Default-branch code searches for helper names/CL-D1/locator ledger returned no matches; this is not proof of absence. No duplicate suite or product change.

Source at development basis 3b9ae59f6c46b9598fe3eff04297a349814ac378: [automation.service.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/Tesbo-Backend-Nest/src/automation/automation.service.ts) blob 7c53b0497e0e2f0d464ce497cc4bbe3c123cf51f; [api-token.service.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/Tesbo-Backend-Nest/src/auth/api-token.service.ts) blob 7f4ca0fe2b7fcc489eb9f9c1b18a356b06fa862e. Execute retrieved getRun, formatRunSummary, countsFromRow and real shared read-token helper including stored scope parser and SQL generation predicate; only TS types/export modifiers erased and method wrapped for evaluation. V8 synthetic transaction, project authority, actor/UUID validation and database query doubles. Unlike cycle 005's token authority stub, this exercises the actual scoped-token function. SQL predicates/parameters and ordering inspected at dispatch; synthetic database independently models token row selection and run presence, not SQL execution, row locking or native enforcement. Positive fixture has one passed and one failed result, distinct case IDs, one attachment and a null evidence field; empty fixture has no execution ID and zero counts. No real data or credentials.

| Control group | Expected | Actual |
| --- | --- | --- |
| read, read+write, duplicate read scope (3) | allowed; results and evidence projected | 3 pass |
| write-only, empty, null, capitalized Read (4) | forbidden; no capture | 4 pass |
| persisted read,unknown (1) | read allowed under existing literal-scope ingress compatibility; no new scope granted | 1 pass |
| human current/lost authority (2) | current allowed, lost forbidden | 2 pass |
| token current project authority lost (1) | forbidden before token lookup/capture | 1 pass |
| revoked/missing row, foreign project, foreign issuer, stale generation (4) | forbidden, no capture | 4 pass |
| missing token ID, missing principal, OAuth principal (3) | forbidden, no capture | 3 pass |
| invalid run ID; absent/foreign/deleted run represented by empty SQL result (2) | not found | 2 pass |
| empty execution inventory (1) | zero count, empty results | 1 pass |

21/21 pass; 6 authorized reads, 13 forbidden and 2 not found. Every authorized nonempty fixture had correct two-result/one-attachment projection and normalized numeric total; all forbidden fixtures performed zero capture queries. Verified generated token query takes exact token/project/user parameters, includes generation conditions and FOR SHARE OF t; capture SQL takes run/project and includes live project scope; both dispatch inside transaction. No assertion that PostgreSQL enforces these predicates or concurrency in production. Persisted mixed unknown/read scope treated as compatibility per current ingress; this is a characterization control, not authorization to issue malformed scopes or resolve CL-D1. No new defect identified. Distill/reuse boundary principle: validate the shared authorization owner in composition with its caller; positive data projection and denial/no-disclosure assertions are complementary. Existing test owners suffice; no skill activation.

### Access and continuity
At 16:59:16 UTC read-only curl HEAD returned exit 6 DNS failure; connected browser required originating browser context. Prior Browser Use insufficient credits and Skyvern payment gate not retried because no evidence changed; no fresh cloud run. Node v22.16.0 available, psql not found; repo mandate prohibits local Postgres and no verified disposable hosted target. No authenticated identity/build/MCP or native locator/requirements/defect readback; no production verdict, actual SQL/HTTP/Playwright execution or full-team review. Cumulative isolated/comparative execution count 304 (283 + 21); requirement coverage and AI reasoning accuracy not measured. No product fixes, protected merge/deploy, hosted dispatch or real data write. Next: independently retest actual candidate changes rather than repeat same controls, real read/close DB authority when permitted, then graph semantic inference and governed artifact read boundaries; scheduler/coverage corrections still outstanding. Preserve exact evidence and distinction between service-level authorization control and true cross-project isolation.


## Independent QA cycle 007 — 2026-12-07, 12:36 Jamaica (request context)
### Semantic discovery classifier and necessary-premise requalification
Open PR queue independently retrieved: #411/#410/#409/#408/#407/#406/#240/#191/#155, unchanged from cycle 006; no scheduler or coverage correction identified in that queue. Semantic PRs #404 (native composition), #354 (candidate review), #374/#394 (offline correction evaluation) closed/merged; existing DISC-04/05, FR-118/119/124 and T-426/457/458 owners and acceptance limits retained. No competing semantic implementation or duplicate evaluator. Reconciled existing qa-semantic-candidate.spec.ts coverage and prior evidence; default-branch code search returned no semantic relationship matches, not absence proof. Development basis from #409 base 3b9ae59f6c46b9598fe3eff04297a349814ac378; exact [qa-semantic-candidate.ts](https://github.com/1alextest/Tesbooboo/blob/3b9ae59f6c46b9598fe3eff04297a349814ac378/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-candidate.ts) blob 5a6a50083abb659f652398665521c33fb2b7589a.

Method: retrieve exact module, remove TypeScript type declarations, annotations, generic types, imports/export modifiers; run actual reviewSemanticPair, reviewSemanticClaims, semanticCandidateDigest, semanticCandidateNominationKey, recheckSemanticPair and diagnoseSemanticPairReliance in isolated V8. Substitute createHash with request-local map assigning a unique 64-character hexadecimal identity to each exact string passed with utf16le encoding (not SHA-256, not a crypto test). Synthetic invoice archival subject, distinct source IDs/origins, explicitly supplied interpretation hypotheses; no native/AI extraction. Independent explicit 6x6 expected conflict classification table and positive/negative contracts; not a frozen or blinded semantic-truth study. Test tags: unit, semantic contract, negative, provenance, metamorphic, state/data integrity. Tests execute classifier logic, not native reader, DB, UI, full suite or actual inference consumers.

| Control group | Expected | Actual |
| --- | --- | --- |
| Ordered source-kind pairs, same/opposing effects (6×6×2 = 72) | same effects possible relationship; opposing normative/normative obligation, normative/manual guidance, normative/implementation behavior, normative/test_case expectation, other interpretation conflict; no execution/coverage/authority assertions and distinct origins unverified | 72 pass |
| Partial/unknown view, foreign scope, shared origin, mismatched condition, stale version, invented quote, unsupported claim field, missing/duplicate source (10) | reason-specific unavailable with no source output | 10 pass |
| Different actor/action/target (3) | no comparable pair | 3 pass |
| Four-claim batch permutations (3) | six pair dispositions, one candidate, two unresolved conditions, three noncomparable; no authority | 3 pass |
| Late invented quote, duplicate interpretation (different rationale), late stale version (3) | entire batch unavailable, no partial candidates | 3 pass |
| Exact evidence, changed uncited tail, missing source, changed frontier revision, changed scope, changed origin (6) | respectively current, necessary-source requalification, unavailable, broader-capture requalification, unavailable, necessary-source requalification | 6 pass |
| Modified historical rationale, missing trusted digest, reverse pair (3) | reject historical changes/missing trusted digest; same unordered nomination key but distinct ordered receipt identity | 3 pass |

100/100 controls passed. 72 classification controls cover ordered combinations, not 72 distinct business features. No defect identified in these controls. Digest substitution preserves tested identity distinctions, but cannot validate actual SHA-256, UTF-16LE serialization interoperability, digest collisions or receipt authenticity. Explicit hypotheses supplied by fixture mean no natural-language reasoning accuracy or semantic truth measured. Broader frontier change control changes the revision; no claim that native capture detects every change. Transferable refinement: separate candidate classification, source identity, evidence sufficiency and authorization; verify all ordered source-role combinations and ensure unknown/invalid evidence cannot become positive assertions. Preserve existing candidate/scorecard/skills owners; no new skill or activation.

### Continuity and limitations
Cumulative isolated/comparative executions 404 (304 + 100); no requirement coverage, native acceptance or AI score inferred. Prior browser credit/payment and DNS blocks remain historical; no browser/HTTP/DB run this cycle and no newly verified access or build/role. Native requirements, locator ledger, cases, defects and MCP synchronization still unavailable. No product changes, protected merge/deploy, real data writes or full-team review claimed. Next: exercise existing correction-propagation scorecard independently against consumer-level paired and missing observations; actual native source reader/consumer/counterevidence propagation and governed artifact access remain unverified; scheduler and coverage correction retests when available.


## Independent QA cycle 008 — 2026-12-07, 12:59–13:00 Jamaica
### Coverage measurement correction retest — #412 (FR-124/T-461)
Reconciled prior cycle 004 and 007 evidence, open queue #412/#411/#410/#409/#408/#407/#406/#240/#191/#155, #412 body/diff/test owner and Assurance Watch comment 7490919327. #412 Semantic Development owns this correction and existing coverage-report.test.ts; no competing test or implementation PR. Scheduler correction not identified in retrieved queue. Exact base 3b9ae59f6c46b9598fe3eff04297a349814ac378 (coverage-report.ts blob 61ec4118e82ab28e4348d96e62eb3efb340557a0); candidate 7c21bc747dec122ae3880e45e54a97f4f86b29fe (blob ef86506402b17b4c3124aa4be02e351a09856283). Existing corrected static metric interpretation and unchanged path/page thresholds respected. Priority changed from planned correction-propagation scorecard to fresh candidate retest; scorecard retrieved but not executed.

Method A: execute exact original coveredRoutePatterns and candidate resolveApiReference/collectApiReferenceEvidence functions in isolated V8 with only TypeScript signatures, type arguments, assertions removed. For base, project credited method/path pairs from original main filtering by returned path set; candidate take routeFiles keys. Supply independently specified normalized route declarations and method-to-file hits. Compare exact sorted credited identities, not just counts. This exercises resolver/collector, not scanner, CLI, thresholds or repository-wide reference counts. Twenty fixtures on each revision:
| Fixture | Base | Candidate |
| --- | --- | --- |
| Concrete literal vs parameter in both orders, concrete parameter, different literal, exact parameter pattern, different length (6) | 6 pass | 6 pass |
| Unknown literal siblings in both orders, unknown single literal, unknown tail before literal (4) | 0 pass | 4 pass |
| GET only, POST only, both, DELETE only, ANY with GET/POST same path (5) | 1 pass | 5 pass |
| Equally specific same-method alternatives in both orders (2) | 0 pass | 2 pass |
| Explicit POST disambiguates GET/POST crossing patterns (1) | fail | pass |
| GET does not credit ALL; explicit OPTIONS (2) | 1 pass | 2 pass |

40 comparative executions: original 8/20, candidate 20/20. Both cycle 004 mechanisms resolve at collector layer. No full candidate acceptance.

Method B: execute actual retrieved candidate referencedPaths, normalizePath, isPathSuffix, firstParamName, stripTrailingParam functions in V8; erase only TS types and non-null assertions; supply in-memory filesystem/path/walk doubles with a single synthetic api/a.spec.ts fixture. Examine methods for /api/records. This is scanner function execution, not actual Node CLI or physical filesystem. Oracle: direct supported calls receive explicit method, unknown verb stays ANY, non-HTTP/comment/string examples must not receive explicit HTTP credit, directly bound literal variable used in explicit POST should be recognized if measuring static explicit method references.
| Input snippet (each isolated) | Expected methods | Observed |
| --- | --- | --- |
| api.get("/api/records") | GET | GET |
| api.post("/api/records") | POST | POST |
| const route = "/api/records"; | ANY | ANY |
| api.options("/api/records") | OPTIONS | OPTIONS |
| // api.get("/api/records") | none | GET |
| const doc = 'api.get("/api/records")'; | none | GET |
| const store = new Map(); store.get("/api/records"); | none | GET |
| api.fetch("/api/records", {method:"POST"}) | ANY (current conservative contract) | ANY |
| api.get("/api/records?limit=1") | GET | GET |
| const endpoint = "/api/records"; api.post(endpoint); | POST | ANY |
| function url(suffix: string) { return `/api${suffix}`; } api.post(url("/records")); | POST | POST |
| for (const name of ["records","other"]) { api.get(`/api/${name}`); } | GET for /api/records | GET (also /api/other and /api/:x present, not scored) |

12 scanner controls: 8 pass, 4 fail. Three false-positive lexical cases independently reproduce the mechanism already reported by Assurance Watch (not new duplicate defects). Fourth is a false-negative explicit verb association for a directly bound URL variable; characterize as a scanner coverage limitation requiring contract decision (no unsafe assumption that every variable or .get receiver is HTTP). Consequence: false credit can still pass to corrected collector, and conservative undercount can omit a valid method reference. Proposed medium priority for measurement integrity, not product runtime security or real inventory inflation. Keep path-only references/lexical hints separate from supported HTTP call-site evidence; fail conservatively for unsupported resolution. Add targeted positive/negative scanner/CLI fixtures in #412 existing owner and do not lower thresholds. No new skill or activation; refine existing measurement principle: validate evidence acquisition upstream of aggregation, including semantic distinction between executable call syntax and inert lexical text.

### Access and continuity
Read-only curl HEAD retried 18:00:38 UTC, exit 6 DNS resolution failed; Node v22.16.0. Earlier browser credit/payment gates unresolved; not retried without changed prerequisite. No authenticated identity, build, isolated DB target, native MCP or locator/requirements/case readback. No actual CLI/Jest/Playwright/SQL/HTTP result, hosted dispatch, native synchronization, production writes, merges or deployments. No full-team review claimed. This cycle 52 isolated/comparative executions (40 resolver/collector + 12 scanner), 36 pass and 16 fail across both revisions; candidate 28/32 passes with four scanner limitations, base failures counted only as comparative reproduction. Cumulative 456 (404 + 52), not application pass rate or requirement coverage. Candidate #412 remains bounded collector-verified, scanner correction pending. Next: exact-head scanner correction retest and real CLI when available; independent correction-propagation scorecard and actual consumer behavior; scheduler correction retest; authorized browser/DB/MCP access.


## Independent QA cycle 009 — 2026-12-07, 13:55 Jamaica (run context)
### Exact-head scanner correction retest (#412, FR-124/T-461)
Reconciled cycle 008, current ten open PRs #412/#411/#410/#409/#408/#407/#406/#240/#191/#155, #412 current patch, existing coverage-report.test.ts (three CLI groups), Development handoff comment 7492370912 and Assurance Watch prior finding. No scheduler correction identified in retrieved queue. #412 owns scanner correction; no competing implementation or duplicate test suite. Exact base unchanged 3b9ae59f6c46b9598fe3eff04297a349814ac378; current candidate f712f035a999bc54a740cda0292e8a1f76c64543, coverage-report.ts blob 7e92ab5511bf7b17eb04506eff57bb03a0678425. Earlier cycle 008 attribution results belong to earlier head 7c21bc747dec122ae3880e45e54a97f4f86b29fe, not a fresh complete collector retest.

Execution: copied exact explicitHttpReferences function into isolated temporary directory, independently matched retrieved/local length 3993 and FNV-1a 086cfe94 (noncryptographic copy check); added import/export wrapper only. Ran actual Node v22.16.0 --experimental-strip-types with installed TypeScript 5.8.3 compiler, no compiler/API doubles, no repo checkout or full CLI. Each fixture supplied a separate in-memory TypeScript source to actual compiler symbol/binding scanner. Common preamble imports test and APIRequestContext from @playwright/test and declares api: APIRequestContext. Compare sorted explicit method/path identities from methods and boundLiterals against independent expected values, not counts. No runtime HTTP calls; snippets parsed, not executed. Test tags: unit, static evidence integrity, regression, lexical/binding, negative, representation invariance.

| Control group | Expected | Actual |
| --- | --- | --- |
| Direct GET/POST, parameter template, query literal (4) | explicit matching method and source path | 4 pass |
| Line/block comments, documentation string, Map receiver, shadowed receiver (5) | no explicit credit | 5 pass |
| Exact literal const, shadowed const, mutable endpoint (3) | correct immutable binding only; mutable unresolved | 3 pass |
| Direct, aliased, beforeEach request fixture; fake fixture and shadowed test (5) | three legitimate explicit calls, two unresolved | 5 pass |
| fetch, nested builder, lookalike /apikeys (3) | no explicit credit under bounded contract | 3 pass |
| Imported type alias, foreign type, imported test alias (3) | legitimate aliases recognized, foreign rejected | 3 pass |
| Direct escaped literal, escaped const, escaped no-substitution template, escaped prefix (4) | all resolve to GET /api/records | 1 pass, 3 fail |

27 executions, 24 pass/3 fail. All four cycle 008 limitations now corrected for the supported simple forms at the actual syntax/binding helper (comment/string/non-HTTP no explicit credit, literal const POST recognized); lexical ANY/path hints intentionally remain separate, not reclassified as execution. New representation inconsistency: direct source `api.get("/api/record\\u0073")` outputs explicit raw path /api/record\\u0073; equivalent `const endpoint = "/api/record\\u0073"; api.get(endpoint)` outputs /api/records. No-substitution template with same escape also retains raw text; `api.get("/\\u0061pi/records")` returns no explicit reference. Existing normalizePath read back: collapses interpolations, query/hash, parameters, repeated/trailing slashes; it does not decode JS literal escapes. Thus a syntactically valid directly supplied static literal can be omitted or attributed to an incorrect path relative to its const equivalent. One new representation mechanism, three failing variants; low proposed severity (static reference undercount/misattribution, actual inventory impact unmeasured). Not an API runtime defect. Scope decision: oracle treats equivalent JS static string values as equivalent paths; if raw/escaped spellings explicitly unsupported, document unresolved rather than presenting raw source spelling as confirmed path. Reuse #412 owner and existing CLI fixture; use parsed literal value for static string/no-substitution template, preserve separate source positions for attribution, handle dynamic templates conservatively; do not decode arbitrary URL percent encoding or broaden unsupported receivers/indirection. No test-only PR in competition with current owner. Distillation: representation-equivalent inputs should preserve semantic identity; validate extraction, normalization and attribution separately. No skill activation.

### Operational and measurement boundaries
Fresh read-only curl HEAD failed DNS exit 6; no HTTP response. Node/actual TS compiler available; no verified checkout, deployed build, isolated DB, authorized identity or native MCP. Historical browser payment/credit blocks not retried without changed prerequisite. No actual full CLI test, whole-repository counts, DB/HTTP/Playwright, native sync, production writes, hosted dispatch, merge/deploy or full-team review. Native requirement/case/locator reconciliation remains incomplete. Cumulative independent isolated/comparative execution count 483 (456+27); not app pass rate or requirement coverage. Current #412 scanner helper bounded retest passed prior four mechanisms but has new escaped-literal limitation; full integrated acceptance pending. Semantic correction propagation deferred again for fresh fix; prioritize next untested consumer/evaluator controls and scheduler correction when available.


## Independent QA cycle 010 — 2026-12-07, 14:59 Jamaica (run context)
### Exact-head static literal correction and threshold decision integrity (#412, FR-124/T-461)
Reconciled cycle 009, #412 current source, four existing CLI fixture groups, Development comment 7494018560 and Assurance Watch comments 7493566977/7494113160. Open queue at observation #412/#411/#410/#409/#408/#407/#406/#240/#191/#155; no scheduler fix identified. #412 Development owns scanner/threshold code and existing fixtures, Assurance Watch owns exact-head CI, #407 independent evidence. Base 3b9ae59f6c46b9598fe3eff04297a349814ac378; tested candidate 5dc6b0720852d70d3cb450915d53b65e1ee24c7f, [coverage-report.ts](https://github.com/1alextest/Tesbooboo/blob/5dc6b0720852d70d3cb450915d53b65e1ee24c7f/e2e/scripts/coverage-report.ts) blob 226517461b4d65ff5cd8b3abed7d8f4576562f42. No competing implementation change. Existing four fixture groups inspected but not independently run as full CLI.

Method A: copied retrieved explicitHttpReferences exactly into isolated temporary TS module (length 4780, FNV-1a e77cf221 independently matched retrieved/local; import/export wrapper only). Actual Node v22.16.0 --experimental-strip-types and installed TypeScript 5.8.3, no compiler doubles. Separate source snippets with imported APIRequestContext, compare sorted explicit method/path identities across methods/boundLiterals. This executes the scanner helper, not the HTTP calls or complete collector/CLI.
| Control group | Expected | Actual |
| --- | --- | --- |
| Direct Unicode escape, no-substitution template, immutable const, escaped prefix, plain literal (5) | GET /api/records | 5 pass |
| Literal backslash and percent escape (2) | retain respective literal strings; do not double-decode or URI-decode | 2 pass |
| Hex escape POST, code-point escape GET, const template PATCH, single-quoted HEAD (4) | parsed /api/records with exact respective methods | 4 pass |
| Comment, inert documentation string, Map receiver, mutable endpoint (4) | no explicit method credit | 4 pass |
| Shadowed constant (1) | POST /api/other only | pass |
| Escaped lookalike API prefix (1) | no explicit credit | pass |
| Two methods on same escaped immutable binding (1) | GET and POST /api/records | pass |
18/18 pass; all three failing cycle 009 variants corrected at scanner-helper layer. No integrated raw-spelling deduplication, dynamic template equivalence, entire CLI or repository-wide counts claimed.

Method B: independently execute retrieved parseArgs body and final main threshold comparisons with only TS annotations removed, local wrapper maps failed boolean to 0/1 rather than exiting host. Real Node runtime, synthetic inventory sizes (not actual inventory or actual child-process CLI exit). Independent fail-closed oracle: requested threshold must be a finite explicit number in [0,100], nonempty denominator, and measured coverage meets threshold; report-only empty inventory allowed. This independently reproduces Assurance Watch's existing guard defect, not a separate new defect.
| Control | Expected decision | Actual |
| --- | --- | --- |
| Both complete at 100%, genuine API and UI shortfalls, report-only empty, valid 0 with nonempty inventory (5) | 0,1,1,0,0 | 5 pass |
| Requested API empty, UI empty, both thresholds with UI empty (3) | 1 each | 0 each (3 fail) |
| Missing API/UI value, missing value before --json (3) | 1 each | 0 each (3 fail) |
| Nonnumeric API/UI value (2) | 1 each | 0 each (2 fail) |
| Negative, empty string, whitespace, negative infinity (4) | 1 each | 0 each (4 fail) |
| Positive infinity, above 100 (2) | 1 each | 1 each (2 pass at exit-decision grain only; no valid-input diagnosis asserted) |

7/19 pass, 12/19 fail; 12 false successes under invalid/unavailable gate inputs, expanded independent reproduction of known fail-open mechanism. No actual gate is newly activated by this test; do not infer production, deployment or CI bypass. Handoff: reject invalid/missing/blank thresholds before comparison, distinguish report-only empty inventory from requested gate, retain configured thresholds, ensure real CLI exit codes and useful diagnostic messages. No test-only PR competing with #412; extend current CLI fixture owner. Severity proposed medium for verification integrity, not runtime product incident. Transferable refinement: independently test invalid configuration and missing measurement populations; undefined/NaN outcomes cannot satisfy a quality gate. Keep prior representation principle; no new skill or activation.

### Operational and measurement boundary
Fresh curl HEAD exit 6 DNS failure (no HTTP response). Node and TS compiler available, no psql; previous browser credit/payment barriers unchanged, not retried this cycle. No verified deployed build, authenticated identity, isolated DB target, MCP or native requirements/cases/locator readback. No full CLI run, actual live UI/HTTP/SQL, native synchronization, protected merge/deploy, hosted dispatch or full-team review. Source-level exact candidate correction prioritized again over untested semantic consumer scorecard; no product or skill changes. 37 new independent executions (18 scanner + 19 threshold decision controls), 25 pass, 12 fail. Cumulative isolated/comparative count 520 (483+37); not application coverage or unique test-case count. Next: exact-head threshold correction retest, actual CLI output/evidence when available, semantic consumer correction propagation and scheduler correction; preserve blocked authenticated regression scope.


## Independent QA cycle 011 — 2026-12-07, 15:58 Jamaica
### Threshold correction retest and adjacent option parsing (#412, FR-124/T-461)
Reconciled current #407 evidence, AGENTS.md and CLAUDE.md at development fa95f14dc711b23f3ff6f01b77eb15015a53d5e1 (blobs fab2b6387ff6811eaaf345a94aaf029187984570 and 7383109a8298e40630d2aaf1f3049f6fcf0c0716), #412 exact heads and existing coverage-report.test.ts (candidate blob 86f73a3536fa1ede9ce774db846f8af7b1e01855, six CLI fixture groups), and PR conversation including Development 7495512285. Open queue observed #413/#412/#411/#407/#240/#191/#155. #406, #408, #409 independently read back closed/merged; previous bounded candidate verification remains, no deployed verdict. #413 is distinct admission/replay/case-lookup authority fix (head a165a9b9c98cec6d8b2e48221ef27b1a42d85eab, Development owns). No scheduler correction identified in open queue. #412 owns report, CLI tests and tracker; Assurance Watch owns workflow/source-pin qualification; no competing edit or duplicate artifact. Existing native case/locator/skill assignments not reconciled due access; retain prior references and no new activation.

Method: retrieve exact parseArgs from prior head 5dc6b0720852d70d3cb450915d53b65e1ee24c7f (coverage-report.ts blob 226517461b4d65ff5cd8b3abed7d8f4576562f42) and corrected head 2d11bc3a13d7240450816b2feb327b5a541671c0 (blob 971634812466eb75e57a4dc600205716b882ce0a). Execute parseArgs and candidate parseThreshold/thresholdFailure bodies after TS annotation removal in isolated V8; prior main's two comparisons reproduced with synthetic measured counts, candidate thresholdFailure applied to both counts. Map failure/throw to decision 1 and success to 0; capture candidate diagnostics. This does NOT execute real CLI, actual process exit, compiler/scanner, repository inventory or CI. Independent expected decision: explicit requested percentage must be finite and 0..100, nonempty relevant denominator, measured coverage meets threshold; malformed option arguments must not silently suppress requested gates. Tags: static measurement contract, unit, negative, boundary, configuration, regression.

| Control group | Prior head | Corrected head |
| --- | --- | --- |
| Cycle 010 same 19 fixtures: full, genuine API/UI shortfall, report-only empty, valid zero, empty API/UI/both, missing API/UI/before JSON, nonnumeric API/UI, negative, blank, whitespace, negative/positive infinity, >100 | 7/19 pass | 19/19 pass |
| Requested zero on empty inventory | fail | pass |
| Decimal exactly 12.5% and 12.5001% against 1/8; nonempty zero measured below 0.01%; both empty report-only; unselected empty UI/API (6) | 6/6 pass | 6/6 pass |
| Invalid threshold followed by valid repeated option | fail | pass |
| Missing --area value followed by --min-api or --min-ui (2) | 0/2 | 0/2 |
| Valid --area records before threshold | pass | pass |
| Missing --area value after valid threshold | fail | fail |

62 comparative executions, previous head 14/31, corrected 28/31; all 12 prior false-success cases fixed and all 19 prior controls pass. Candidate invalid thresholds return explicit percentage diagnostics, requested empty dimensions return no-inventory diagnostics. Three failures share adjacent option-arity mechanism. Reproduction: argv ["--area","--min-api","100"] with API counts 0/2 and UI 1/1 gives args.area="--min-api", args.minApi=null and decision 0 with no diagnostics; ["--area","--min-ui","100"] with API 1/1 and UI 0/2 likewise consumes --min-ui, decision 0. Valid area ["--area","records","--min-api","100"] with 0/2 API correctly returns 1. ["--min-api","100","--area"] on complete inventories silently succeeds rather than reporting missing area. The malformed area option consumes a following threshold flag, bypassing the intended gate. Prior and candidate behave alike; not a regression introduced by threshold correction. Proposed medium priority for verification integrity, not runtime security or observed production/CI bypass; oracle explicitly assumes malformed known options reject rather than silently swallow a gate, reconcile supported CLI grammar with owner. Reuse #412 existing CLI fixture for missing --area argument before both threshold flags and at end, verify actual CLI exit codes and diagnostics. Do not broaden scope to arbitrary unknown flags without contract, activate gates or lower thresholds. Distillation refinement to existing principles 7/9/10 and FR-124: validate configuration structure as well as individual values; one malformed adjacent argument must not erase a consequential control. No new Skill or product change.

### Integrated counts and access
Development reports prior-head hosted lifecycle job 146924429458 four CLI fixtures passing and integrated static inventory 285/308 API paths, 207/385 method+path, 58/59 UI pages, 81 dangling and 530 unresolved references (comment 7495483606). These are reported prior-head observations, NOT independently executed this cycle, not current-head or behavioral coverage, and not native requirement coverage. Development reports source-pin check 146924429944 failed 17 tests; Assurance Watch owns reconciliation; no approval or weakening. Fresh read-only curl HEAD at 20:58:14 UTC returned exit 6 DNS failure; Browser Use read-only retried, insufficient_credits and no browser run. Node v22.16.0 available, psql absent; prior Skyvern payment restriction not retried. No verified deployed build, identity, isolated DB, native MCP, production/UI/SQL/Playwright execution or native synchronization. Repo mandate prohibits local Postgres. No real data writes, hosted dispatch, protected merge/deploy or independent full-team review. Cumulative independent isolated/comparative count 582 (520 + 62); 42 passing and 20 failing across both revisions this cycle, not an application pass rate or unique case count. Current candidate 28/31. Next: actual CLI and integrated count qualification after option-arity correction, #413 exact-credential admission/lookup regression, scheduler and semantic consumer propagation, authorized browser and isolated QA access.
