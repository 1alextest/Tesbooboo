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


## Independent QA cycle 012 — 2026-12-07, 16:58 Jamaica
### Retest of option-arity correction (#412, FR-124/T-461)
Open PR inventory #413/#412/#411/#407/#240/#191/#155, no scheduler correction identified in this queue. Reconciled prior cycle 011 evidence, current #412/#413 metadata and existing report and automation service owners; existing native requirements, assigned skills, locator ledger and cases cannot be independently read without authenticated access. No duplicate artifact or competing source edit. #412 owns static coverage report and CLI tests, #413 owns automation admission/lookup, Assurance Watch owns CI. Previous bounded verification of merged #406/#408/#409 unchanged; no deployment verdict.
Exact coverage-report.ts previous 2d11bc3a13d7240450816b2feb327b5a541671c0 (blob 971634812466eb75e57a4dc600205716b882ce0a), corrected 86a5049fdd5b5d4c379f45fa0b3bd5ad1d122c5a (blob f2b4fdd816835fa3fd280730001f426dc05cc2ce). Retrieved parseThreshold/parseArgs/thresholdFailure bodies; TypeScript types erased, isolated V8, synthetic measurement populations. Decision oracle 1 for parse error or threshold failure, 0 for valid satisfied/report-only inputs, not actual CLI process exit. 
| Control group | Previous | Corrected |
| --- | --- | --- |
| Missing --area before API/UI threshold or at end (3), blank/whitespace/dash/flag area or repeated malformed area (5) | 0/8 | 8/8 |
| Valid area preceding successful/failing threshold, area after threshold (3) | 3/3 | 3/3 |
| Nonempty zero gate, empty zero gate, empty report-only (3) | 3/3 | 3/3 |
| Exact 12.5 and above 12.5001 percent on 1/8 (2) | 2/2 | 2/2 |
| Missing/nonfinite threshold, option consumed as threshold, two gates with UI shortfall (4) | 4/4 | 4/4 |
40 comparative executions, 12/20 prior, 20/20 candidate. All three cycle 011 failures and five neighboring malformed-area variants now explicitly reject with "--area requires a nonblank area name, not another option". No candidate defect in this scope. No threshold changed; actual integrated CLI exit, inventory and coverage source-pin qualification still pending independent execution. Test types: unit, configuration, regression, negative, boundary.

### #413 admission, replay and case lookup independent regression
Exact development base fa95f14dc711b23f3ff6f01b77eb15015a53d5e1 and head d51b6fed80977a484152c31da05561efde411b8a; automation.service.ts blobs 1173b07a0006f8b87d67e18ea140176e5e200c7c and 10dae2d5372404dca79d1b991a517aabf0e5477f. Existing #413 authored unit/DB/API controls; no competing product changes. Retrieved exact resolveCaseIds and resolveCases method bodies, removed TS type annotations/generics and wrapped for isolated V8. Synthetic transaction/authority doubles, initial admission accepted, project member and read-scope independently varied, exact token ID "old"; normalized case IDs stub supplies fixture inputs. Actual case resolver generates SQL and projects results; fake SQL return deliberately contains one approved local case and no foreign row; checks project and live-row predicates and exact lowercase request parameters, not actual DB isolation. Each of current human, removed human, current read token, insufficient scope token, removed membership token, unsupported OAuth, missing principal exercised with populated [CASE-1, FOREIGN-2] and empty inventory. Expected authorized requests return exact case ID/title/status and unknown IDs (or zero/empty), unauthorized requests refuse before capture even on empty input. Unsupported/missing principal at direct service layer is defense in depth, not proof of externally reachable route. Prior 4/14, candidate 14/14; 28 comparative executions. Ten prior failures, including five unauthorized populated captures; candidate ten denied calls each zero case queries, four authorized calls project correct output; initial admission/authority/capture order verified.

Separately executed retrieved createRun and reuseAutomationRun with synthetic transaction/SQL/authority, attachment, summary and audit doubles and type erasure. First harness failed to parse because object method separator missing; corrected, excluded from execution count. Four path states (fresh, open replay with one case, closed replay with no new cases, simulated unique-conflict recovery) × four principal conditions (current/revoked token, current/lost human). Positive oracle: same synthetic run identity, correct reuse/attachment count, one modeled insert and audit only on fresh path, no additional insert/attachment on closed replay, summary once. Negative oracle: ForbiddenException, zero successful insert, attachment, summary or audit. Prior 8/16, candidate 16/16; 32 comparative executions. Candidate checks fresh authority before insert, replay after run lock and before disclosure/attachment. Authorized conflict control traces admit/auth/insert/lock/auth/attach/summary. Denied conflict fixture loses authority before initial insert, so does NOT verify revocation between failed insert and second check. Existing pre-admission lookup returns synthetic run ID, no external disclosure; real DB transaction semantics, token helper, audit persistence, case approval and lock races not executed. Test types: unit/service contract, authorization, negative, lifecycle, data integrity, regression. No new defect found in bounded candidate matrix; no externally exploitable behavior, deployed fix, or merge approval claimed.

### Access and continuity
Read-only curl HEAD 21:58:41 UTC returned exit 6 DNS resolution failure; Node v22.16.0 available, psql absent. Cloud/browser credit/payment restrictions remain historical, not retried this cycle; no authenticated browser or MCP, verified isolated DB/role/build or native synchronization. No production writes, protected merge/deployment or full-team independent review. 100 comparative executions this cycle (40 configuration, 28 lookup, 32 admission); prior implementations 24/50 and candidates 50/50, 26 expected historical failures; cumulative 682 (582 + 100). These are execution controls, not distinct native cases, requirement coverage or application pass rate. Reuse prior boundary and measurement principles; no new skill or activation. Next: actual CLI and native DB/API qualification, authority lost specifically between unique-conflict attempt and replay, scheduler correction and downstream semantic propagation. Native locator/requirement coverage and AI score remain unmeasured.


## Independent QA cycle 013 — 2026-12-07, 17:52 Jamaica
### Intermediate credential loss after duplicate insert (#413)
Reconciled cycle 012, open queue #413/#412/#411/#407/#240/#191/#155, exact #413 head d51b6fed80977a484152c31da05561efde411b8a and development base fa95f14dc711b23f3ff6f01b77eb15015a53d5e1, #412 head unchanged 86a5049fdd5b5d4c379f45fa0b3bd5ad1d122c5a, AGENTS.md and CLAUDE.md. Focused open scheduler DST search empty, no correction identified. #413 owner already authored two native unique-conflict scenarios; no duplicate test suite, product edit or competing PR. Assurance Watch reports exact-head hosted DB 878/878 on integration checkout d3c42f29ddf8d79291dc1a7ce6a74dd76330ed43 (comment 7497983425, job 146998747372), includes added two cases by suite-level selection/source comparison, not individual test-title logs; API/MCP 376 pass/8 skip and backend 3454 pass/994 skip reported separately. These are reported hosted results, not independently executed this cycle. No deployment verdict.
Source exact [automation.service.ts](https://github.com/1alextest/Tesbooboo/blob/d51b6fed80977a484152c31da05561efde411b8a/Tesbo-Backend-Nest/src/automation/automation.service.ts) blob 10dae2d5372404dca79d1b991a517aabf0e5477f. Execute retrieved createRun/reuseAutomationRun bodies with only TS annotation erasure in isolated V8; mock transaction, SQL, actor, validation, authority, attach, summary and activity. Initial fixture admits current exact principal, first lookup empty, insert attempts actual code path but synthetic 23505, transaction double rolls back, recovery lookup yields distinct winner, second transaction obtains run-lock response and rechecks same credential. First harness parse failed on type annotation, corrected and excluded. Test matrix: human_session/API token × open/closed winner × empty/one case × no authority loss/loss on rollback/loss during recovery lookup/loss at replay lock = 32 controls. Positive expected: six authorized valid replays, winner identity, summary once, attachment method invoked only on open winner; two authorized closed-with-new-case conflicts, no attachment/summary. Negative expected: all 24 lost-authority controls ForbiddenException, exactly one attempted insert, no committed synthetic new run, zero attachment/summary/audit; second authority check after run lock, initial check successful. Actual 32/32 passed (8/8 each timing, including the two expected conflict exceptions). Example trace admit -> lookup1 -> begin1 -> auth1 -> insert conflict -> rollback1 -> lookup2 -> begin2 -> lock -> auth2 -> rollback2 for each lost-authority fixture; valid replay has same sequence without final rollback. This closes the specific simulated gap from cycle 012; not real PostgreSQL concurrency, actual token helper, transaction durability, HTTP or native admission. No new defect found. Test tags: service contract, authorization, lifecycle, race simulation, negative/regression. Refine existing authority-boundary principle: revoke precisely between successful initial authority and retry/recovery, not merely before the first attempt. No skill activation.

### Independent correction-propagation scorecard controls (DISC-05 / FR-124)
Reuse merged #374/#394 and current existing correction scorer and study-basis owner; reviewed existing discovery-study-basis.test.cjs (blob b8d3afdb81e0d65cdbd16169e21563946e58c936) including paired single-consumer and nine two-consumer fixtures. No duplicate evaluator or suite. Exact development fa95f14dc711b23f3ff6f01b77eb15015a53d5e1: [score-zyra-discovery.cjs](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/docs/qa-orchestration/examples/score-zyra-discovery.cjs) blob c39669f3a12a65fccaa780e29f935baa76856ad4, discovery-study-basis.cjs blob f8ce12375c855fe624dc795d1c50d2b7a2642682. Executed both retrieved CommonJS modules in isolated V8 using JSON clone and deterministic request-local unique hex identity substitute for createHash (not SHA-256); real freezeCorrectionStudy, verifyFrozenCorrection and scoreCorrectionPropagation bodies, not a replacement scorer. Independent synthetic fixture enumerates 4 roles × 4 states for each of two consumers before × 4 states for each after = 1024 distinct exact-claim transitions, split into 16 bounded scenarios with 128 probes each; 2048 paired consumer probes, 32 phase receipts. Omit observations for UNAVAILABLE. Expected role-specific state, contrary consumer dominates claim, then missing, then indeterminate, then all matching; independently calculate paired gain/regression/retained/inconclusive, count distinct unsupported claims once. No actual consumer or AI interaction, no cryptographic or independent blinded semantic-truth test.

| Control | Expected/actual |
| --- | --- |
| 1024 exact-claim transitions | All matched independent expected state/outcome |
| 2048 consumer transitions | All matched independent expected state/outcome |
| 32 unsupported claim bounds (two phases × 16 scenarios) | All matched distinct claim lower/upper count |
| Reverse receipt order | Identical projection |
| All receipts absent | All claims inconclusive; bounds 0..16 per scenario |
| Wrong basis, duplicate receipt, fabricated probe, duplicate observation ref, wrong manifest | All five rejected |

Eight scorer invocations (three batch projections, five invalid receipt inputs); 3111 checked assertions, zero mismatches. This checks offline measurement accounting only, not demonstrated withdrawal of a downstream conclusion, cache behavior, causal effect, source authenticity or real intelligence gains. Keep consumer and exact-claim units distinct; one repaired consumer does not prove containment across every assigned consumer. No actual correction propagation or AI accuracy score claimed. No new defect.

### Access, evidence and next
Fresh read-only production curl HEAD at 22:52:32 UTC exit 6 (DNS resolution failed), no HTTP response; Node v22.16.0, psql unavailable. Prior Browser Use credit and Skyvern payment failures not retried, no verified authorized browser/build/role, isolated DB target or MCP; locator ledger, assigned skills, native cases/requirements/defects and native synchronization remain inaccessible. No production writes, local/shared DB operation, hosted dispatch, merge/deploy or full-team review. Prior count 682; add 32 independently executed service controls and eight scorer invocations = 722 cumulative isolated/comparative executions, keeping 3111 batched assertions separate to avoid inflating executions. Actual production requirement coverage and AI reasoning accuracy unknown. Next: prioritize governed artifact access and native consumer propagation, scheduler correction when available, actual integrated coverage CLI and authorized production read-only/isolated regression. Retain existing QA evidence and owners; no new skill activation or duplicate artifacts.


## Independent QA cycle 014 — 2026-12-07, 18:52–18:55 Jamaica
### UI static page attribution correction (#412)
Reconciled prior evidence, current open queue #413/#412/#411/#407/#240/#191/#155, AGENTS.md and CLAUDE.md at development basis fa95f14dc711b23f3ff6f01b77eb15015a53d5e1. #413 head d51b6fed80977a484152c31da05561efde411b8a unchanged; #412 advanced one commit from 86a5049fdd5b5d4c379f45fa0b3bd5ad1d122c5a to 349a6d4a49e52e1861de59538643f7bc4fdc8953 (coverage-report.ts, existing coverage-report.test.ts and tracker). Assurance Watch identified UI ambiguity, Development owns correction and added two complete synthetic CLI tests. Reuse those owners, do not duplicate. No scheduler correction in observed queue. Earlier hosted counts at prior head are not current.
Source: [prior](https://github.com/1alextest/Tesbooboo/blob/86a5049fdd5b5d4c379f45fa0b3bd5ad1d122c5a/e2e/scripts/coverage-report.ts) blob f2b4fdd816835fa3fd280730001f426dc05cc2ce, [candidate](https://github.com/1alextest/Tesbooboo/blob/349a6d4a49e52e1861de59538643f7bc4fdc8953/e2e/scripts/coverage-report.ts) blob fccf2f110ecb56956309b5e196408a91aaa219e4. Execute retrieved coveredRoutePatterns, resolveApiReference and candidate collectPageReferenceEvidence bodies in isolated V8 with TS annotations, generics, non-null assertion and export/const assertions removed only. Independent synthetic oracle for static pattern attribution and diagnostics, not router execution. Fifteen fixtures run in both declaration orders (including symmetric orders and duplicate declaration). Prior 20/30, candidate 30/30; ten historical failures correspond to five cases in two orders: unknown literal sibling, unknown sole literal, tied concrete match, unknown with literal-plus-param paths, two unknown segments against sole literal. Candidate refuses all ten. Remaining twenty positive/no-match controls retain expected concrete/literal preference, exact param pattern, normal parameter substitution, more-specific route, root, duplicate declaration and mismatched segment count. Candidate diagnostics: same 30 fixtures with synthetic contributing files ui/z.spec.ts and utils/a.ts; verify exact matched route and file set or unresolved candidate set/dangling reference with sorted provenance and no matched route. Additional aggregate test verifies distinct references to a parameterized page merge and deduplicate three files while literal sibling and dangling reference stay separate. 31/31 diagnostic controls passed. Total 91 executions (30 prior + 30 corrected + 31 diagnostics), candidate 61/61. No new defect. No full CLI, lexical extraction, actual navigation, runtime router or repository-wide inventory/threshold verification. Existing documented lexical extraction limitations retained; neither static path presence nor a finite loop expansion proves navigation. Distill existing measurement and permutation principles: use a shared conservative attribution owner for equivalent measures; unknown evidence must not credit an arbitrary or sole possible literal and preserve source-level diagnostic provenance.

### Governed artifact historical read boundary (adjacent regression)
Reconciled historical #391, existing knowledge-document-writes.db.spec.ts and e2e/api/knowledge-base.spec.ts (KB-A-77 per #391 evidence), prior #233/#251 governed workflow, current queue; no new product work or duplicate tests. #391 addresses current workspace/membership and live parent history reads; later exact token fence present in development. Exact [legacy.service.ts](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/legacy/legacy.service.ts) blob 4db0af86ce9b34ebd7d64b7e2cea3a8b2f09bc9e. Execute retrieved getKnowledgeDocumentVersion and listKnowledgeDocumentVersions with TS parameter types removed in isolated V8, synthetic requireUser, ingress/current project authority, exact read-token check, UUID predicate, toCamel and transaction/query doubles. Fixture uses synthetic UUIDs, approved historical content and prior draft metadata; no real native data. Initial admission succeeds; current membership and token outcomes independently modeled. Assert denial before query, authorized detail exact version and content, list two exact identities, empty live parent returns zero list rather than missing, wrong parent/version absent, generated SQL contains live-parent/project/org predicates and version ID for detail, current-authority/capture inside transaction and exact token ID on applicable admitted reads. No actual token validation, SQL execution, native approval, projection helper, role hierarchy, HTTP/DB concurrency or historical immutability tested.
| Control group | Expected/actual |
| --- | --- |
| Current human or read token, both readers (4) | 4 pass; synthetic exact history returned |
| Human authority loss, token membership loss, revoked token, insufficient read scope (8) | 8 pass; ForbiddenException, zero history queries |
| Missing/trashed/foreign parent, both readers (6) | 6 pass; modeled no rows -> NotFoundException |
| Invalid document ID, both readers (2) | 2 pass; NotFoundException, zero history queries |
| Empty history detail/list (2) | 2 pass; missing version vs successful zero list |
| Wrong-version parent detail (1) | 1 pass; no row -> NotFoundException |
23/23 passed. SQL results are synthetic; modeled foreign or trashed parents returning no rows do not independently prove database isolation. No new defect identified. Reuse principles 8/9/10: reopening historical evidence is a fresh disclosure requiring current exact authority, live parent scope and exact historical identity; distinguish empty authorized history from absent parent. No skill activation.

### Access and continuity
Fresh read-only curl HEAD at 23:53:34 UTC returned exit 6 DNS resolution failure, no HTTP response; Node v22.16.0 available, psql unavailable. Previous Browser Use credit and Skyvern payment barriers not retried; no new authenticated browser/role/build, isolated DB target or native MCP. Native requirements/cases/defects, assigned skills and locator ledger remain unreconciled; no live execution or synchronization. Cycle 114 independent isolated/comparative executions (91 coverage, 23 history); 104 pass, 10 historical failures, zero candidate/current failures. Cumulative 836 (722 + 114); not requirement coverage, AI reasoning accuracy or application pass rate. No competing product changes, merge, deployment, production writes, hosted dispatch or independent full-team review. Next: native consumer correction effects and actual governed approval/read integration, scheduler regression when candidate exists, complete coverage CLI qualification and authorized browser/API/MCP; retain historical evidence and exact current-head qualification.


## Independent QA cycle 015 — 2026-12-07, 19:57 Jamaica (request context)
### Finite static reference loop binding correction (#412)
Reconciled prior baseline, AGENTS.md and CLAUDE.md at development fa95f14dc711b23f3ff6f01b77eb15015a53d5e1, open queue #413/#412/#411/#407/#240/#191/#155. #413 exact head unchanged d51b6fed80977a484152c31da05561efde411b8a; #412 advanced from 349a6d4a49e52e1861de59538643f7bc4fdc8953 to 25f13717cd6e8cfc1f7cc050bdbbed9163cad581. Coverage file changed from blob fccf2f110ecb56956309b5e196408a91aaa219e4 to 179d7f6a36b749745c6b4e67596202b6e2d7e3ad. Reviewed exact old/new source diff and existing coverage-report.test.ts including two new full CLI finite loop tests. Reuse Development's current owner; no duplicate PR. Focused scheduler DST search empty, no correction identified. Existing route attribution and gate results at prior heads are not full current-head qualification.

Retrieved [coverage-report.ts](https://github.com/1alextest/Tesbooboo/blob/25f13717cd6e8cfc1f7cc050bdbbed9163cad581/e2e/scripts/coverage-report.ts), copied exact staticSourceContext and finiteLoopReferences section into temporary local fixture, verified section length 3895 UTF-16 units and FNV-1a code-unit checksum 1457846061 against retrieved text (copy check, not cryptographic verification). Executed those bodies with actual Node 22.16.0 / global TypeScript 5.8.3 transpileModule and compiler API. Synthetic TypeScript snippets only, no repository checkout or HTTP execution. Assert exact template expansion and builder argument values, not final route credit. 22/22 independent controls passed:
- Single const binding, sequential same-name loops, nested shadowing, repeated interpolation including whitespace, comments inside interpolation, no-substitution template literal array, escaped loop value and builder call all returned exact expected finite expansions.
- Out-of-scope, shadowed variable/parameter, mixed/spread array, mutable loop, comment/string pseudo-loop, tagged template, empty array, shadowed builder argument and array alias returned no finite expansion.
- Two independent loop bindings retained the other interpolation as unresolved rather than inventing a Cartesian expansion; escaped interpolation remained raw while the actual interpolation expanded. These are intended bounded lexical behaviors, not runtime route correctness or test execution.
No new defect found in helper scope. No full CLI invocation, integrated inventory or deployed UI/navigation verification. Reuse measurement principle: bind finite values to actual lexical identity, not matching text or same-named declarations; verify positive, shadowed, unresolved and equivalent representation cases.

### Derived reliance rule/premise interaction (DISC-05 / FR-124)
Reconciled existing merged semantic reliance owners #354/#356/#360/#386 and exact qa-semantic-reliance.spec.ts, including prior 192 differential evaluations over direct observations and separate rule admission cases. Extend independent test scope to interactions between simultaneously lost direct evidence and rule admission across a shared, multi-level circuit, not a duplicate evaluator. Exact [qa-semantic-reliance.ts](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob bc360091e3073e85984317808d21206a6f131a3f. Execute actual semanticReliancePlanDigest and assessSemanticReliance bodies in isolated V8, TS annotations removed; digest replaced by map assigning a unique 64-character hex identity per exact serialized string (not SHA-256). Initial harness parse failed on return type syntax; fixed before counting controls. Synthetic three-root/three-derived DAG: d=((a AND b) OR c) AND ruleD; e=(d OR b) AND ruleE; f=(d AND e) AND ruleF. Independent oracle computes lower/upper Boolean bounds from explicit equations rather than traversing evaluator graph or reusing its reducers. Direct inputs current, changed, unavailable, missing; rule inputs current, revoked, revision changed, unavailable, missing. Cartesian product 4^3 × 5^3 = 8000 combinations, repeated in reverse node order. Actual 16000/16000 evaluator invocations passed, 96000 node-state comparisons matched; all results withheld authority, execution and coverage assertions. No new defect. This is deterministic semantic dependence contract evaluation, not actual graph consumer cache invalidation, native rule admission, authenticated receipts, AI inference or a semantic truth study. Keep this large generated matrix separate from the ordinary rolling execution counter to avoid implying equivalent breadth; record 22 ordinary controls + one generated matrix run (16000 invocations, 96000 assertions separately). Prior rolling count 836; 859 with this accounting convention (not native cases or coverage).
Transferable refinement: combine independent uncertainty in evidence AND authority/rule dependencies and test across shared dependencies and alternative supports; an admitted rule alone cannot establish a conclusion and a valid alternative cannot bypass the rule gate. Preserve existing skills/evaluation owners; no activation.

### Access and continuity
Fresh read-only curl HEAD at 2026-12-08 00:57:40 UTC failed DNS (exit 6), no HTTP response; connected browser requires originating browser context. Previous Browser Use/Skyvern barriers not retried. Node available, psql not found; no authorized isolated DB, authenticated identity/role/build or native MCP verified. No production writes, hosted dispatch, protected merge/deploy or full-team review. Native requirements, locator ledger, assigned skills, cases, defects and synchronization remain inaccessible. Actual integrated coverage, behavioral requirement coverage, execution reliability and AI reasoning accuracy unknown. Next: full CLI with actual repo fixture suite when checkout available, native governed approval and graph consumer effect verification, scheduler retest when candidate exists; preserve evidence and avoid claiming application acceptance from these isolated controls.


## Independent QA cycle 016 — 2026-12-07, 20:52 Jamaica
### Exact current case approval at native graph run handoff (#414)
Reconciled existing QA evidence, current open queue #414/#413/#412/#411/#407/#240/#191/#155, #414 scope DISC-04/05 FR-118/119/124 T-426/457/458, prior #399 owner, existing graph-review-run-links.spec.ts (blob 1bbe62009298027dcff91f5406cd469e37d8a1b7), candidate DB and API regression diffs. #412 unchanged from cycle 015 (25f13717cd6e8cfc1f7cc050bdbbed9163cad581); no scheduler correction identified in open queue. #414 is the new risk-based priority because a status-only approved case or historical cycle membership could incorrectly permit new handoff/replay. No duplicate suite or competing product edits.

Exact [base](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/behavior-graph/graph-review-run-links.ts) blob b2107089451e64f427f11cae77264eee39493287; [candidate](https://github.com/1alextest/Tesbooboo/blob/4af8d81fcac307524ef1fed818b584a2a59b2be1/Tesbo-Backend-Nest/src/behavior-graph/graph-review-run-links.ts) blob fe0d2eb03aad4d77f703ab3e9ced3c558cb13df6. Retrieved exact linkForUser bodies, removed TS method signature annotations/cast and query generic, executed in isolated V8. Also evaluated actual shared SQL predicate constants from testcase-edit-revision.ts blob a999f118662924539af55bafad7585a2200c0eab. Synthetic transaction stages writes and commits only on success; synthetic query models native eligibility based on exact predicate presence, membership/nomination/status, receipt state and lock-time state changes. Synthetic authority/token checks, valid-history stub; no real SQL, receipt digest or lock scheduling. All fixtures use canonical synthetic IDs. Verify exact selected count and response identity, number of committed links including prior history, authorization/lock/write ordering and zero write calls for authorization denial. Oracle: require active nominated case in run, current exact human receipt and current authority for new or replay; any invalid member rejects entire selection with no additional committed links.

| Control group | Original | Candidate |
| --- | ---: | ---: |
| Fresh/replayed current approval, two approved, mixed replay/new (4) | 4 | 4 |
| Missing/stale/machine/null-snapshot/foreign receipt (5) | 0 | 5 |
| Draft/deleted/foreign/not nominated/not in run (5) | 5 | 5 |
| Stale/missing receipt on replay (2) | 0 | 2 |
| Mixed stale batch both orders and with prior link (3) | 0 | 3 |
| Approval lost/restored at modeled lock (2) | 1 | 2 |
| Write token/read-only token/revoked membership (3) | 3 | 3 |
| Total | 13/24 | 24/24 |

48 comparative executions; 11 original failures, zero candidate failures. Original allowed five ineligible receipt states, two invalid replays, three mixed stale batches and one lock-time loss fixture. Candidate denied each with 409; existing committed links retained in replay and mixed-history fixtures, no additional committed writes. Current approval restoration at modeled lock succeeds. This is not a PostgreSQL concurrency reproduction: base does not issue the new lock query, so the lock-time mutation is applied only on candidate dispatch, and the base loss fixture characterizes absent fence rather than observed simultaneous timing. Actual shared predicate is retrieved and checked for inclusion, but its SQL evaluation is modeled, not independently proven; no actual receipt authentication, approval writer integration, historical list reader, native transaction lock/rollback or HTTP role enforcement. Independent service-level candidate retest bounded; no new defect. Existing test/Development owners retained, no skill activation. Distill/reuse principle: status labels and prior membership are not a current consequential eligibility receipt; re-read the exact authoritative predicate after waiting and preserve historical records without silently granting new reliance. Verify both accepted positive neighbors and atomic batch rejection.

### Access and continuity
Fresh read-only curl HEAD at 2026-12-08 01:52:23 UTC failed DNS (exit 6); Node v22.16.0, psql not found. Fresh read-only Browser Use attempt returned insufficient_credits before browser execution. No verified isolated DB target, authenticated role/build or native MCP. Native requirements, locator ledger, assigned skills, test cases and defects remain inaccessible; no native synchronization, actual UI/API/DB execution or full-team review. Cumulative ordinary isolated/comparative executions 907 (859+48); generated matrix counts from cycle 015 remain separately tracked. Requirement/execution coverage, actual application consumer propagation, evidence completeness denominator, automation reliability and AI reasoning accuracy not established. No production writes, competing source changes, protected merge/deployment or hosted dispatch. Next: exact-head native DB/HTTP qualification and real lock-wait tests when authorized, complete coverage CLI, actual graph consumers, governed approvals and scheduler correction when available.


## Independent QA cycle 017 — 2026-12-07, 21:57 Jamaica
### Security audit evidence admission and exception validity
Reconciled open queue #415/#414/#413/#412/#411/#407/#240/#191/#155; existing audit owner #136, scripts/audit-gate.test.mjs blob 7c8e57b273b774249313bdff770c0eddd5a0c707, empty audit-exceptions.json blob b5aac17ff77c7ce0f773ffd7534ec28749216fd0, AGENTS.md and prior evidence. #415 is Assurance Watch's single dependency remediation proposal for GHSA-2756-j7rr-9464; no dependency override or competing edits. #414 head de450fe6d5aef67a3711bd2869e6f4d57aa0f4c0 adds three native concurrency tests; current-head execution not verified here. Earlier hosted DB 872/872, API/MCP 376 passed/8 skipped and Playwright 504 passed reported by Assurance Watch on checkout f42eb978c1693d92e8bb762d46020f5a7cdb0f58, not independent executions. No scheduler correction identified. Prioritize adjacent security-gate evidence integrity while dependency installation blocked. Existing audit tests cover recognized GHSA, scope, ordinary expiry, stale exceptions, moderate advisories and missing/error JSON; new controls target invalid/unresolved inputs and severity ordering.

Exact [audit-gate.mjs](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/scripts/audit-gate.mjs) blob dbc1cafb1e6d34d0387366fdef14b555949843f9. Execute actual exported parseAuditJson, evaluateAudit, exceptionsForScope and their pure dependencies in isolated V8; only export modifiers removed, no mocks of decision logic. Each control serializes synthetic npm audit v2 report, parses, applies scoped synthetic exceptions and checks allow/reject against fail-closed oracle. Fixed time 2026-12-08T02:57:00Z; separate exact UTC boundary fixtures. No npm CLI invocation in harness, no registry input, no actual exception changes, no credentials. Tags: security, unit, data integrity, negative, boundary, metamorphic.

| Control group | Result |
| --- | --- |
| Clean, moderate, low, known high, known critical, known transitive high (6) | 6 pass |
| Current scoped exception, foreign scope, stale exception, last expiry millisecond, next millisecond, invalid format (6) | 6 pass |
| Impossible future date 2027-99-01 or 2027-02-30 (2) | 2 fail: allowed |
| High non-GHSA URL, critical missing URL, missing transitive target, high empty via (4) | 4 fail: zero blockers, allowed |
| Vulnerability map array, null, explicit audit error, missing map (4) | 3 pass; array allowed |
| Mixed moderate/unknown high, duplicate high then low, duplicate low then high (3) | 1 pass; first two allowed |
| Metadata reports high=1 but empty vulnerability map (1) | fail: allowed |

26 executions, 16 pass, 10 fail. Findings: (A) fail-open audit evidence admission when high/critical evidence cannot be resolved to recognized GHSA or has malformed/inconsistent inventory; severity downgrade on duplicate identity is input-order dependent. All eight related failing fixtures return ok=true, zero blocking advisories; proposed priority high for assurance integrity, conditional on input availability, not a demonstrated product exploit or current registry false negative. (B) impossible calendar expiry accepted by lexicographic comparison; two failing fixtures return ok=true and one allowed advisory. Proposed medium priority for exception validation, currently empty exception inventory so no active exception exposure proven. These are synthetic contract failures, not claims that npm emits all these shapes in normal operation. Existing recognized transitive references must remain supported; do not simply reject all via strings. Preserve exact known advisory and exception scope, keep gates unchanged, report malformed or unresolved high/critical inputs as failures; validate actual UTC calendar dates. Reuse audit test owner; route findings to Assurance Watch, separate from #415 lockfile correction. No source correction or exception change. Distill principle: a verification gate must preserve unresolved adverse evidence and strongest applicable severity; validity checks must cover semantic dates as well as syntax. Record in existing evidence only, no active skill change.

### Access and continuity
2026-12-08 02:57:23 UTC read-only production HEAD exit 6 DNS; git ls-remote also DNS failed; npm view unzipper@0.12.5 failed EAI_AGAIN. Node v22.16.0 available; psql, Playwright, ExcelJS, unzipper, JSZip unavailable in runtime. No new browser attempt after previous insufficient_credits, no verified native role/build/MCP or isolated DB. Native ledger/cases/requirements/defects/skills synchronization unavailable; no actual UI/API/DB, installed archive, complete audit CLI or full-team review. Cumulative ordinary executions 933 (907+26); no distinct requirement coverage or AI reasoning score inferred. Next: exact-head native #414 concurrency evidence, #415 installed compatibility and unchanged audit gates after candidate exists, independent retest of audit evidence admission, governed approval integration, actual semantic consumers and scheduler correction. No production writes, hosted dispatch, protected merge/deploy or competing lockfile edits.


## Independent QA cycle 018 — 2026-12-07, 22:08 Jamaica (request context)
### Weekly scheduler search horizon — new adjacent mechanism
Open queue reconciled: #415/#414/#413/#412/#411/#407/#240/#191/#155. #415 exact head ed2605980e3c83ffe8b19012efab5890c479a93d changes only .github/workflows/unzipper-lockfile-proposal.yml; audit-gate.mjs at that head retains cycle 017 decision logic, no audit correction to retest. No competing lockfile or security edits. No scheduler correction found in open queue or focused scheduler DST search. Existing cycle 002 finding and test owner retained; the weekly search horizon is distinct from ambiguous first-occurrence selection. Reused exact [local-time.ts](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/schedules/local-time.ts) at #415 base fa95f14dc711b23f3ff6f01b77eb15015a53d5e1 blob 6eb390b4c9f36022810c2669cb2d92e314d5826a, unchanged since cycle 002. Existing schedules.service.spec.ts blob 73de7e45db2c99dd044aef7880d230f828d24c42 covers New York daily spring/fall and ordinary weekly; no new suite created.

Method: retrieve exact source, erase TS types/export modifiers only, execute actual nextLocalRunAt in isolated V8 with real Intl timezone calculations. Independent oracle enumerates UTC minutes from 36h before each reference to 16 days after, formats zone calendar parts, chooses first matching instant per local date, filters permitted weekdays and strict future. Same timezone database, different algorithm. Test types: unit, temporal boundary, state/lifecycle, negative and positive controls. All UTC below; Sunday-only unless daily or indicated.

| Zone/local time | From UTC | Expected next UTC | Actual |
| --- | --- | --- | --- |
| Berlin 02:30 | Mar 22 01:31 | Apr 5 00:30 | Error: No valid local occurrence in the next 8 days |
| Berlin 02:30 | Mar 22 01:30 | Apr 5 00:30 | same error |
| Berlin 02:30 | Mar 22 01:29 | Mar 22 01:30 | pass |
| Berlin 02:30 | Mar 28 22:00 | Apr 5 00:30 | pass |
| New York 02:30 | Mar 1 07:31 | Mar 15 06:30 | same error |
| New York 02:30 | Mar 7 23:00 | Mar 15 06:30 | pass |
| Lord Howe 02:15 | Sep 26 15:46 | Oct 10 15:15 | same error |
| Lord Howe 02:15 | Oct 3 12:00 | Oct 10 15:15 | pass |
| Sydney 02:30 | Sep 26 16:31 | Oct 10 15:30 | same error |
| Sydney 02:30 | Oct 3 12:00 | Oct 10 15:30 | pass |
| Berlin daily 02:30 | Mar 28 22:00 | Mar 30 00:30 | pass |
| New York daily 02:30 | Mar 8 05:00 | Mar 9 06:30 | pass |
| Berlin Sun/Wed 02:30 | Mar 22 01:31 | Mar 25 01:30 | pass |
| Jamaica 09:00 | Dec 6 14:00 | Dec 13 14:00 | pass |
| Kathmandu 09:00 | Dec 6 03:15 | Dec 13 03:15 | pass |
| Berlin 02:30 overlap | Oct 25 00:45 | Nov 1 01:30 | Oct 25 01:30 (known cycle 002 mechanism) |

All fixtures use 2026. 16 independent function invocations, 10 pass/6 fail; five failures are one new horizon mechanism, sixth is the earlier overlap mechanism. The source promises skip nonexistent local time to next allowed day but bounds search to eight calendar days; a weekly gap may require fourteen calendar days. Proposed Medium severity for schedule continuity, not demonstrated worker interruption or production incident. Corrective handoff: use existing local-time owner and existing nextLocalRunAt suite, cover strict equality and post-occurrence, positive neighboring weekly/daily/multiple-day schedules, 30-minute DST, and preserve first-instance semantics. Reconcile a sufficient bounded horizon with the documented schedule contract rather than silently treating an unavailable occurrence as completed. Do not change schedule policy or create separate scheduler. Distill: derive search/retry horizons from full recurrence and skipped-state semantics; test immediately before, at and after lifecycle transitions, not merely close to an exceptional calendar day. Evidence-only refinement, no active skill change.

### Access and continuity
Fresh read-only production HEAD at 2026-12-08T03:09:03Z exit 6 DNS, no HTTP response. Node v22.16.0, psql not found. Browser not retried after previous insufficient credits; native role/build/MCP, isolated DB target and locator/requirements/skills/cases/defects remain unverified. No actual UI/API/DB, installed archive, full audit CLI or full-team review. Cumulative ordinary isolated/comparative invocations 949 (933+16), no new requirement coverage/AI score. No competing product fix, production write, hosted dispatch, protected merge/deploy or native synchronization. Next: scheduler correction handoff and retest both mechanisms, #415 installed compatibility and audit decision correction when available, actual DB/consumer/governed approvals. Existing Development and Assurance Watch ownership retained.


## Independent QA cycle 019 — 2026-12-07, 22:54 Jamaica
### Contradictory semantic rule captures — independent #416 regression
Reconciled open queue #416/#415/#414/#413/#412/#411/#407/#240/#191/#155, prior baseline, AGENTS.md and #416 DISC-04/05, FR-118/119/124, T-426/457/458 handoff and existing qa-semantic-reliance.spec.ts diff. #416 reuses merged #386/#404 validator owner; no duplicate suite, production edit or competing source fix. #415 sole dependency owner: committed candidate 831b14fab7071a2ac3990f801b3b6c5352e11d7c now has only four package/lock paths; audit-gate.mjs unchanged blob dbc1cafb1e6d34d0387366fdef14b555949843f9, so cycle 017 audit logic findings remain uncorrected. Assurance Watch comment 7504451111 reports hosted proposal 47969987672 passed actual installed normal/streaming workbook, extraction containment, production builds and 0 high/critical on both candidate trees versus 1 each baseline; not independently executed this run, committed-head qualification pending. #416 Development comment 7504999269 reports DB 872, Playwright 504, lifecycle 333, selected MCP 25, architecture 188 pass; explicitly reports core backend audit failure before changed Jest suite. Do not count these as independent tests or exact changed-suite acceptance. Scheduler correction not identified; existing handoff retained.

### Actual isolated comparative execution
Exact [base](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob bc360091e3073e85984317808d21206a6f131a3f and [candidate](https://github.com/1alextest/Tesbooboo/blob/a7b1ca83d130914b62525d118cd8607a5c6f0ec4/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob c976d64ce30bac78a5a3e62e9a635cce4b812f41. Extracted actual constants, basis/shape validators and complete assessSemanticReliance body from each revision, removed TypeScript annotations/generics/casts only, ran in isolated V8. Injected fixed synthetic 64-hex plan digest to isolate post-digest admission and actual recursive node-state evaluation; did not execute digest generation, plan validation, native source capture or candidate receipt composition. Plan has historical explicit pin, direct A/B, D supported by A OR B and E supported by D, distinct rule revisions. Independently authored expected exact outcome vectors and reason codes, verified no authority/coverage/execution assertion on every evaluated result. Tags: unit, data integrity, semantic state, negative, metamorphic, regression. No AI-generated reasoning or actual consumers.

| Control group | Base pass | Candidate pass |
| --- | ---: | ---: |
| All 3 dispositions x current/legacy/historical/other/blank/foreign nested bases (18) | 12 | 18 |
| Stale downstream-only observation, both orderings (2) | 0 | 2 |
| Duplicate current/mixed, wrong digest/node revision, direct node, extra field, invalid state-revision combinations (8) | 8 | 8 |
| Missing D/E/both, changed rule revision, reverse ordering, matching different enclosing capture, empty capture, non-array (8) | 8 | 8 |
| Alternate support, both changed, both unavailable, receipt mismatch (4) | 4 | 4 |
| Total | 32/40 | 40/40 |

80 comparative invocations. Eight base failures: six historical/other explicit nested pins across admitted/revoked/unavailable dispositions, and two downstream-only stale observations (D current, E stale, both orderings). Base returned evaluated node vectors despite contradictions; candidate returns exactly unavailable/invalid_rule_observations in all eight. Current and scope-only legacy controls still evaluate correctly, including historical plan vs current read, and missing or changed rules propagate state without granting authority. No candidate failures or new defects. Scope-only legacy witness is preserved per existing contract; matching another enclosing capture is valid at this pure evaluator boundary only, not proof of current authenticated native capture. No claim that historical plan digest binds optional revision, or that actual graph consumers withdraw stale conclusions. Existing principle already covers contradictory contextual pins; extend evidence for downstream and order invariance rather than create duplicate skill. Full Jest selection, authentic capture, real SHA-256, candidate composition and native rule reader remain required.

### Access and continuity
Read-only production HEAD at 2026-12-08T03:54:04Z returned curl exit 6 DNS, no response/build/role. Read-only Browser Use attempt returned insufficient_credits before execution. Node v22.16.0 and TypeScript compiler available; psql, Playwright, unzipper, ExcelJS not available in runtime. No verified isolated DB or native Tesbo MCP; requirements, skills, locator ledger, defects and case reconciliation limited to repository/prior evidence, no native synchronization or full-team review. Cumulative ordinary isolated/comparative invocations 1029 (949+80), not distinct requirements or cases. No production writes, duplicate PR, protected merge/deploy, competing source or lockfile edits, hosted dispatch or unauthorized activation. Next: #416 exact repaired combined tree explicitly execute changed Jest suite; #415 committed dependency qualification and audit gate owner correction; both scheduler fixes; real downstream consumer, governed approval and authenticated application verification.


## Independent QA cycle 020 — 2026-12-07, 23:55 Jamaica
### Full audit gate CLI boundary — producer termination integrity
Reconciled open queue #416/#415/#414/#413/#412/#411/#407/#240/#191/#155; prior baseline cycles 017/019, AGENTS.md, CLAUDE.md, existing scripts/audit-gate.test.mjs, original audit owner #136 and focused PR search. #415 exact head 1484473b5a6e5a557aa4f3b3493f9d17081f7589 includes four package/lock paths plus scripts/backend-toolchain-security.test.mjs, scripts/frontend-content-security.test.mjs and shared scripts/workbook-dependency-contracts.mjs (blob 0cf942baa86518ff51fa6a1a3253c79786a725a7). Assurance Watch reports previous dependency-only composed checkout a265e79b passed 13/13 workflow groups, both audits zero high/critical/exception, backend 3452 passed/988 skipped. Latest #415 comment reports current core run 47984517622 frontend job 147201570035 failed positive stream-extraction control ENOENT out/valid.txt immediately after pipeline completion; other listed controls and backend audit passed. Completion-event explanation remains hypothesis, not proven package defect; existing owner addressing, no competing change. #416 exact head a7b1ca83 unchanged, changed Jest suite still not evidenced after audit failure. #415 audit-gate.mjs blob still dbc1cafb1e6d34d0387366fdef14b555949843f9; cycle 017 findings uncorrected. Extend same audit owner with actual CLI subprocess-boundary tests, not a new issue per fixture.

### Independent actual CLI execution
At 2026-12-08T04:55 UTC access checks; Node v22.16.0 Linux. Retrieved [exact source](https://github.com/1alextest/Tesbooboo/blob/1484473b5a6e5a557aa4f3b3493f9d17081f7589/scripts/audit-gate.mjs), copied to isolated temp path, git hash-object matched dbc1cafb1e6d34d0387366fdef14b555949843f9 byte-for-byte. No source modifications, actual main, spawnSync, JSON parsing, filesystem report output, scoped exception read, gate evaluation and process exit exercised. Each fixture creates separate temporary target, synthetic exception JSON, fixture stdout and executable npm shim ahead of PATH only for child gate process. Shim records PWD and argv, emits supplied JSON/text, exits with chosen status or SIGTERM to itself. Assert exact target/argv audit --json and saved report equality whenever present; no real registry traffic, no actual exception or package edits, no credentials. CLI args: node audit-gate.mjs --dir <temp-target> --scope root --exceptions <temp-exceptions.json> --json-output <temp-result.json>. Synthetic reports use npm audit v2 with vulnerability map and severity metadata, synthetic package and GHSA-aaaa-bbbb-cccc, no real dependency. Ordinary accepted status 1 is a policy-specific advisory result (low/moderate or exact scoped exception); do not indiscriminately reject every nonzero status. Fail-closed oracle requires rejecting a terminated/failed producer (status 2/127 or signal) even with parseable favorable stdout. Explicit error or malformed report also fails. One clean-report/status 1 case is characterization only pending exact npm exit contract reconciliation, not a confirmed failure.

| Synthetic subprocess result | Expected gate exit | Actual gate exit | Verdict |
| --- | ---: | ---: | --- |
| Clean report, status 0 | 0 | 0 | pass |
| Moderate report, status 1 | 0 | 0 | pass |
| Low report, status 1 | 0 | 0 | pass |
| Recognized high report, status 1 | 1 | 1 | pass |
| Recognized critical report, status 1 | 1 | 1 | pass |
| Recognized high with scoped synthetic valid exception, status 1 | 0 | 0 | pass |
| Same exception in foreign scope | 1 | 1 | pass |
| No stdout, status 2 | 1 | 1 | pass |
| Malformed stdout, status 2 | 1 | 1 | pass |
| Explicit audit error JSON, status 2 | 1 | 1 | pass |
| Clean JSON, status 2 | 1 | 0 | fail, new mechanism |
| Clean JSON, status 127 | 1 | 0 | fail, new mechanism |
| Clean JSON then SIGTERM | 1 | 0 | fail, new mechanism |
| Moderate JSON, status 2 | 1 | 0 | fail, new mechanism |
| High JSON with scoped exception, status 2 | 1 | 0 | fail, new mechanism |
| High JSON without exception, status 2 | 1 | 1 | pass, advisory itself blocks |
| Unrecognized high advisory URL, status 1 | 1 | 0 | fail, cycle 017 retest |
| Empty map with metadata high=1, status 1 | 1 | 0 | fail, cycle 017 retest |
| Impossible synthetic expiry 2099-02-30, status 1 | 1 | 0 | fail, cycle 017 retest |
| Clean JSON, status 1 | unresolved | 0 | observation only |

20 actual CLI invocations, 19 verdict-bearing (11 pass, 8 fail) + 1 exploratory observation. Five new failures are one adjacent mechanism: runAudit ignores spawnSync status/signal/error whenever stdout parses; failed producer can become successful security verification. The clean, moderate and excepted fixtures returned gate exit 0 and retained parseable report, while signaled producer did not complete normally. Three failures reproduce known evidence-admission/date findings at full CLI boundary. Proposed high assurance-integrity priority, conditional on abnormal producer output; not a demonstrated registry behavior, current vulnerability or actual attack. Do not weaken audit gate or reduce threshold, do not add exception. Correct with existing audit owner and existing test file, validate actual npm exit semantics including advisory-only status, retain explicit failure status/termination evidence and distinguish parsing from successful completion. Test tags security, integration (local subprocess and filesystem), CLI contract, negative/positive and regression. Distill: successful data decoding is not proof that its producer completed successfully; require a completion witness appropriate to the producing protocol, especially before declaring consequential verification complete. Existing candidate principle refinement only, no activation.

### Access and continuity
Fresh production HEAD 2026-12-08T04:55:29Z curl exit 6 DNS, git ls-remote DNS failed, npm view unzipper@0.12.5 EAI_AGAIN at 04:55:59Z. Fresh read-only Browser Use returned insufficient_credits before navigation. Node v22.16.0/TypeScript available; psql, Playwright, installed ExcelJS/unzipper unavailable. No authenticated role/build, isolated DB, native MCP or current native case/requirements/locator/skills/defects reconciliation. No independent installed archive verification, actual npm registry audit, production UI/API/DB, full-team review, actual consumer propagation or AI reasoning score. Cumulative ordinary verdict-bearing invocations 1048 (1029+19), one new exploratory invocation tracked separately. Existing #407 evidence only, no production writes, no competing product or lockfile fix, no new exception, no duplicate PR, no protected merge/deploy or native synchronization. Next: #415 actual installed extraction completion retest and exact combined qualification, audit owner correction including producer status and existing admission/date findings, #416 explicit Jest selection, both scheduler fixes, real governed approvals and semantic consumers.


## Independent QA cycle 021 — 2026-12-08, 00:56 Jamaica
### Direct-to-rule capture consistency and shared security qualification
Open queue reconciled #416/#415/#414/#413/#412/#411/#407/#240/#191/#155, previous cycles 019/020, current #416 and #415 PR bodies/diffs/handoffs, existing qa-semantic-reliance.spec.ts candidate blob b7a6b3d404b0797bc062c05d6c890180e9a3229c. #416 advances existing semantic owner; do not duplicate its test suite or modify source. #415 exact head d73ccf480761ad24d94fcd992b44f367473f9c7d changes shared extraction test helper to await documented Extract close in addition to pipeline; no competing dependency changes. Independently retrieved workflow metadata and actual hosted jobs 147230032855/147230032995: all 13 workflow groups completed success on #415 head; backend/frontend audits zero high/critical and zero exceptions, each tree passes installed workbook ordinary/streaming, stream and directory extraction controls (3/3). Backend 3452 passed/988 skipped, 149 suites passed/22 skipped, baseline qa-semantic-reliance.spec.ts PASS; this is not #416 candidate Jest evidence. Hosted logs https://github.com/1alextest/Tesbooboo/actions/runs/47993164124 ; no independent installed archive execution. Cycle 017/020 gate correction and both scheduler corrections not evidenced in current open queue; retain prior handoffs. No gate waiver.

### Independent isolated execution
Exact [previous candidate](https://github.com/1alextest/Tesbooboo/blob/a7b1ca83d130914b62525d118cd8607a5c6f0ec4/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob c976d64ce30bac78a5a3e62e9a635cce4b812f41 and [current candidate](https://github.com/1alextest/Tesbooboo/blob/0269db0a8772f8d04365604552996201678083bd/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob 89843552b799fbd0da2a3d5a6438bfcad42cb951. Execute retrieved constants, envelope validators and complete assessSemanticReliance body in isolated V8 with TypeScript annotation/generic/cast erasure and fixed synthetic 64-hex digest replacing digest generation. Independent exact outcome oracle for A/B direct, D=A OR B, E=D, historical plan/current capture; assert exact failure reason or complete state vector and absence of authority/coverage/execution assertions. 30 identical controls per revision:

| Control group | Previous pass | Current pass |
| --- | ---: | ---: |
| Three direct states x current/legacy/historical/other pin against current rule read | 6/12 | 12/12 |
| Mixed/same/legacy explicit captures without rule read, both orders | 4/6 | 6/6 |
| Three coherent and three contradictory nested rule dispositions | 6/6 | 6/6 |
| Empty rule read still pins capture; contradictory unavailable unused alternative | 0/2 | 2/2 |
| Current alternate, both stale, historical-plan/current observations, no direct observations | 4/4 | 4/4 |
| Total | 20/30 | 30/30 |

Ten discriminating failures corrected. The six stale direct-state controls previously returned evaluated results instead of invalid_observations; mixed captures accepted in both orders, even empty rule read did not constrain direct capture, and contradictory unavailable alternate could be masked by another current alternate. Current candidate rejects all ten, preserves known valid neighboring results, legacy scope-only behavior and previous nested-pin correction.

Separately executed exact retrieved assessSemanticRelianceFromCandidates bridge body with TS erasure, controlled digest/view/review/nomination/diagnostic substitutes and evaluator observation spy; assert exact handoff basis revision, preserved diagnostic state, receipt count, directBasis count, and no evaluator invocation for foreign rule capture. 6 fixtures each:

| Bridge control | Previous | Current |
| --- | --- | --- |
| Historical plan/current view/current rule read, current and stale diagnostics | fail: historical pin | pass |
| Historical plan/current view/no rule read | fail: historical pin | pass |
| Legacy plan/current view | fail: missing current pin | pass |
| Current plan/current view | pass | pass |
| Foreign rule read rejected before evaluator | pass | pass |
| Missing receipts preserve unknown diagnostics without fabricating observations | pass | pass |

72 comparative invocations (36 per revision); 23/36 previous vs 36/36 current, 13 discriminating failures corrected, no new defect within executed scope. Bridge spy is NOT an integrated evaluator run, actual candidate digest, actual source read, receipt authentication, or native evidence proof. Exact previous candidate is incremental baseline, not development. Existing spec contains overlapping direct pin and mixed order controls; extend principle in evidence, no competing tests. Distill/reuse: when composing independent reads, a historical plan identifies what must be checked, not when/where the new observation was made; every explicit current capture must be coherent before interpreting states or alternate support, including unavailable observations. Preserve legacy scope-only semantics without treating them as authentication. Test types unit, data integrity, state, negative, metamorphic, service handoff. No active skill change.

### Access and continuity
Fresh read-only production HEAD at 2026-12-08T05:56:47Z curl exit 6 DNS; Git checkout also failed DNS. Node v22.16.0/tsc available; psql absent. Fresh read-only Browser Use request returned insufficient_credits before navigation. No authenticated UI/API/MCP, role/build, authorized isolated DB or native locator/requirement/case/defect/skill reconciliation. No full-team review, actual native semantic consumer invalidation, real SHA-256 in harness, exact #416 native Jest, or AI reasoning accuracy established. Cumulative ordinary verdict-bearing isolated/comparative invocations 1120 (1048+72), not unique cases, requirement coverage or acceptance. #415 exact-head hosted pass observed separately; no production writes, security exceptions, competing implementation edits, protected merges/deployments, hosted dispatch, or native sync. Next: qualify repaired combined #416 tree explicitly with changed Jest suite, confirm audit-gate owner correction, both scheduler defects, actual governed approval/consumer behavior and authenticated app regression.


## Independent QA cycle 022 — 2026-12-08, 01:55–01:58 Jamaica
### Actual cryptographic plan receipt verification — #416 (DISC-04/05, FR-118/119/124)
Reconciled open queue #416/#415/#414/#413/#412/#411/#407/#240/#191/#155, prior cycle 021, existing semantic test owner qa-semantic-reliance.spec.ts (blob b7a6b3d404b0797bc062c05d6c890180e9a3229c), #416 head 0269db0a8772f8d04365604552996201678083bd unchanged and #415 head d73ccf480761ad24d94fcd992b44f367473f9c7d still open. Reuse existing plan digest owner; prior reliance evaluation tests substituted fixed plan digest, so independently exercise actual crypto and receipt validation, not another synthetic evaluator matrix. Native Jest existing coverage includes order, exact identities and legacy/native scope; no competing test edits. #416 core code quality run 47996348334 has frontend and backend failed at high/critical-advisory gates (jobs 147240509082 and 147240509443); actual retrieved logs show GHSA-2756-j7rr-9464 in unzipper on each, one blocking advisory and zero exceptions. Other ten reported workflow groups succeed. No #416 candidate semantic Jest execution evidenced in these logs; #415 previously passed but not integrated into #416, no waiver or duplicate CI recovery. Security gate evidence/expiry/producer findings and scheduler corrections still not shown in open queue.

### Independent actual Node.js and Python cryptographic control execution
Retrieved exact [qa-semantic-reliance.ts](https://github.com/1alextest/Tesbooboo/blob/0269db0a8772f8d04365604552996201678083bd/Tesbo-Backend-Nest/src/behavior-graph/qa-semantic-reliance.ts) blob 89843552b799fbd0da2a3d5a6438bfcad42cb951. Extracted actual createHash import and contiguous block from const MAX_NODES through semanticReliancePlanDigest end; source copied into temporary TS module with no functional changes. Source excerpt length 3943 JS code units and FNV-1a 32-bit 4e6388ca matched independently retrieved excerpt; local SHA-256 5d3e3e453bbd3c8c621753ac4c26183cc62fd70cee5fe4f9621deb2781b10077. Not a complete source blob cryptographic comparison. Execute on Node v22.16.0 using --experimental-strip-types --no-warnings, actual node:crypto SHA-256 and UTF-16LE encoding, no digest substitute or crypto mock. Independent Python hashlib SHA-256 oracle over explicitly specified canonical tuples serialized as compact JSON, including explicit escaping of lone UTF-16 surrogate code units. Synthetic fixtures only, no application/DB/auth. Assert exact hash equality or exact null; unexpected throw is failure. Fixture data SHA-256 0dea8f796dced1ae0191f98b685b5dcf77cd0bb8b0b27e8787759c0e85397920; result JSON SHA-256 8134f78cfd92056d7e90ca7307d778b4280c65d4801adf2720c8640ca42f962b; temporary artifacts not stored in repo, hashes provided for local execution provenance not downloadable evidence.

| Control group | Count | Result |
| --- | ---: | --- |
| Canonical receipt, empty complete inventory, historical/current optional capture pin, changed project/scope/method, reversed node/alternative order, changed rule/premise revision | 11 | 11 pass |
| Exact ID encoding: composed/decomposed e acute, astral emoji, lone D800/D801 surrogates, replacement character, embedded NUL, quote, backslash, newline, fullwidth A, ASCII A, 512 ASCII code units, 256 emoji; canonically similar IDs together | 15 | 15 pass |
| Node maximum 100 and 101 rejection | 2 | 2 pass |
| Partial/unknown inventory, extra plan/basis/direct/premise fields, blank capture, duplicate ID, uppercase/short revision, 513 ASCII units, 257 emoji, leading whitespace, empty supports/set, duplicate premise identity, duplicate reversed support, 9 alternatives, 9 premises, null/array plan, null node | 22 | 22 pass |
| Edge maximum 512 and 513 rejection | 2 | 2 pass |

52 independent actual function calls, 52 pass, 28 exact independently computed SHA-256 matches, 24 null rejections. No new defect. Canonical reproducibility example: basis {projectId:"synthetic-project",scopeFingerprint:"scope-1",methodRevision:"m1"}; complete plan A direct revision 'a' repeated 64, B direct revision 'b' repeated 64, D derived revision 'c' repeated 64, ruleRevision "r1", alternative singleton premises A then B with corresponding revisions. Expected and actual hash 03cc2f9ba427c0b2cb06e1ccf3a5137988ae0edf742a4152fef37da27e8291b6. Independent payload is ["tesbo-semantic-reliance-v1",["synthetic-project","scope-1","m1"],[["direct","A",a64],["direct","B",b64],["derived","D",c64,"r1",[[["A",a64]],[["B",b64]]]]]] serialized compactly and hashed UTF-16LE. Edge fixture: eight distinct derived nodes, each eight alternatives of eight exact unique premises (IDs i-j), then a ninth node with one additional edge to reject 513. The digest permits unknown premise references and empty complete inventory; these are structural receipt tests, not evidence that such a plan has usable support. Optional capture revision is deliberately not bound by this version's historical digest; existing contract rechecks current capture separately. Do not interpret matching receipt as authenticated owner or observation. Distill/reuse: verify exact canonical receipt bytes and identity boundaries using an independent implementation; validate cryptographic binding separately from authority, admissibility and current observation coherence. Test types unit, contract, data integrity, boundary, metamorphic. Existing principle extended in evidence only, no activation.

### Access and continuity
Fresh production HEAD at 2026-12-08T06:55:11Z curl exit 6 DNS; git ls-remote DNS failed. Fresh read-only Browser Use returned insufficient_credits before navigation. Node v22.16.0/tsc available, psql absent. Native role/build/MCP, isolated DB target, requirements/cases/defects/locator/skills remain unreconciled; no native synchronization, full-team review or actual UI/API/DB execution. Current excerpt cryptographic controls improve receipt test evidence but do not retroactively qualify prior fixed-digest evaluator runs or demonstrate actual AI reasoning. Cumulative ordinary verdict-bearing independent invocations 1172 (1120+52); not unique cases or requirement coverage. No new competing tests, security exceptions, production writes, hosted dispatch, protected merges/deployment. Next: #415 combined qualification under existing PR owners, explicit #416 changed Jest suite, real native consumers/governed approval and scheduler/security gate corrections. For production coverage need working network/browser session with authorized read-only project identity; for mutation/concurrency require authorized isolated QA database and synthetic accounts.


## Independent QA cycle 023 — 2026-12-08, 02:55 Jamaica
### Zyra trace source identity and disclosure routing — #418/T-462
Reconciled open queue #418/#417/#416/#414/#412/#411/#407/#240/#191/#155 and cycle 022. #415 and #413 verified closed/merged via PR metadata; #416 head f69ca9e87252d61f50d4a3930f91450c70b31cd7 is now based on fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad (shared correction integrated into base); native exact-head semantic suite not independently verified. At that base audit-gate.mjs blob dbc1cafb1e6d34d0387366fdef14b555949843f9 and local-time.ts blob 6eb390b4c9f36022810c2669cb2d92e314d5826a remain identical to prior failing implementations: corrections outstanding. #417 research owner describes signed-in observation and KBU-80 hosted regression, not this team's execution. #418 head 71660b6d52c84a57af3bdcbe109f3972f337596c adds trace source identity, exact snapshot viewer, current-source disclosure fences and two ZYU-TRACE-SOURCES Playwright cases in existing e2e/ui/zyra.spec.ts. Existing zyra-turn-context.spec.ts covers typed duplicate titles, legacy labels and malformed version metadata. Read docs/zyra-agent-behaviour.md candidate contract and changed file inventory; prioritize actual independent source routing controls, not another semantic matrix. No competing product edits or new suite.

### Independent isolated execution
Candidate [page.tsx](https://github.com/1alextest/Tesbooboo/blob/71660b6d52c84a57af3bdcbe109f3972f337596c/Tesbo-Frontend/app/(app)/projects/%5Bid%5D/agents/zyra/page.tsx) blob a071648e5ccd1fed9afd919a4b46bebf9ae5048e and [ZyraContextDrawer.tsx](https://github.com/1alextest/Tesbooboo/blob/71660b6d52c84a57af3bdcbe109f3972f337596c/Tesbo-Frontend/components/agents/ZyraContextDrawer.tsx) blob 3cb26425eb93fb859bac160af33823f1a33d959d. Executed retrieved SOURCE_UUID and traceKnowledgeSource function in isolated V8 with TS signature erased; extracted actual async load() body from SourceDrawerContent and invoked with synthetic API functions, signal object, ApiError class and state spy, replacing cancelled reads with equivalent test-controlled predicate. No React renderer or real abort controller, no HTTP or actual permission change. Independent oracle specifies exact returned identity or null; loader checks exactly one call to the correct endpoint abstraction with exact arguments and expected terminal state kind (or no state after simulated cancellation). All fixture IDs synthetic, canonical lowercase UUIDs, no user content. Test types unit, functional routing, data integrity, negative, state. Phase 1: supply trace item; verify typed identity and version or non-navigable label. Phase 2: open selected identity via loader; verify correct version/current/file lookup and error classification without fallback. Phase 3: simulate cancellation; verify no late state assignment.

| Control group | Result |
| --- | --- |
| Exact/current document, same title different document, same ID different type, empty title fallback | 5/5 |
| Legacy title, invalid type, missing/invalid/array ID | 5/5 |
| Blank/null/invalid/numeric/whitespace version and version on file | 6/6 |
| Exact version, wrong version, wrong parent | 3/3 |
| Version endpoint 401/403/404/410 unavailable; 429/500/503 error | 7/7 |
| Current document exact, wrong ID, wrong project, 403, 503 | 5/5 |
| Current file exact, wrong ID, wrong project, 403, 503 | 5/5 |
| Simulated cancelled exact-version success/failure | 2/2 |

38 invocations, 38 passed; 16 parser and 22 loader controls. Every loader made exactly one expected call, no fallback to latest version. Exact version response verified documentId + version id; current document/file verified projectId + record id. Cancellation predicate suppresses both success and error state assignments. No new defect within executed scope. This does not verify persisted trace provenance, actual response body rendering, accessibility, React remount/abort timing, SQL authorization/transaction lock, response caching, actual API/MCP or native user workflow. Existing #418 authors report local/hosted checks in PR description; not counted as independent evidence. Distill/reuse: verify exact source identity and version through both routing and response reconciliation; distinguish unavailable historical evidence from transient failures, never silently substitute a current record for missing historical evidence. Evidence-only refinement, no activation.

### Access and continuity
Fresh read-only production HEAD 2026-12-08T07:55:09Z exit 6 DNS; Node v22.16.0, psql unavailable. Connected browser list attempt returned requires originating browser context. Public read-only Browser Use attempted in same parallel batch, batch threw before its result was recoverable; no confirmed navigation or browser outcome. Native role/build, authenticated MCP, isolated QA DB, native requirements/cases/defects/skills/locator ledger still unreconciled. No native synchronization or full-team review. Cumulative ordinary verdict-bearing isolated/comparative invocations 1210 (1172+38), not unique test cases or requirement coverage. No production writes, competing implementation changes, security exceptions, hosted dispatch, protected merges/deployment. Next: exact-head #418 two-account ZYU-TRACE-SOURCES and native disclosure integration, #416 candidate Jest after shared repair, actual semantic consumer correction, governed approvals, scheduler/audit-gate outstanding corrections. Need working browser session with authorized read-only project identity and authorized isolated QA environment with designated synthetic accounts for mutation/concurrency.


## Independent QA cycle 024 — 2026-12-08, 03:56 Jamaica
### Zyra native knowledge file disclosure — post-storage authorization and identity fence (#418/T-462)
Reconciled open queue #418/#417/#416/#414/#412/#411/#407/#240/#191/#155 and prior cycle 023. #418 exact head 71660b6d52c84a57af3bdcbe109f3972f337596c unchanged, #416 head f69ca9e87252d61f50d4a3930f91450c70b31cd7 unchanged; both based on fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad. Read #418 changed file inventory, docs/zyra-agent-behaviour.md blob bd97315eb40dd6b294df683a67c1a7d69cda8e07, existing knowledge-document-governance.spec.ts blob 727aeea2ceda8fd417af5f28721b045ceb37f156, and knowledge-document-writes.db.spec.ts blob 5914a6963d2a2063dcc122fae7af0922f4462443. Existing owners cover URL withholding on membership/workspace withdrawal and native document/file read token revocation. Extend independent controls into both plaintext and signed URL delivery, exact identity changes and failure paths rather than duplicate a committed suite. Prior audit gate and scheduler corrections not evidenced in current open queue; no retest of unchanged known failures. No hosted result newly verified this cycle.

### Execution method and oracle
Exact candidate [legacy.service.ts](https://github.com/1alextest/Tesbooboo/blob/71660b6d52c84a57af3bdcbe109f3972f337596c/Tesbo-Backend-Nest/src/legacy/legacy.service.ts) blob b8c4fdef9f64c9acae941687c67f178edee1a028. Extract actual readKnowledgeSource, kbFile, getKnowledgeFileAccess, knowledgeFileStorageAccess and KB_PLAINTEXT_EXTENSIONS; erase method signature TS annotations/private modifier only; execute in isolated V8. Synthetic ingress/authority/token checks, transaction/query runner, storage exists/getBuffer/getAccessUrl, exception classes and UUID predicate. Model changes between first and second read (not real concurrent timing). Independent oracle asserts exact result category, synthetic URL or bytes identity and filename/MIME, scoped query arguments and live-row predicate, token checks before each read, no storage access for initial denial, and storage I/O outside first and second transaction. Positive/late-state controls require second transaction after storage. No actual SQL, actual token implementation, real signed URL, file byte buffer, browser rendering or production account. Test types: service-level functional, security/RBAC control flow, state, negative, boundary, data integrity, simulated integration.

| Phase / explicit action | Expected observable result | Count / verdict |
| --- | --- | --- |
| Request authorized download, plaintext inline preview, binary inline preview and authorized token download | exact selected representation; second read after storage; both token fences when applicable | 4/4 pass |
| Request with missing user, ingress denial, first authority denial or first token denial | deny, no storage access | 4/4 pass |
| Request absent record, foreign organization, invalid ID or missing storage key | not found, no storage access | 4/4 pass |
| Request missing object, failed plaintext read or failed URL preparation | not found for unavailable object/bytes; propagate URL preparation failure; no release | 3/3 pass |
| Withdraw authority while preparing URL or plaintext bytes; revoke token while preparing URL | second read denies, no prepared response released | 3/3 pass |
| Delete record or change organization during storage | second read not found, no prepared response released | 2/2 pass |
| Change storage key, original filename or MIME during storage | conflict, no prepared response released | 3/3 pass |
| Change unrelated title during storage | exact original representation still permitted | 1/1 pass |

24 invocations, 24 passed. Example event trace for authorized token download: user → ingress → begin1 → authority1 → token1 → read1 → end1 → exists → url → user → ingress → begin2 → authority2 → token2 → read2 → end2. Token revoked after URL preparation ends at token2 → end2 with no read2 or returned URL. Plaintext withdrawal ends at authority2 → end2 with no returned bytes. No new defect identified in these controls. Does not demonstrate revocation of already-issued signed URLs, actual current membership enforcement, real DB transaction locking or storage availability; not a security acceptance verdict. Distill/reuse: separate preparation from disclosure; after an asynchronous operation, revalidate current eligibility and representation identity before release, without holding scarce transactional resources through remote I/O. This is an evidence-only refinement of existing current-authority-after-wait principle, not a duplicate skill or activation.

### Access and continuity
Fresh production HEAD 2026-12-08T08:56:17Z failed DNS (curl exit 6); Node v22.16.0, psql unavailable. Fresh read-only cloud browser result insufficient_credits before navigation, no screenshots or authenticated state. Native role/build, isolated QA database, MCP and native requirements/cases/defects/skills/locator ledger unavailable. No native synchronization or full-team review. Cumulative ordinary verdict-bearing independent invocations 1234 (1210+24), not unique cases, execution coverage or AI reasoning accuracy. No product edits, production writes, new security exceptions, hosted dispatch, protected merge or deployment. Next: actual two-account #418 source navigation and native membership/token withdrawal tests, #416 changed Jest and downstream consumer invalidation, governed approval integration, audit gate and scheduler corrections. Need authorized read-only browser identity with connectivity and isolated QA database/synthetic accounts for real mutation/concurrency.


## Independent QA cycle 025 — 2026-12-08, 04:55 Jamaica
### Retrieved passage/version correspondence across hybrid retrieval (#418/T-462)
Reconciled open queue #418/#417/#416/#414/#412/#411/#407/#240/#191/#155, AGENTS.md, CLAUDE.md and prior cycle 024. Heads #418 71660b6d52c84a57af3bdcbe109f3972f337596c, #416 f69ca9e87252d61f50d4a3930f91450c70b31cd7, #414 97a9364287e825f6aae24b9a3f6d0e505f72b871, #412 1699025da762b1b370a0614c7a64bd9931842387; common base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad. No new audit/scheduler correction: development audit-gate.mjs blob dbc1cafb1e6d34d0387366fdef14b555949843f9 and local-time.ts blob 6eb390b4c9f36022810c2669cb2d92e314d5826a remain unchanged. Reviewed #418 changed paths, docs/zyra-agent-behaviour.md exact-viewer contract, rag-retrieval.service.spec.ts patch (already covers one ANN/FTS different-version case), knowledge-document-revision.ts blob f8a1e4e951fb365aa3840063bfcc2847b7707183, and existing retrieval constants. No new parallel test suite. Focus upstream provenance before the viewer and disclosure fences covered in cycles 023–024.

### Independent isolated execution
Exact [rag-retrieval.service.ts](https://github.com/1alextest/Tesbooboo/blob/71660b6d52c84a57af3bdcbe109f3972f337596c/Tesbo-Backend-Nest/src/rag/rag-retrieval.service.ts) blob 081a76790628d7afc8ca6dc49435c45cca20c9e8. Extract actual fuse and budgetToItems methods; erase private/type annotations and generic only; isolated V8 with actual constants RAG_RRF_K=60 and RAG_PASSAGE_CHARS=1600. Inputs model separately completed ANN and FTS reads, including different reviewed-version pins. For keyword-only sources, the harness assigns fullText as a single passage to model short-text selection (actual passage-selection function not executed). Synthetic IDs A/B, v1/v2/v3 and content, no actual document or provider access. Oracle: explicit ordered expected tuples of source type, source ID, version or absent property, passage bytes and heading; compare returned tuples and absence of versionId on live sources. Count one invocation of fusion + budget projection per fixture, not separate internal calls.

| Phase/action and observable expected result | Result |
| --- | --- |
| Fuse ANN-only v1 and FTS-only v2 independently; retain each actual content/version pair | 2/2 |
| Fuse same document, ANN historical/FTS later, ANN later/FTS historical, ANN live/FTS reviewed, ANN reviewed/FTS live, same version; preserve ANN passage and its own pin, never borrow FTS pin | 5/5 |
| Supply duplicate titles and same ID across document/file types via ANN and FTS; keep typed identity separate | 3/3 |
| Supply multiple same-version chunks, reverse order, exceed chunk admission budget; retain best chunk/heading, append fitting chunks only and maintain pin | 3/3 |
| Supply live document and file; omit version field | 2/2 |
| Fuse competing and unrelated sources; verify ordering plus exact passage/pin association | 2/2 |
| Limit output to one source, zero sources, zero budget, truncate one passage, or supply empty results; verify selected tuple/empty response | 5/5 |

22/22 passed. Example ANN document A/v1 content "old" plus FTS A/v2 content "new" returns A/v1 "old"; reversed versions retain A/v2 when ANN is v2. ANN live plus FTS reviewed does not acquire a version; reviewed ANN plus live FTS preserves reviewed pin. Rank promotion of B via later FTS v3 does not replace B's ANN v2 content or pin. The truncation fixture intentionally verifies current ellipsis convention (budget 5 -> "abcde..."); not a strict serialized-size compliance test. No new defect within tested scope. Test types unit, data integrity, contract, metamorphic, boundary, negative. Does not verify actual ANN/FTS SQL, snapshot consistency within a query, current approval, relevance quality, provider embeddings, full passage selection, persisted trace composition, browser or AI reasoning accuracy. No new hosted result verified. Distill/reuse existing provenance principle: when combining independently observed evidence for ranking or selection, preserve the identity of the actual material selected; ranking corroboration from a different revision does not change which revision supplied the passage. Evidence refinement only, no skill activation.

### Access and continuity
Fresh production HEAD at 2026-12-08T09:55:07Z failed DNS (curl exit 6), no HTTP response; Node v22.16.0 and tsc available, psql not found. Fresh read-only cloud browser returned insufficient_credits before navigation. No verified native role/build, isolated QA DB, authenticated MCP, native requirements/cases/defects/skills/locator ledger; no native sync or full-team review. Cumulative ordinary verdict-bearing independent invocations 1256 (1234+22), not unique cases/requirement coverage. No competing product edits, production writes, hosted dispatch, protected merge/deployment. Next: actual #418 two-account source trace and native retrieval/authorization integration; #416 explicit changed Jest and actual downstream consumer correction; governed approval and outstanding scheduler/security gate fixes. Need network/browser session with authorized read-only project identity and an authorized isolated QA environment/synthetic accounts for mutation and concurrency.


## Independent QA cycle 026 — 2026-12-08, 05:59 Jamaica
### Security audit gate fail-closed retest (#419)
Reconciled prior cycles 017/020/025, open queue #419/#418/#417/#416/#414/#412/#411/#407/#240/#191/#155, #419 ownership and diff (only scripts/audit-gate.mjs and its existing test owner), candidate tests blob f950fee3df62428cb7a55d35c7e0058144266c2e (22 test bodies), previous evidence and Assurance Watch comment 7513903581. No competing product or test changes. New draft #419 is correction owner for previously reported security gate findings. Tested base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad blob dbc1cafb1e6d34d0387366fdef14b555949843f9 against candidate c0ca08ee655ecf4467d9c56415661e39cf140f1c blob 042639a3bac25ce2345b6b3e6745ed5108f6134a; head at ledger update c0ca08ee655ecf4467d9c56415661e39cf140f1c. Exact [candidate](https://github.com/1alextest/Tesbooboo/blob/c0ca08ee655ecf4467d9c56415661e39cf140f1c/scripts/audit-gate.mjs). Execute actual functions from BLOCKING_SEVERITIES through runAudit in isolated V8, strip export keywords, provide synthetic spawnSync/process.platform for process tests; no filesystem/CLI/registry execution this cycle. Each fixture uses serialized synthetic audit report, independent expected allow/deny from fail-closed contract, exact scoped exceptions and fixed now 2026-12-08T10:59Z (boundary overrides below). First harness compilation failed before invocation (excluded); corrected extraction succeeded. No real advisory or waiver created. Test types security, functional unit, data integrity, boundary, metamorphic, simulated integration.

| Fixture / action (synthetic) | Expected | Base actual | Candidate actual |
| --- | --- | --- | --- |
| Clean, low, moderate | allow | allow x3 | allow x3 |
| Known high, critical unexcepted | deny | deny x2 | deny x2 |
| Exact current scoped waiver | allow | allow | allow |
| Foreign scope, expired waiver | deny | deny x2 | deny x2 |
| Impossible dates 2027-99-01, 2027-02-30 | deny | allow x2 | deny x2 |
| Exact UTC expiry 2026-12-08T23:59:59.999Z | allow | allow | allow |
| One millisecond later | deny | deny | deny |
| Unknown high URL, absent critical URL, missing transitive target, empty high via | deny | allow x4 | deny x4 |
| Array vulnerability map | deny | allow | deny |
| Null map, explicit audit error, missing map | deny | deny x3 | deny x3 |
| Moderate plus unknown high, duplicate high then low | deny | allow x2 | deny x2 |
| Duplicate low then high | deny | deny | deny |
| Empty map with high metadata=1 | deny | allow | deny |
| Valid transitive high with exact root waiver | allow | allow | allow |
| Valid transitive high without waiver | deny | deny | deny |
| Cyclic transitive references with no advisory | deny | allow | deny |
| Cycle containing recognized high advisory with waiver | allow | allow | allow |
| Critical aggregate with only waived high direct evidence | deny | allow | allow |
| Critical transitive aggregate with only waived high evidence | deny | allow | allow |
| Unknown high plus recognized waived high | deny | allow | deny |
| Two different high IDs, only one waived | deny | deny | deny |
| Empty inventory, high metadata string "0" | deny | allow | deny |
| Valid high=2/critical=0 metadata with transitive waiver | allow | allow | allow |
| Synthetic subprocess exit 2, exit 127, SIGTERM, spawn error, exit 1 empty, exit 2 moderate, exit 2 waived high | deny | allow x7 | deny x7 |
| Exit 0 clean, exit 1 moderate, exit 1 waived high | allow | allow x3 | allow x3 |
| Exit 1 unexcepted high | deny | deny | deny |

45 paired controls = 90 invocations, base 23/45 correct, candidate 43/45 correct; 20 previous/baseline failing fixtures corrected, no regression among base passing controls. All sampled prior 017/020 mechanisms corrected within synthetic function/process-control scope; actual full CLI retest not executed here. Residual severity consistency gap (two related controls; extension of existing cycle 017 finding, not two duplicate defects): use a current root waiver for a high advisory on synthetic package a (GHSA-2345-6789-cfgh, expiry 2027-01-01); direct report a.severity=critical, a.via=[recognized high advisory] OR a.severity=high with that advisory, b.severity=critical and b.via=["a"]. Candidate returns ok=true, errors=[], allowed.length=1 in both. Oracle requires an unexplained stronger aggregate to remain unresolved rather than pass on weaker waived evidence. Candidate hasBlockingEvidence checks >=high for both critical and high aggregate. Proposed high assurance priority conditional on inconsistent input; actual npm production emission of these shapes and exploitation not established. Require owner to validate npm severity aggregation semantics and either fail closed on unexplained escalation or demonstrate authoritative justification, preserve valid transitive waivers and low/moderate policy. Do not invent separate scanner, new waiver or duplicate fix PR. Distill existing strongest-evidence principle: a supported weaker severity does not explain a stronger adverse aggregate; require severity-compatible provenance before allowing reliance. Evidence-only refinement, no skill activation.

### Access and continuity
Fresh production HEAD 2026-12-08T10:59:50Z failed DNS (curl exit 6). Cloud browser read-only attempt returned insufficient_credits before navigation. Local Playwright Python installed but Chromium executable absent; attempted launch failed before navigation. Node v22.16.0 available, psql unavailable. No verified native role/build/isolated DB/MCP, native requirements/cases/defects/skills/locator ledger or synchronization. No actual UI/API/DB/registry execution, full-team review or hosted qualification independently performed. Cumulative ordinary verdict-bearing isolated/comparative invocations 1346 (1256+90), not distinct cases, requirement coverage, AI accuracy or automation reliability. No product edits, protected merges/deployments, hosted dispatch or production writes. Next: #419 owner severity-consistency response and full Node CLI/registry retest, existing scheduler correction, actual #418 and #416 integration, governed approvals. Requires browser/network and authorized isolated QA identity/environment.


## Independent QA cycle 027 — 2026-12-08, 06:51 Jamaica
### Severity-compatible transitive evidence regression (#419)
Reconciled prior cycle 026, current open queue #419/#418/#417/#416/#414/#412/#411/#407/#240/#191/#155, #419 owner and AGENTS.md. Candidate head 22214c531345af0059c4b9629a146f10b5962ccf (base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad); audit-gate.mjs blob 994919fbb9e951c00977dbc09fb51678ef8e4106, existing test owner blob ce967db6ab95d1581ffed182b2679c1c1941c7a9 adds direct/transitive critical mismatch, matching critical, unsupported cycle, and 12000-edge iterative chain controls. No duplicate suite or correction. Compare preceding #419 head c0ca08ee655ecf4467d9c56415661e39cf140f1c blob 042639a3bac25ce2345b6b3e6745ed5108f6134a to exact [latest candidate](https://github.com/1alextest/Tesbooboo/blob/22214c531345af0059c4b9629a146f10b5962ccf/scripts/audit-gate.mjs). Candidate now propagates maximum supported severity via reverse edges, capped at each intervening aggregate.
Method: actual retrieved functions BLOCKING_SEVERITIES through evaluateAudit (strip export modifiers only), isolated V8. Fixed now 2026-12-08T11:51Z, synthetic package IDs a/b/c/z; synthetic GHSA-2345-6789-cfgh exact package exceptions through 2027-01-01 only for direct blocking entries; consistent high/critical metadata counts. No real exceptions or registry data changed. Independent explicit expected gate decisions, reverse both inventory and via insertion order for each fixture. Tags security, unit, contract, semantic data integrity, metamorphic, negative and positive controls. Not full CLI/real npm or independent Security/White team review.

| Fixture (each normal and reversed ordering) | Expected | Previous correct / 2 | Latest correct / 2 |
| --- | --- | ---: | ---: |
| Critical direct aggregate, only waived high | deny | 0 | 2 |
| Critical transitive aggregate, only waived high | deny | 0 | 2 |
| Direct critical with exact critical waiver | allow | 2 | 2 |
| Critical transitive from critical | allow | 2 | 2 |
| Critical through high intermediate | deny | 0 | 2 |
| Critical through moderate intermediate | deny | 0 | 2 |
| Critical alternate direct strong path | allow | 2 | 2 |
| Critical unsupported cycle | deny | 2 | 2 |
| Critical supported cycle | allow | 2 | 2 |
| High supported cycle | allow | 2 | 2 |
| Critical cycle with high seed | deny | 0 | 2 |
| Critical advisory on high aggregate then critical dependent | deny | 0 | 2 |
| High transitive from critical | allow | 2 | 2 |
| Unrelated low advisory | allow | 2 | 2 |
| Strong seed arrives after weak path | allow | 2 | 2 |
| High through low intermediate | deny | 0 | 2 |
| Missing reference despite valid seed | deny | 2 | 2 |
| Empty inventory | allow | 2 | 2 |
| Total | | 22/36 | 36/36 |

72 comparative independent invocations, 14 preceding-revision failures corrected; no new defect or regression within sampled controls. Two cycle 026 residual controls both corrected, including reversed orders. This is a bounded functional retest of the severity mechanism, not proof that synthetic conflicting shapes occur in npm registry output, or full security qualification. Existing deep-chain native test was inspected, not executed in this independent harness. Existing principle extended: transitive evidence cannot gain strength by traversal, and a stronger alternate path must remain admissible regardless of discovery order. Evidence refinement only, no activation. Exact head hosted workflow list observed: 10 completed success, 1 in progress (Smoke and supply-chain security run 48052248591); hosted observations not independent execution, native suite verdict not established.

### Access and continuity
2026-12-08T11:51:32Z production HEAD failed DNS (curl exit 6). Local Playwright now successfully launched system Chromium 144.0.7559.96 (improvement over prior cycle), but actual navigation to dashboard failed net::ERR_BLOCKED_BY_ADMINISTRATOR, before page render/authentication; no attempt to bypass policy. Cloud browser read-only attempt returned insufficient_credits before navigation. Node v22.16.0 available; psql not found. Native role/build, isolated DB, authenticated MCP, native requirements/cases/defects/skills/locator ledger unavailable; no native sync or production UI/API/DB test. Cumulative ordinary verdict-bearing independent invocations 1418 (1346+72); no coverage or AI accuracy inferred. No new product edits, hosted dispatch, production writes, protected merge/deploy, new exception or full-team review. Next: full Node CLI/real registry qualification of #419 and exact-head smoke result, outstanding scheduler correction, #418 and #416 native integration and governed approval. Need authorized browser connectivity (administrator policy permitting target), test identities and isolated QA DB for mutation/concurrency. Do not mistake browser launch for tested application behavior.


## Independent QA cycle 028 — 2026-12-08, 07:57 Jamaica
### Raw audit report member identity and deep dependency regression (#419)
Reconciled open queue #419/#418/#417/#416/#414/#412/#411/#407/#240/#191/#155, prior 027, AGENTS.md, CLAUDE.md, living-security-engineering candidate, exact existing audit test owner (blob 04d12a678cb042a0625eda34abf385e2850b6d4e), empty exception inventory and PR #419 owner follow-up. The owner already identified duplicate JSON key admission and corrected it at 48c86315f30fd7161e023c61e7cf11de19e49997; do not duplicate defect or implementation. Owner reports prior head core-quality root 203/203, backend 3454 passed/994 skipped, frontend 123/123 and 0 high/critical in all scopes; these are prior hosted observations reported by owner, not independently executed or fresh-head qualification. Scheduler on current #419 base fd3828f4 remains blob 6eb390b4c9f36022810c2669cb2d92e314d5826a; no scheduler correction identified.

Actual source retrieved at preceding 22214c531345af0059c4b9629a146f10b5962ccf blob 994919fbb9e951c00977dbc09fb51678ef8e4106 and [candidate 48c86315f30fd7161e023c61e7cf11de19e49997](https://github.com/1alextest/Tesbooboo/blob/48c86315f30fd7161e023c61e7cf11de19e49997/scripts/audit-gate.mjs) blob bedb3afe6afa7800a98bfb17f4fa47219af50bed. Execute actual auditFromProcessResult, parseAuditJson and evaluateAudit with their dependencies in isolated V8 (remove export modifiers, omit imports/CLI entry; no invoked filesystem methods). Feed raw JSON strings and simulated normal subprocess status 0. Independently construct pairs of JSON member tokens, check each token independently decodes to same identity, then place the pair in a single object (reject) vs separate objects (allow). No duplicate keys created by serializing an already parsed object. Oracle explicitly distinguishes JSON decoded identity from Unicode normalization and case folding. Fixed now for deep graph exceptions 2026-12-08T12:57Z; no actual waivers changed. Tags security, data integrity, unit, contract, metamorphic, boundary, negative/positive controls.

| Fixture group | Previous correct | Candidate correct |
| --- | ---: | ---: |
| 14 same-object duplicate identities: ASCII, escaped ASCII, slash, quote, backslash, newline, tab, non-BMP/surrogate pair, combining sequence, lone surrogate, empty key, __proto__, constructor, NUL | 0/14 | 14/14 |
| Same 14 identities in separate array objects | 14/14 | 14/14 |
| Case-distinct, canonically equivalent but distinct Unicode, quoted key-like content | 3/3 | 3/3 |
| Duplicate separated by legal whitespace, 2048 nested arrays with duplicate object | 0/2 | 2/2 |
| 2048 nested arrays with unique object | 1/1 | 1/1 |
| Duplicate vulnerability package and escaped-equivalent top-level vulnerability map | 0/2 | 2/2 |
| Invalid trailing comma, malformed nested object, valid unique vulnerability records | 3/3 | 3/3 |
| 12000-edge graph: valid exact waiver, same reversed order, weak midpoint, unseeded cycle | 4/4 | 4/4 |
| Total | 25/43 | 43/43 |

86 paired comparative invocations, 18 prior parser failures corrected, no new defect or sampled regression. Deep graph fixtures use 12001 vulnerability records; valid critical chains in both orderings return ok=true/errors=0; weak midpoint returns ok=false/errors=5999, unsupported cycle returns ok=false/errors=12001 on both revisions. This independently exercises the deep-graph behavior, not the existing native Node test body itself. No actual registry duplicate emission or exploitation claimed. The existing raw duplicate-key finding is retested, not newly filed. Distill existing evidence-admission principle: validate uniqueness at raw input boundary before lossy parsing; compare decoded identities in the correct scope, preserve legitimately distinct keys, test escaping and deep nesting. Transfer examples: import records, signed envelopes, configuration objects and AI evidence payloads. Evidence-only refinement, no active skill change.

### Access and continuity
2026-12-08T12:57:01Z production HEAD curl exit 6 DNS; connected browser list_tabs failed because originating browser context required. Node v22.16.0 available; psql not found. Prior Chromium administrator navigation restriction and cloud insufficient credits remain last known observations, not fresh retests; no bypass attempted. No verified authorized app build, role, isolated DB, native MCP, requirements/cases/defects/skills/locator ledger or sync; no actual UI/API/DB/registry execution, native Node CLI or full-team review this cycle. Cumulative ordinary verdict-bearing independent invocations 1504 (1418+86), not unique cases or requirement coverage; AI reasoning accuracy/evidence completeness and automation reliability denominators remain unknown. No product edits, hosted dispatch, new exception, production writes, protected merges/deploy or native synchronization. Next: exact-head native Node and registry qualification of #419, scheduler correction retest, actual #418/#416 integrated consumers and governed approvals. Authorized browser connectivity/session and isolated QA identity/environment required.


## Independent QA cycle 029 — 2026-12-08, 08:53 Jamaica
### Complete audit gate CLI retest (#419)
Current open queue via recent PR listing: #420/#419/#418/#417/#416/#414/#412/#411/#407/#240/#191/#155 (12). #420 is a new separate semantic raw runtime member identity proposal, not independently tested in this cycle; keep its owner distinct. #419 head unchanged 48c86315f30fd7161e023c61e7cf11de19e49997, base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad; existing test owner and prior 026–028 evidence reconciled. AGENTS.md confirms existing draft ownership. Prior ledger and repository contracts used; native cases/requirements/skills/locator ledger unavailable, not reconciled in native system. Do not create duplicate suite or defect.

Executed complete unmodified retrieved audit-gate.mjs (12724 bytes; local git hash-object exactly bedb3afe6afa7800a98bfb17f4fa47219af50bed after correcting a transcription whitespace mismatch before execution). Node v22.16.0, npm 10.9.2, isolated temporary directory, 2026-12-08T13:53:47Z completed. No app identity or deployed build involved. For each fixture: write temporary exception inventory, put a synthetic npm executable first on child PATH that asserts audit --json arguments, emits chosen raw stdout and exits or SIGTERMs; invoke actual Node CLI with --dir, --exceptions, --scope and --json-output; compare actual exit, diagnostic, output file presence and parsed contents to independently specified expectations. Fresh output file per case. Last control uses real installed npm, no lockfile, no stub. Scope: security, CLI integration, lifecycle/state, data integrity, functional positive/negative, not production or live registry qualification. No genuine exception inventory or product source changed.

| Control | Expected exit / output file | Actual exit / output file | Verdict |
| --- | --- | --- | --- |
| Clean normal | 0 / yes | 0 / yes | Pass |
| Moderate normal exit 1 | 0 / yes | 0 / yes | Pass |
| Unwaived high | 1 / yes | 1 / yes | Pass |
| Valid synthetic root waiver | 0 / yes | 0 / yes | Pass |
| Foreign scope waiver | 1 / yes | 1 / yes | Pass |
| Expired waiver | 1 / yes | 1 / yes | Pass |
| Impossible expiry | 1 / yes | 1 / yes | Pass |
| Stale waiver | 1 / yes | 1 / yes | Pass |
| Weak transitive evidence | 1 / yes | 1 / yes | Pass |
| Exit 2 with clean JSON | 1 / no | 1 / no | Pass |
| Exit 127 with clean JSON | 1 / no | 1 / no | Pass |
| Real child SIGTERM with clean JSON | 1 / no | 1 / no | Pass |
| Exit 1 empty inventory | 1 / no | 1 / no | Pass |
| Duplicate raw keys | 1 / no | 1 / no | Pass |
| Escaped duplicate keys | 1 / no | 1 / no | Pass |
| Malformed JSON | 1 / no | 1 / no | Pass |
| Explicit audit error | 1 / no | 1 / no | Pass |
| Contradictory high metadata | 1 / yes | 1 / yes | Pass |
| Empty stdout | 1 / no | 1 / no | Pass |
| Actual npm without lockfile | 1 / no | 1 / no | Pass |

20/20 independent controls (19 synthetic subprocess responses, one actual npm missing-lockfile prerequisite), no new defect or sampled regression. All 10 expected written JSON outputs matched parsed input; 10 expected absent outputs absent. Abnormal termination diagnostic "npm audit process did not complete normally"; raw duplicates "npm audit JSON contains duplicate object keys"; real npm diagnostic "npm audit failed: This command requires an existing lockfile." Previous CLI process failures now retested at actual Node boundary. Output artifact presence on policy failure is evidence of report acquisition, not gate success; consumers must require exit/verdict. Existing operation completion and evidence integrity principles reinforced, no activation. Cumulative ordinary verdict-bearing independent executions 1524 (1504+20); not unique cases or coverage. Existing native Node test suite not independently executed here.

Fresh exact-head GitHub workflow metadata confirms all 11 groups completed success. Assurance Watch handoff https://github.com/1alextest/Tesbooboo/pull/419#issuecomment-7518275652 reports actual equivalent-tree hosted root 205/205, frontend 123/123, backend 14/14 and 3454 Jest passed/994 skipped, three audit scopes 0 high/critical and 0 exceptions. Those counts are reported by Watch, not independently executed or logs verified in this cycle. PR remains draft and no human approval claimed. #418 PR body additionally reports hosted 881 PostgreSQL and 506 impacted Chromium passes; not counted as independent results. 

Fresh production curl 2026-12-08T13:51:31Z exit 6 DNS, git ls-remote github.com DNS failure; connected browser list_tabs requires originating browser context. Prior Chromium administrator policy and cloud credit blockers not freshly retested; no bypass. No verified deployed build, role, isolated DB, native MCP or native synchronization. No production writes, competing product edits, hosted dispatch, approvals, exceptions or merges. Next: #420 exact raw runtime candidate contract and native semantic consumer tests, scheduler fixes, governed approval integration, authenticated UI baseline. Require authorized browser access and isolated QA identities/DB. 


## Independent QA cycle 030 — 2026-12-08, 09:59 Jamaica
### Raw runtime candidate admission and paginated projection (#420)
Reconciled PR #420 exact base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad, head 51d207308c3d31be428c7f168dd8268fc70e0ac4; changed paths native reader, existing native reader Jest suite and existing MCP-PAI-01 in e2e/api/mcp.spec.ts. Owner and Assurance Watch already cover ordinary duplicate and escaped identities, limited facts and ASCII boundaries; extend independently into overwritten compound values, actual UTF-8 byte counts and page-level effects instead of filing duplicate defects. Read AGENTS.md, CLAUDE.md, existing security skill candidate and preceding QA ledger. Recent list found #421 new saved Zyra trace timing work (head 59be86f78527f776d3595185426dee066361c594), plus #420/#419/#418/#417/#416/#414/#412/#411/#407; older known queue #240/#191/#155 individually checked. Search open PRs returned empty despite accessible open PRs; recent list is bounded, not an exhaustive proof of queue size. Native requirements, skills, cases, locator ledger and external baseline unavailable; no native reconciliation claimed.

Executed actual fetched parser, closed-shape validator and page projection in isolated V8 after removing TS annotations and extracting functions. Reader blobs base 5cdf06613d9facb1299b8cd2ebcaf3a4e5a11a2f and head 122b477f91c198f655cce181a2329fb7dfc2bf85; validator blob dd9cdc2dc643b0869e5e951828f42863392e8263. UTF-8 byte count calculated per code point (1/2/3/4 bytes); digest matching and hash output deliberately controlled stubs for page only, not cryptographic or native-storage proof. A preliminary full-reconciler type-erasure compilation failed and was excluded; final tested functions compiled. Test data synthetic, no runtime actor, real DB or production effects. Tags: contract, security, functional, data integrity, state/pagination, positive/negative, boundary. For each raw input construct original JSON string without parsing away duplicates; call parser and compare admission/refusal to independently assigned expectation. For each page invoke actual projection with descending synthetic UUID rows, compare exact scanned/omitted/unavailable counts, cursor, returned identities and non-authority fields.

| Parser controls | Base | Candidate |
| --- | ---: | ---: |
| Limited facts blocked/unknown/not_observed, valid plus overwritten null, empty array, nested object with escaped quotes, identical-kind scalar (3 positives and 12 negatives) | 3/15 | 15/15 |
| Overwritten producer containing Unicode array, nested object/escaped colon, inner duplicate keys, nested arrays | 0/4 | 4/4 |
| Four escaped unique keys and four corresponding escaped duplicates (subject, producer, event, evidence) | 4/8 | 8/8 |
| All keys escaped; exactly 8192 bytes; 8193 bytes | 3/3 | 3/3 |
| Multibyte overwritten producer (é 4402 bytes, emoji 8002, CJK 6202) | 0/3 | 3/3 |
| Total | 10/33 | 33/33 |

| Page scenario | Expected scanned/omitted/unavailable; cursor; candidate version suffixes | Base actual | Candidate actual |
| --- | --- | --- | --- |
| Invalid between valid neighbors | 3/0/1; none; 15,13 | 3/0/0; none; 15,14,13 | Expected |
| Ambiguous + nonmatching + valid sentinel | 2/1/1; 14; empty | 2/1/0; 14; 15 | Expected |
| Continue after empty page | 2/0/0; none; 13,12 | Expected | Expected |
| Controlled invalid digest and ambiguous neighbor | 3/0/2; none; 13 | 3/0/1; none; 14,13 | Expected |
| All unavailable, advance cursor | 2/0/2; 14; empty | 2/0/1; 14; 15 | Expected |
| Context filter must not hide ambiguity | 2/1/1; none; empty | 2/2/0; none; empty | Expected |

Base 11/39, candidate 39/39, 78 comparative invocations, 28 prior failing controls corrected, no newly observed defect or regression. Candidate pages also assert historyCompleteness=unknown and authority/coverage/removal/repair assertions none. No native content digest, persisted KB retention, actual SQL filtering, real authenticated review or MCP independently executed here. Fresh exact-head workflow metadata confirms 11/11 success; Assurance Watch comment https://github.com/1alextest/Tesbooboo/pull/420#issuecomment-7519390649 reports native reader Jest, 878 DB passes, 376 API/MCP passes/8 skipped and explicit MCP-PAI-01 success. Hosted counts and their 146 helper invocations are not added to independent QA. Cumulative independent ordinary invocations 1602 (1524+78), not unique case coverage.

Distillation refinement at existing raw evidence-admission and pagination truthfulness principles: test rejection effects on downstream population, not merely input errors; distinguish invalid from legitimately nonmatching, preserve neighboring identities and continue across an empty page when a cursor exists. A closed-shape member-count invariant must be requalified on any schema evolution introducing nested leaves. No skill activation or duplicate candidate.

Access at 2026-12-08T14:59:49Z: production curl HEAD exit 6 DNS, git ls-remote DNS; connected browser requires originating browser context; cloud public read failed insufficient credits. No bypass. Node v22.16.0 available. No verified deployed build/role, native MCP or isolated QA DB; native sync gap remains. No production writes, external messages, competing implementation edits, approvals, merges or deployments. Next: #421 exact saved timing display incl missing vs zero/retry order, outstanding scheduler and #414 governed handoff, actual consumer invalidation and authorized UI baseline. Need permitted browser connectivity, authorized QA identities and isolated approved database.


## Independent QA cycle 031 — 2026-12-08, 10:59 Jamaica
### Saved Zyra trace timing: browser locale, clock independence and live compatibility (#421)
Reconciled exact candidate head 59be86f78527f776d3595185426dee066361c594; page.tsx blob 5fc84f6d96c4d5dcd3e7ab9bb5fd8c8c604ebed4 (lines 666–681 and 709–763), zyra-i18n.ts blob 218763bc87ec8dae166b9139786d7fc69e16cd20 (duration keys and 910–937); docs/zyra-agent-behaviour.md timing section; e2e/ui/zyra.spec.ts ZYU-TRACE-TIMING and adjacent ZYU-121. Read AGENTS.md and CLAUDE.md and prior baseline. Recent open PR listing returned 13 entries (#421,420,419,418,417,416,414,412,411,407,240,191,155); bounded listing, not exhaustive guarantee. #418 and #421 share all four changed files; existing owners retain product and CI work. Assurance Watch comment https://github.com/1alextest/Tesbooboo/pull/421#issuecomment-7521969446 already covers basic saved interval, invalid timestamp and interruption controls plus hosted results; independent QA deliberately targeted browser-context variation and live compatibility rather than repeating those tests. No authorized native requirement/case/skill/locator/defect lookup available; no native reconciliation claimed.

Execution completed 2026-12-08T15:59:48.907044Z. Actual local Playwright Python Chromium 144.0.7559.96, isolated blank document with manually transcribed retrieved timing functions after TS type erasure; actual duration translation entries and locale assignment retained, unrelated translator methods omitted. Not a full React renderer, native persisted session, POM journey or deployed build. No authenticated role or product records. Expectations assigned separately before execution, including exact Unicode separators; browser navigator.language and Intl resolved locale observed for each context. Synthetic inputs, no network or production effects in test harness. Tags: functional, localization, data integrity, state, boundary, compatibility. No native accessibility, performance or AI reasoning verdict.

Phase 1: create fresh browser context with each locale below, confirm actual locale, select each of English and Russian translator policies, invoke stage duration formatter for 0, 1234 and 1234567 ms, compare exact strings including units and grouping. Russian expected across all contexts: 0 мс, 1[NBSP]234 мс, 1[NBSP]234[NBSP]567 мс. English expected and actual:
| Browser locale | Expected = actual at 0 / 1234 / 1234567 ms (English) | EN | RU |
| --- | --- | ---: | ---: |
| en-US | 0 / 1,234 / 1,234,567 + ms | 3/3 | 3/3 |
| en-GB | 0 / 1,234 / 1,234,567 + ms | 3/3 | 3/3 |
| de-DE | 0 / 1.234 / 1.234.567 + ms | 3/3 | 3/3 |
| fr-FR | 0 / 1[NNBSP]234 / 1[NNBSP]234[NNBSP]567 + ms | 3/3 | 3/3 |
| ru-RU | 0 / 1[NBSP]234 / 1[NBSP]234[NBSP]567 + ms | 3/3 | 3/3 |
| hi-IN | 0 / 1,234 / 12,34,567 + ms | 3/3 | 3/3 |
NBSP U+00A0, NNBSP U+202F. 36/36 passed against existing documented translator policy (English browser default, Russian ru-RU). Product decision: mixed-language numeric punctuation is explicitly existing policy, not a defect. The new native English test assumes comma grouping; pin its intended context locale for deterministic assertions or add locale-sensitive cases to the existing ZYU-TRACE-TIMING cohort, rather than changing product policy without approval.

Phase 2: in separate UTC, America/Jamaica and Pacific/Auckland browser contexts, pass identical JSON-roundtripped v1 completed trace, generating attempt 2, startedAt 2026-03-08T06:59:59.900Z and endedAt 2026-03-08T07:00:01.100Z, through saved projection; compare total, retry identity and stage output at display clock 0 and Date.now()+1e9. Expected [1200,2,"1,200 ms","1,200 ms"]; actual equals expected in each context (3/3). This is browser clock-argument invariance, not actual reload/database persistence.

Phase 3: invoke live stage formatter with activatedAt=1000, endedAt=1000+elapsed, now=1000+elapsed, no recorded duration; verify existing seconds/rounding/short-stage visibility contract.
| Status | Elapsed ms | Expected = actual |
| --- | ---: | --- |
| active | 499 | 0s |
| active | 500 | 1s |
| active | 60500 | 1m01s |
| done | 999 | null (hidden) |
| done | 1000 | 1s |
| done | 1500 | 2s |
6/6 passed. Total 45/45 independent browser-executed helper controls, no newly observed product defect. No comparative baseline run; these are candidate and compatibility checks, not 45 defect retests. Cumulative independently recorded ordinary invocations 1647 (1602+45), prior ledger counts carried forward, not unique test or requirement coverage.

Assurance Watch reports 11/11 workflows successful, 507 impacted browser/API passes and 878 DB passes, including both saved/reload language cases and interrupted case. Not independently re-executed or verified logs in this cycle; not added to independent counts. Combined #418/#421 checkout still requires both native trace cohorts, ordinary/live traces, retries and withdrawn-access qualification after composition. Existing native E2E fixtures should be extended, not duplicated. Distillation for existing presentation and reproducibility principles: distinguish recorded value, locale-dependent formatting and test expectation; explicitly control client locale/timezone when asserting exact representation; verify historical measurements independent of current display clock. No skill activation.

Fresh access attempts: production HTTP curl DNS failure, Git ls-remote DNS failure (15:58:46Z); connected browser requires originating browser context; cloud read-only browser insufficient credits; local Playwright Chromium navigation net::ERR_BLOCKED_BY_ADMINISTRATOR. No bypass. No verified deployed build/identity, authenticated Tesbo MCP or authorized isolated database; no native synchronization. Next: native composed #418/#421 qualification, scheduler defect fixes, governed exact-case approval #414 and actual semantic consumer invalidation, restore authenticated UI baseline. No product changes, production writes, approvals, merges or deployments.


## Independent QA cycle 032 — 2026-12-08, 11:57 Jamaica
### Whole-trace identity and chronological integrity across native projection and experimental reader (#421 / #417)
Reconciled exact open PR list (#421,420,419,418,417,416,414,412,411,407,240,191,155), existing cycle 031, AGENTS.md and CLAUDE.md, #417 T-462 README and corrected whole-trace contract/variation results, #421 timing source and conversation, #414 native approval handoff and actual hosted database evidence (not independently executed). #421 Assurance Watch already reported malformed enum/interval/clock-boundary robustness; extend that single thread with retry identity and ordering controls rather than duplicating a defect. #417 already owns experimental reader and KBU-80; no plugin installation or product changes. Existing ZYU-TRACE-TIMING cohort and native recorder are the regression owners. Native case/requirement/skill/locator reconciliation unavailable. No protected approval.

Execution: 32 isolated V8 invocations, 16 whole-snapshot JSON inputs to each actual retrieved source. #417 head c6dba31eba053c6e95b678c1072325f4ca1a0389, trace-record.mjs blob d72cde1b832eb602549c33f118204236fa205e2c (remove only ESM export). #421 head 59be86f78527f776d3595185426dee066361c594, page.tsx blob 5fc84f6d96c4d5dcd3e7ab9bb5fd8c8c604ebed4, exact zyraRecordedTime, zyraRecordedInterval, zyraStepsFromTrace and zyraFinishedFromTrace extracted; only TS signatures removed; constants reproduced exactly. No actual React render, persistence, source integrity hash or production actor. Input is synthetic v1 completed turn with canonical start 2026-01-01T00:00:00.000Z, end +30ms; step start/end offsets below. Phase 1 construct then JSON roundtrip input; phase 2 call both readers independently; phase 3 compare experimental admission/refusal and unchanged input, and native projection's exact ordered identities and durations for valid controls or withholding of precise duration for contradictory controls. The latter is a proposed conservative whole-snapshot reliance oracle grounded in the existing T-462 experimental contract, not an independently approved product acceptance requirement. Test tags: functional, data integrity, state, contract, negative/boundary, cross-consumer consistency. No AI reasoning accuracy, accessibility or E2E claim.

| Fixture | Step(s) stage#attempt:start-end ms | Experimental reader | Native projection actual |
| --- | --- | --- | --- |
| Ordinary first | generating#1:0-10 | complete | #1 10ms |
| Chronological retry | generating#1:0-10, routing#1:10-20, generating#2:20-30 | complete | #1 10, routing#1 10, #2 10 |
| Valid zero | generating#1:0-0, generating#2:0-10 | complete | #1 0, #2 10 |
| Separate firsts | routing#1:0-10, generating#1:10-30 | complete | routing#1 10, generating#1 20 |
| Missing first | generating#2:0-10 | unavailable | #2 10 |
| Duplicate | generating#1:0-10, generating#1:10-20 | unavailable | #1 10, #1 10 |
| Gap | generating#1:0-10, generating#3:10-20 | unavailable | #1 10, #3 10 |
| Reversed ordinal | generating#2:0-10, generating#1:10-20 | unavailable | #2 10, #1 10 |
| Zero ordinal | generating#0:0-10 | unavailable | fabricated #1 10 |
| Missing ordinal | generating without attempt:0-10 | unavailable | fabricated #1 10 |
| Negative ordinal | generating#-1:0-10 | unavailable | #-1 10 |
| Fractional ordinal | generating#1.5:0-10 | unavailable | #1.5 10 |
| String ordinal | generating attempt string "1":0-10 | unavailable | string "1" 10 |
| Blank stage | whitespace stage#1:0-10 | unavailable | whitespace #1 10 |
| Overlapping intervals | generating#1:0-20, generating#2:10-30 | unavailable | #1 20, #2 20 |
| Reordered stages | routing#1:15-20, generating#1:0-10 | unavailable | routing#1 5, generating#1 10 |

Experimental reader 16/16 against admission and nonmutation oracle (4 valid, 12 invalid); native projection 4/4 valid, 0/12 against proposed withholding oracle. 20/32 controls meet respective expectations, 12 robustness discrepancies, not 12 defects. Existing #421 concern expanded: fallback s.attempt || 1 invents an ordinal for absent/zero; duplicate stage#attempt also yields duplicate React key under inspected zyraStepKey (render effect not tested). 30ms turn projects two overlapping 20ms stages. Native recorder normally assigns consecutive integer attempts; no production malformed records or unauthorized modification established. Overlap/clock consistency is already raised in #421; priority proposed medium for historical diagnostic evidence integrity, pending owner reconciliation of tolerant legacy display versus precise attestation. Preserve readable historical source and valid neighboring metadata where appropriate, distinguish unavailable/ambiguous identity and timing, do not silently reconstruct attempt or promote independent intervals to whole-trace validity. Do not adopt experimental reader blindly; establish native contract and compatibility first. Extend existing #421 timing cohort with native fixture reload when authorized. No distinct defect record or product fix.

Cumulative prior recorded invocations 1647 + 32 = 1679, not unique cases or requirements coverage. These controls are not independent human/agent team review, not deployed app acceptance, and not comparative before/after fixes. Existing evidence identity/consistency principle refined: field-level validity does not establish record-level consistency or a truthful attribution; verify identity, ordering, and scope before presenting precision. No duplicate skill or activation.

Fresh environment checks 2026-12-08T16:57:19Z: HTTP curl HEAD and git ls-remote DNS failures; Node v22.16.0. Playwright default executable missing; installed /usr/bin/chromium 144.0.7559.96 launched, navigation returned net::ERR_BLOCKED_BY_ADMINISTRATOR. No bypass. Previous cloud credits and connected-browser prerequisites not freshly rechecked. No authorized isolated database, authenticated role/build or Tesbo MCP; native synchronization and unique coverage denominator remain blocked. No production writes, hosted dispatch, protected merge, approval or deployment. Next: owner reconcile #421 robustness contract and combined #418/#421 native regression; scheduler correction and #414 native independent verification when access permits.


## Independent QA cycle 033 — 2026-12-08, 12:55 Jamaica
### Revision-aware ranking and bounded source selection retest (#418)
Reconciled 13 open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155) using recent PR listing and search, prior cycles 025/032, AGENTS.md and CLAUDE.md, #418 current head 6ca2d068a73297827b4da4c9d96d9d94eb599ca9, its behavior contract, existing rag-retrieval.service.spec.ts (blob 7cbc80e12659798dcbc690c917a3291380938d9c) and PR discussion. #418 owns the ranking fix for the earlier Semantic Development finding (comment 7509778620); five one-slot tests already exist. Independent controls extend to competing and reversed ranks, typed equal IDs, repeated chunks and actual short-text focus selection; no new parallel suite or product edit. #421 historical trace robustness remains separate; #414 actual migrated CI lock-wait evidence reported, not independently repeated. Native requirements, cases, locator and skill readback unavailable; no full-team qualification.

Execution: 28 comparative isolated V8 pipelines, 14 fixtures per revision. Retrieved rag-retrieval.service.ts at preceding 71660b6d52c84a57af3bdcbe109f3972f337596c (blob 081a76790628d7afc8ca6dc49435c45cca20c9e8) and candidate 6ca2d068a73297827b4da4c9d96d9d94eb599ca9 (blob 34566d1408906510b46d6ac19e7be6f0a888e75c). Extract actual focusSources, selectPassages, fuse and budgetToItems methods; mechanically erase TS annotations/generics only, actual constants K=60 and passage=1600. Initial harness compilation failed (remaining text:string annotation); corrected before execution, excluded from totals. No actual SQL/embedding service/React/DB. Synthetic ANN rows A,B,C similarity .99,.98,.97, usually reviewed v1; keyword rows in supplied ranking order, equal titles and independently varied pins. Phase 1 fuse supplied ANN/FTS rows; phase 2 select bounded population and invoke real focusSources/selectPassages on short keyword-only bodies (no chunker or ranking DB needed); phase 3 budgetToItems with budget 5000 and per-case maxSources; compare independently specified ordered IDs, exact target score within 1e-12, and retained content prefix/version/type against originating row. Test types unit, functional, data integrity, contract, regression, boundary. RRF contributions use 1/(60+one-based rank). This oracle follows the documented current behavior contract: mismatched versions do not reinforce the retained passage; compatible versions may reinforce; both unversioned matches attest stable record relevance only.

| Fixture | Limit | Expected order | Old order | Candidate |
| --- | ---: | --- | --- | --- |
| FTS Bv2,Cv2 | 1 | A | B | Pass |
| FTS Cv2,Bv2 | 2 | A,B | C,B | Pass |
| FTS Bv2,Cv1 | 1 | C | B | Pass |
| FTS Cv2,Bv1 | 1 | B | C | Pass |
| FTS Bv2,Dv3 (keyword-only D) | 3 | A,B,D | B,A,D | Pass |
| FTS B current,Cv1 | 2 | C,A | B,C | Pass |
| ANN B current, FTS Bv2,Cv1 | 2 | C,A | B,C | Pass |
| ANN and FTS B current | 1 | B | B (pass) | Pass |
| ANN and FTS Bv1 | 1 | B | B (pass) | Pass |
| ANN B doc v1 and B file current; FTS B file current,B doc v2 | 1 | file:B | file:B (incorrect doc B score) | Pass |
| Additional same-version ANN B chunk; FTS Bv2,Cv1 | 1 | C | B | Pass |
| ANN A,B; FTS Bv2,Dv3 with body "A standalone requirement." | 3 | A,B,D | B,A,D | Pass |
| ANN only | 2 | A,B | A,B (pass) | Pass |
| FTS Av2,Bv1 | 1 | B | A | Pass |

Old 3/14, candidate 14/14; 11 failing controls corrected, no regression among three previous passes. All 28 retained selected content/version correspondence; old failures are rank credit or population ordering, not incorrect citation bytes. Example mismatched B score old .03252247488101534 versus candidate .016129032258064516 (expected 1/62); compatible B .03252247488101534 remains unchanged. Equal-ID file/KB document case old document B falsely boosted despite correct selected file; candidate document score 1/62. No new defect; existing ranking finding retested. The new short FTS-only text was processed through actual focus methods, unlike cycle 025's modeled focus. Long-passage scoring, SQL snapshot semantics, retrieval relevance, native authorization, complete composed #418/#421 UI and AI reasoning accuracy are not verified. Refine existing provenance principle: evidence compatibility governs not just displayed attribution but rank, resource allocation and inclusion under constrained selection. Assert nonselected scores as well as selected records; a correct visible winner can conceal invalid decision evidence. No duplicate skill or activation.

Fresh environment checks 2026-12-08T17:53:13Z: production HEAD curl exit 6 DNS, direct git ls-remote DNS failed, Node v22.16.0 available. Connected browser list_tabs requires originating browser context; fresh read-only cloud browser request insufficient_credits before navigation. Prior local Chromium administrator block not freshly retested; no bypass. No authorized isolated database, authenticated native role/build or Tesbo MCP. Native synchronization and requirement denominator remain unavailable. Cumulative prior recorded 1679 + 28 = 1707 independent invocations (not unique cases, execution coverage or acceptance); previous counts carried from ledger. No hosted dispatch, production write, product change, approval, merge or deployment. Next: native composed source/timing regression and governed approval; scheduler correction remains outstanding per prior ledger, not freshly retested in this cycle.


## Independent QA cycle 034 — 2026-12-08, 13:37 Jamaica (request context)
### Follow-up context reconstruction and typed reference uniqueness (#418)
Reconciled 13 returned open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155), prior cycles 023–025/031–033, #418 head 6ca2d068a73297827b4da4c9d96d9d94eb599ca9 and #421 head 59be86f78527f776d3595185426dee066361c594 (both unchanged), existing behavior contract and zyra-turn-context.spec.ts blob 80cb77e2efafc513ed88d4b28ff902829f1c9afc. Existing tests cover carry-over, scope, capability, missing rows and selected passage/version; no competing source edit or new test suite. #418 body reports 507/507 browser/API and 881/881 migrated database tests; #421 body reports 507/507 browser/API and 878/878 DB tests. These are PR-owner reports, not independently executed or independently read logs in this cycle. Four shared files remain combined-regression scope. Native requirements/cases/locator/skills/defect readback unavailable; no claim of complete reconciliation.

Execution: retrieve actual normalizeZyraContextRefs, zyraContextRefsFor, zyraResolveContextRefs and zyraKnowledgeByCitations methods from [legacy.service.ts](https://github.com/1alextest/Tesbooboo/blob/6ca2d068a73297827b4da4c9d96d9d94eb599ca9/Tesbo-Backend-Nest/src/legacy/legacy.service.ts), blob b8c4fdef9f64c9acae941687c67f178edee1a028. Erase TS method signature annotations, casts and generics; evaluate actual normalize/resolve/lookup methods in V8 with synthetic query results, actual simple array normalization and citation-construction equivalent helpers, stub SQL version/AI predicates, Jira/bug/fallback dependencies. No real DB, authorization, provider request or complete chat/React execution. For each fixture serialize prior reference inventory, normalize, resolve within synthetic project P, compare ordered type/ID/version/content and confidence, inspect generated query project/deletion clauses and no query for disabled/no references. Oracle for version resolution follows current-turn reread behavior; confidence expectations characterize existing carry policy, not an independently validated relevance score. Duplicate reference oracle uses contract that the reply knowledge list includes each typed record once; intermediate population discrepancy, not proof of a duplicate displayed trace.

| Fixture | Expected | Observed |
| --- | --- | --- |
| Reviewed v1 unchanged | v1 original passage | pass |
| Reviewed v1 changed to v2 | v2 changed passage | pass; strong carried |
| Reviewed v1 to current-only | no version, current passage | pass; strong carried |
| Current-only to reviewed v2 | v2 reviewed passage | pass |
| All missing | empty, none | pass |
| Partially missing | remaining source, prior confidence | pass; strong carried |
| Same typed ID across file/document | both separate records | pass |
| Reversed DB ordering | stored reference order | pass |
| Capability disabled | empty, none, zero knowledge queries | pass |
| Document query failure with surviving file | file only | pass; strong carried |
| Invalid source kind | valid neighbor only | pass |
| Null prior context | empty, none, zero knowledge queries | pass |
| Ten stored refs | first eight | pass |
| 1600-char body | first 1500 chars | pass |
| Two identical stored doc refs | one unique resolved source | fail: two identical resolved items, normalized length two |

15 invocations, 14 pass/1 fail. Duplicate intermediate references confirmed; normalizer caps before deduplication and lookup maps every reference back to a row. Call-site inspection shows explicit downstream trace backlog dedupe, but turnSources knowledge is passed into selection, and selected resolved knowledge is returned unchanged. Do not claim duplicate UI rows, provider requests, actual token cost or production malformed records. Proposed low-priority robustness gap; existing #418/zyra-turn-context.spec.ts owner should reconcile unique typed refs before cap and merge, validate valid file/document same-ID neighbors, and test persisted legacy repeated refs without widening scope. Confidence characterization: changing versions or partially losing evidence does not lower inherited strong confidence when any source remains; all unavailable correctly becomes none. This is a design risk, not confirmed failure until retrieval confidence meaning and intentional follow-up continuity are reconciled. No new skill activation; refine evidence provenance principle to separate prior relevance from re-resolved content and ensure duplicate identities cannot consume scarce context capacity. No claim of measured AI reasoning improvement.

Fresh read-only HTTP HEAD 2026-12-08T18:38:41Z exit 6 DNS; Node v22.16.0; psql not on PATH. Previous administrator policy, cloud credit and browser context restrictions not freshly retested; no bypass. No authorized isolated DB or native MCP/role/build established, native synchronization and coverage denominator unavailable. Cumulative prior ledger 1707 + 15 = 1722 independent invocations, not unique tests or requirement coverage. No product edits, hosted dispatch, production writes, approval, protected merge or deployment. Next: owner reconcile carry-forward reference and confidence semantics; combined #418/#421 native execution, scheduler correction, governed approval and actual semantic consumers when authorized.


## Independent QA cycle 035 — 2026-12-08, 13:53 Jamaica
### Native QA handoff readback: multi-run lifecycle and verification-gap attribution (#414)
Reconciled 13 returned open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155), cycles 033/034 and prior #414 modeled handoff qualification. #418 6ca2d068a73297827b4da4c9d96d9d94eb599ca9 and #421 59be86f78527f776d3595185426dee066361c594 unchanged; do not repeat unresolved findings or duplicate suites. #414 exact head 97a9364287e825f6aae24b9a3f6d0e505f72b871 owns DISC-04/05, FR-118/119/124, T-426/457/458. Read PR body, changed paths, existing graph-review-run-links.ts/spec.ts and qa-verification-gaps.ts/spec.ts. Semantic Development comment 7509777971 reports actual migrated PostgreSQL 881 tests on repaired composition including native lock-wait cases, not independently executed here. The earlier independent 24/24 modeled link admission controls are not repeated. Native requirements/cases/defects/skills/locator ledger remain inaccessible. Scope deliberately rotated to downstream read-only QA summary, not a new product change or a claim of approval enforcement.

Executed actual [qa-verification-gaps.ts](https://github.com/1alextest/Tesbooboo/blob/97a9364287e825f6aae24b9a3f6d0e505f72b871/Tesbo-Backend-Nest/src/behavior-graph/qa-verification-gaps.ts) blob 9bbc17adbb44e1bdec7819af78dc40b65f6e2200 in V8 with type annotations/casts/generics removed, no modeled decision code. Synthetic receipt/links supplied, no real DB, SQL, app UI, user identity or writes. Oracle independently specifies six population counts (N nominated, S currently selected, H historical-only selection, R cases with subsequent result, E cases with later evidence metadata, O historical-only result among active selections); every control also checks N-S, N-R, invalid/duplicate nominations and mandatory coverage/approval assertions none. Subsequent result means recorded non-Untested status with executed timestamp and native after-handoff flag, NOT successful verification. Skipped is a characterization of synthetic status handling, not proof the native DB admits that value. Types: unit, functional, data integrity, lifecycle/state, regression, metamorphic. Phase 1 build typed receipt and synthetic canonical run-link projections; phase 2 invoke existing summary; phase 3 compare full counts and authority assertions.

| Control | Expected N/S/H/R/E/O | Observed |
| --- | --- | --- |
| Same case in two active runs, older and later result | 1/1/0/1/1/0 | pass |
| Same case in two active runs, later Failed and Blocked | 1/1/0/1/1/0 | pass |
| Removed run result plus active Untested run | 1/1/0/0/0/0 | pass |
| Removed-only historical selection | 1/0/1/0/0/0 | pass |
| Active old Failed plus Untested rerun | 1/1/0/0/0/1 | pass |
| Later evidence without later execution | 1/1/0/0/1/1 | pass |
| Later Passed without evidence or actual text | 1/1/0/1/0/0 | pass |
| Later Blocked result | 1/1/0/1/0/0 | pass |
| Later synthetic Skipped status | 1/1/0/1/0/0 | pass |
| Equal handoff timestamp with native after flag | 1/1/0/1/0/0 | pass |
| Untested with later timestamp | 1/1/0/0/0/0 | pass |
| Active selection without execution | 1/1/0/0/0/0 | pass |
| Non-nominated case link | 1/0/0/0/0/0 | pass |
| Mixed four-case lifecycle | 4/2/1/1/1/1 | pass |
| Case-insensitive duplicate nomination | 2/2/0/1/0/0; invalid=1 | pass |
| Reversed mixed-case link order | 4/2/1/1/1/1 | pass |
| Empty receipt with orphan link | 0/0/0/0/0/0 | pass |
| Repeated historical links | 1/0/1/0/0/0 | pass |

18/18 independent invocations passed; no new defect or previous defect retest claim. Multiple runs/attempts did not inflate unique nominated-case counts; removed selection did not masquerade as current work; later evidence metadata did not imply a later execution; result presence did not imply pass/approval/coverage. Reinforce existing evidence/operation-result distinction: aggregate by the declared unit of accountability and retain separate denominators for selection, execution, evidence, outcome and authority. No new skill candidate/activation. Actual UI wording and handling of this summary, native projection accuracy, case revision/build provenance, lock ordering and exact approval predicate are not independently verified by this run.

Fresh 2026-12-08T18:53:54Z production HEAD curl exit 6 DNS; connected browser list_tabs requires originating browser context. Python Playwright launched system Chromium 144.0.7559.96 and actual dashboard navigation returned ERR_BLOCKED_BY_ADMINISTRATOR before render; no bypass. Node v22.16.0; psql absent. Cloud credits not freshly checked. No authenticated app build/role, authorized isolated DB or native MCP verified; no native sync or full-team review. Cumulative recorded invocations 1722 + 18 = 1740, not distinct test cases or requirement coverage. No competing product edits, new defects, hosted dispatch, production write, approval, protected merge or deployment. Next: actual native #414 lock-wait and readback with isolated QA access, #418/#421 combined regression, previously reported duplicate carry references and scheduler corrections. Need permitted browser connectivity plus authorized read-only project identity; isolated QA DB and designated synthetic identities for native mutation/concurrency.


## Independent QA cycle 036 — 2026-12-08, 14:59 Jamaica
### Native QA evidence readback: cross-execution budgets, attribution and late authority changes (#414 adjacent regression)
Reconciled 13 returned open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155), cycle 035 and prior #414 admission work, AGENTS.md and CLAUDE.md. #418 head 6ca2d068a73297827b4da4c9d96d9d94eb599ca9, #421 head 59be86f78527f776d3595185426dee066361c594 unchanged. #414 head 97a9364287e825f6aae24b9a3f6d0e505f72b871 owns exact case approval; its graph-review-run-links.ts also owns existing read-only storage evidence check. Read existing graph-review-run-links.spec.ts: existing tests cover basic size/digest partition, budget caps, withdrawal after first digest, metadata/membership changes, and 100-attachment truncation. Independent extension emphasizes exact boundaries, shared budgets across distinct executions, charge on failure, and change after second digest. No product patch, duplicate suite or new defect. No native requirement/case/defect/locator/skill access or full-team qualification; complete native reconciliation remains blocked.

Execution: retrieve [graph-review-run-links.ts](https://github.com/1alextest/Tesbooboo/blob/97a9364287e825f6aae24b9a3f6d0e505f72b871/Tesbo-Backend-Nest/src/behavior-graph/graph-review-run-links.ts) blob fe0d2eb03aad4d77f703ab3e9ced3c558cb13df6; extract actual listForUser, isAdmissionStorageScope and annotateEvidenceBytes methods and actual budget constants. Remove TypeScript annotations/generics and private modifiers only. V8 synthetic DB readback and storage callbacks (no live storage or bytes), ordered JSON equality substitute for Node strict deep equality, stub exceptions/status, fixed non-aborted deadline, history/access checks and summary dependency. Test types unit/contract, functional, security boundary orchestration, state, data integrity and regression. Phase 1 supply two synthetic linked execution IDs with Passed/Failed status and ordered evidence metadata; phase 2 invoke read-only method with opt-in verification, collect size/digest call counts and inject controlled basis changes; phase 3 assert per-execution checked/digest partition, truncation, refusal status and no disclosure of storage key or raw digest. Oracle uses declared 32 MiB and 16-read shared digest budget and 100 attachment cap. No independent hash calculation, actual filesystem/object storage, SQL execution, timeout, concurrency or authorization validation here; do not infer actual digest match from synthetic callback.

| Control | Expected observable outcome | Observed |
| --- | --- | --- |
| 32 MiB exactly then 1 byte on second execution | First matched, second budget omission, 1 digest | Pass |
| 32 MiB + 1 then exact 32 MiB | First omitted, second matched, 1 digest | Pass |
| Unavailable 32 MiB digest then 1 byte | First unavailable, second omitted, 1 digest | Pass |
| 17 one-byte inputs across two executions, all attempted digests mismatch | 8 mismatches each, 1 omission, 16 reads | Pass |
| Zero, negative, fractional, unsafe integer sizes then valid 32 MiB | Four invalid basis, valid neighbor matched | Pass |
| No digest, malformed uppercase digest, valid neighbor | Historical, invalid, matched distinct | Pass |
| Wrong execution key with valid neighbor | Invalid basis, no foreign size/digest probe | Pass |
| Wrong project key with valid neighbor | Invalid basis, no foreign size/digest probe | Pass |
| Metadata changes after second digest | 409; 2 digest calls, no third or disclosure | Pass |
| Membership replaced after second digest | 404; 2 digest calls, no third or disclosure | Pass |
| 101 historical attachments across two executions | 60 + 40 checked; truncation true, 0 digests | Pass |
| Second linked execution without attachments | Checked zero, no borrowed result | Pass |
| Opt-in disabled | No size or digest calls, no evidenceBytes annotation | Pass |

13/13 independent method invocations passed. No defect reproduced; no prior defect retest claim. Cross-execution budget could not be reset by moving to another execution and unsuccessful digest reads still charged requested capacity. A withheld or unattempted comparison is not a match; scope and authority basis changes suppress disclosure before next content read. Reinforce existing evidence-integrity and bounded resource principles: budget ownership follows the operation scope, including failed attempts, and results must remain attributable to individual records. This is not actual cryptographic/storage verification or performance qualification. No unauthorized skill activation.

Fresh production HTTP HEAD 2026-12-08T19:59:22Z curl exit 6 DNS; connected browser list_tabs rejected because originating browser context is required. Node v22.16.0, tsc and Chromium installed; psql absent. Previous browser administrator restriction and cloud credit issue not freshly retested; no bypass. No authenticated app identity/build, authorized isolated DB or native MCP established. Native synchronization, unique requirement denominator, automation reliability and AI reasoning accuracy unverified. Cumulative prior ledger 1740 + 13 = 1753 independent invocations, not distinct cases or product coverage. No hosted dispatch, production writes, approval, protected merge or deployment. Next: independently execute storage digest producer against real isolated temporary bytes when source dependencies permit, verify deadline/stream failures, native #414 lock-wait and combined Zyra journey, and retest outstanding corrections once available.


## Independent QA cycle 037 — 2026-12-08, 15:32 Jamaica (request context)
### Storage digest comparison with actual bytes and interruption (#414 adjacent regression)
Reconciled 13 returned open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155), prior cycle 036 and current #414 head 97a9364287e825f6aae24b9a3f6d0e505f72b871/base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad. Existing graph-review-run-links.ts caller owns request budget/authority; existing storage.service.ts owns byte comparison; storage.service.spec.ts (blob 2c577c48806e1eb290302030f5b4ff89e30c23a6) already covers small local modifications, fragmented S3 reads, invalid bases and abort. Independent extension emphasizes actual multi-chunk byte boundaries, invalid filesystem objects, error after exact bytes and cancellation without EOF. #414 scope is exact-case approval, not a storage rewrite. No duplicate suite or competing implementation change. Native requirements, case/defect/locator/skill readback and full-team review not available.

Execution basis: [storage.service.ts](https://github.com/1alextest/Tesbooboo/blob/97a9364287e825f6aae24b9a3f6d0e505f72b871/Tesbo-Backend-Nest/src/storage/storage.service.ts), blob 83bd5ce2bdb11c8a55cf5a98b25128ff2177e6a1. Manually transcribed retrieved localPath, prefixedKey, openStoredStream and compareStoredDigest method bodies, removed TS signatures/visibility only, wrapped in a minimal JS class; no full module/Nest/AWS SDK execution or byte-for-byte source verification. Actual Node v22.16.0, fs.createReadStream, node:stream addAbortSignal/Readable, node:crypto SHA-256, actual AbortController and 15 ms synthetic cancellation timers; S3 send and GetObjectCommand are controlled test doubles, not actual provider or credentials. Test files created within fresh OS temporary directory and removed in finally. Independent digest oracle Python hashlib invoked via subprocess on input bytes. Synthetic 131073-byte file byte[i]=i%251; SHA-256 dd84db969f4ff2abb79c8c2fbc06e8d8e02c46d6481c958e057f7ad7a24c58a7. Small remote fixture ASCII abcd; Python computes digest independently. Test types unit, functional, data integrity, boundary, negative, state, storage contract. Phase 1 create isolated fixture and independently calculate retained digest; phase 2 invoke compare with specified mutation, size, key, stream or cancellation; phase 3 compare exact verdict, check remote request key/abort signal and stream.destroyed where applicable; pre-aborted remote request must dispatch zero calls. No real production writes or remote storage traffic.

| Control group | Expected | Actual |
| --- | --- | --- |
| Actual 131073-byte file | matched | pass |
| Same-size byte changes at offsets 0, 65535, 65536, 131072 (4) | mismatched | 4 pass |
| Truncated by one, extra byte, empty file (3) | mismatched | 3 pass |
| Wrong retained digest | mismatched | pass |
| Missing file, directory, invalid key (3) | unavailable | 3 pass |
| Zero, negative, fractional, NaN, Infinity, unsafe integer size (6) | unavailable | 6 pass |
| Uppercase digest, pre-aborted local read (2) | unavailable | 2 pass |
| Real fragmented synthetic remote stream | matched, destroyed | pass |
| Short remote stream, excess after exact bytes (2) | mismatched, destroyed | 2 pass |
| Remote stream throws before bytes or after exact bytes (2) | unavailable, destroyed | 2 pass |
| Non-byte string chunk, non-Readable body, provider rejection (3) | unavailable | 3 pass |
| Remote stalled, partial, exact bytes without EOF followed by abort (3) | unavailable, destroyed | 3 pass |
| Pre-aborted remote request | unavailable, zero dispatch | pass |

32/32 passed (20 local/validation, 12 synthetic remote). Two matched, ten mismatched, twenty unavailable, all expected. No new defect or fix claim. The exact-bytes-without-EOF and error-after-exact controls establish that a complete byte count alone does not imply successful completion. Real cryptographic and stream behavior exercised in the isolated harness, but not native integrated storage, provider network cancellation, the full shared 10-second request deadline, database authority or immutable provenance. Reinforce existing operation-completion principle: final success requires both exact evidence and successful stream termination; distinguish mismatch from unavailable and verify cleanup. No duplicate skill or activation.

Fresh read-only production HTTP HEAD at 2026-12-08T20:33:03Z failed DNS (curl code 6). Node and tsc available, psql not on PATH. Prior connected-browser, cloud credit and administrator-policy restrictions not freshly retried; no bypass. No authenticated native role/build, authorized isolated DB, real storage endpoint or MCP verified. Native synchronization and coverage denominator unavailable. Cumulative previous recorded 1753 + 32 = 1785 independent invocations, not distinct test cases or requirement coverage. No hosted dispatch, product edits, production writes, approval, protected merge or deployment. Next: actual authorized native DB/storage integration and combined Zyra regression, scheduler and existing defect corrections when available; do not continue to count isolated comparisons as product acceptance.


## Independent QA cycle 038 — 2026-12-08, 15:36 Jamaica (environment check)
### Evidence admission, rollback and uncertain commit orchestration (#414 adjacent regression)
Reconciled 13 returned open PRs (#421,420,419,418,417,416,414,412,411,407,240,191,155), cycle 037 and #414 unchanged head 97a9364287e825f6aae24b9a3f6d0e505f72b871/base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad. Existing automation-closure.db.spec.ts blob a02d74eb619a06a859b84bfc45aa089feab2ec94 includes native admission, actual local byte comparison, whole-batch compensation, revocation, closure and uncertain commit controls. Reuse this owner; no duplicate suite or competing product edit. Native requirement, case, defect, locator and skill readback remain unavailable; no full-team review. The chosen exercise supplements existing native tests with a compact orchestration fault matrix, not a claim to have run their native suite.

Execution: retrieve actual uploadEvidence method from [automation.service.ts](https://github.com/1alextest/Tesbooboo/blob/97a9364287e825f6aae24b9a3f6d0e505f72b871/Tesbo-Backend-Nest/src/automation/automation.service.ts), blob 10dae2d5372404dca79d1b991a517aabf0e5477f. Erase TypeScript signatures, casts and query generics only; execute actual method in isolated V8. Initial extraction used incomplete line range and failed before test execution; corrected full-method extraction, excluded from totals. Synthetic project/run/result, in-memory storage byte arrays, simulated authority, quota, transaction/commit and error dependencies, deterministic object IDs and digest identity substitute (not SHA-256), stub input validation and exception constructors. No actual DB, HTTP, storage provider or local file integration this cycle. Each synthetic file has two bytes; distinct first byte per file. Phase 1 submit a valid or invalid initial operation; phase 2 inject failure at indicated point and observe insert/verification/cleanup calls; phase 3 assert final returned category or exception, committed modeled rows and retained objects, and each committed row's project, execution, size, key, digest identity and human principal/user correspondence. Uncertain commit controls require zero compensation deletes and uncertainty log; cleanup-failure control requires attempts on both objects and cleanup log. Test tags unit, integration orchestration, negative, lifecycle, data integrity, authorization boundary. No actual authorization/token validation, MIME/size validation, cryptographic computation, commit protocol or concurrency tested.

| Control | Expected outcome / modeled rows / objects | Result |
| --- | --- | --- |
| Valid single file | success / 1 / 1 | pass |
| Valid two files | success / 2 / 2 | pass |
| Quota denied | quota skip / 0 / 0 | pass |
| Preflight authority denied | forbidden / 0 / 0 | pass |
| Quota denied but authority withdrawn | forbidden / 0 / 0 | pass |
| Second put writes then errors | error / 0 / 0 | pass |
| First put writes then errors | error / 0 / 0 | pass |
| Second byte verification fails | error / 0 / 0 | pass |
| First byte verification fails | error / 0 / 0 | pass |
| Authority lost between files | forbidden / 0 / 0 | pass |
| Authority lost after last upload | forbidden / 0 / 0 | pass |
| Run closes before commit | conflict / 0 / 0 | pass |
| Run disappears before commit | not found / 0 / 0 | pass |
| Execution disappears before commit | not found / 0 / 0 | pass |
| Second insert fails, known rollback | error / 0 / 0 | pass |
| Known rollback after all inserts | error / 0 / 0 | pass |
| Uncertain commit, actually committed | error / 2 / 2 | pass |
| Uncertain commit, actually rolled back | error / 0 / 2 | pass |
| Uncertain preflight transaction | error / 0 / 0 | pass |
| First cleanup fails after second verification fails | error / 0 / 1, both deletes attempted | pass |
| Unsupported principal | forbidden / 0 / 0 | pass |
| Initially closed run | conflict / 0 / 0 | pass |
| Initially absent result | not found / 0 / 0 | pass |
| Empty input | bad request / 0 / 0 | pass |

24/24 passed. No new defect or correction retest claimed. The simulated uncertain-rollback outcome intentionally preserves objects because commit acknowledgement does not prove absence of metadata; actual recovery/reconciliation and orphan lifecycle remain unverified. Existing operation-completion principle refined: compensation must distinguish known rollback from ambiguous commit and continue independent cleanup attempts after a failure; conservative preservation is not proof of completed reconciliation. No skill activation.

Fresh environment check 2026-12-08T20:36:22Z: Node v22.16.0, tsc on PATH, psql not found, read-only production HEAD curl exit 6 DNS. Prior administrator/browser/credit restrictions not freshly retested; no bypass. No authorized isolated database, actual object storage, authenticated native role/build or MCP. No product changes, hosted dispatch, approval, production writes, protected merge or deployment. Cumulative prior recorded 1785 + 24 = 1809 isolated/comparative invocations, not unique tests or coverage. Next: verify actual native combined execution and recovery/reconciliation rather than infer integration from this matrix, retest scheduler and Zyra corrections when available.


## Independent QA cycle 039 — 2026-12-08, 15:57 Jamaica
### Scheduler temporal-boundary defect retest (#423)
Reconciled 16 returned open PRs (#424,423,422,421,420,419,418,417,416,414,412,411,407,240,191,155). #423 is the new correction owner for independent QA cycles 002 and 018; its changed paths are local-time.ts and existing schedules.service.spec.ts, with 30 regression fixtures reported by Development. #424 manual/policy search and #422 software factory are newly discovered, not executed here. #418 head 6ca2d068a73297827b4da4c9d96d9d94eb599ca9 and #421 head 59be86f78527f776d3595185426dee066361c594 unchanged. Reuse existing scheduler suite and prior finding, do not create duplicate defect or competing implementation. Native requirement/case/skill/locator/defect readback unavailable; no full-team review.

Execution: retrieve exact [predecessor](https://github.com/1alextest/Tesbooboo/blob/fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad/Tesbo-Backend-Nest/src/schedules/local-time.ts) blob 6eb390b4c9f36022810c2669cb2d92e314d5826a and [candidate](https://github.com/1alextest/Tesbooboo/blob/c7ecb9e67a659479157e09579782ab7b77838fd7/Tesbo-Backend-Nest/src/schedules/local-time.ts) blob 890aa454e6dbcd2ea8b7aabaa4c2e0fc4493c410; mechanically remove TS annotations/type declarations and export modifiers; evaluate actual functions in isolated V8. Independent oracle enumerates UTC minutes from 36h before the starting local calendar date to 60h after local date +14, formats in selected zone, admits earliest occurrence per local date before strict-future and permitted-weekday filtering. Shared Intl tz database, different algorithm from production offset sampling; not a tzdb accuracy audit. Six known expectations cross-checked against explicit prior UTC fixtures. Twenty additional independent fixtures not in candidate's reported 30-case list. Phase 1 supply rule, weekday and fixed from instant; phase 2 execute both actual revisions; phase 3 compare exact UTC result or absence against oracle. Tags unit, functional, regression, temporal boundary, lifecycle, positive/negative controls. All UTC; D=daily, W=Sunday-only unless other weekday set specified; timestamps below are 2026 unless marked otherwise.

| Zone / local time / frequency | From UTC | Expected UTC | Predecessor | Candidate |
| --- | --- | --- | --- | --- |
| Berlin 02:30 D | Oct 24 22:00 | Oct 25 00:30 | Oct 25 01:30 | pass |
| Berlin 02:30 D | Oct 25 00:45 | Oct 26 01:30 | Oct 25 01:30 | pass |
| Berlin 02:30 W | Mar 22 01:31 | Apr 5 00:30 | no occurrence | pass |
| New York 02:30 W | Mar 1 07:31 | Mar 15 06:30 | no occurrence | pass |
| Lord Howe 01:45 D | Apr 4 12:00 | Apr 4 14:45 | Apr 4 15:15 | pass |
| Sydney 02:30 W | Sep 26 16:31 | Oct 10 15:30 | no occurrence | pass |
| Dublin 01:15 D | Oct 25 00:30 | Oct 26 01:15 | Oct 25 01:15 | pass |
| Chatham 03:00 D | Apr 4 13:00 | Apr 4 13:15 | Apr 4 14:15 | pass |
| Chatham 03:00 W | Sep 19 14:30 | Oct 3 13:15 | no occurrence | pass |
| Auckland 02:15 D | Apr 4 13:00 | Apr 4 13:15 | Apr 4 14:15 | pass |
| St Johns 01:10 D | Nov 1 04:10 | Nov 2 04:40 | pass | pass |
| St Johns 02:10 W | Mar 1 05:50 | Mar 15 04:40 | no occurrence | pass |
| Casablanca 02:30 D | Feb 15 01:45 | Feb 16 02:30 | Feb 15 02:30 | pass |
| Casablanca 02:30 W | Mar 15 02:31 | Mar 29 01:30 | no occurrence | pass |
| Santiago 00:30 W | Aug 30 04:31 | Sep 13 03:30 | no occurrence | pass |
| Troll 01:45 D | Oct 24 23:50 | Oct 26 01:45 | Oct 25 01:45 | pass |
| Troll 02:15 W | Mar 22 02:16 | Apr 5 00:15 | no occurrence | pass |
| Adelaide 02:05 D | Apr 4 16:00 | Apr 5 16:35 | Apr 4 16:35 | pass |
| Adelaide 02:05 W | Sep 26 16:36 | Oct 10 15:35 | no occurrence | pass |
| Kiritimati 00:00 Fri | Dec 31 09:59:59.999 | Dec 31 10:00 | pass | pass |
| Pago Pago 23:59 D | Dec 31 10:59 | Jan 1 10:59 2027 | pass | pass |
| Kathmandu 00:00 D | Feb 28 18:14:59.999 2028 | Feb 28 18:15 2028 | pass | pass |
| UTC 23:59 Thu | Dec 31 23:59 | Jan 7 23:59 2027 | pass | pass |
| Jamaica 00:00 Mon/Wed/Fri | Dec 7 05:00 | Dec 9 05:00 | pass | pass |
| Tokyo 00:00 D | Dec 7 15:00 | Dec 8 15:00 | pass | pass |
| Eucla 00:15 D | Dec 7 15:29:59.999 | Dec 7 15:30 | pass | pass |

52 comparative invocations, old 8/26 vs candidate 26/26; 18 failing controls corrected, eight unaffected controls retained. Nine previous wrong repeated-instant selections and nine prior no-occurrence outcomes in this matrix (classify by actual observed result, not separate defects). Both existing defect mechanisms independently retested successfully; no new defect, no deployed correction claim. Existing test owner should consider incorporating representative held-out Chatham, Casablanca, Santiago and Troll cases without duplicating the existing matrix. Candidate sampling assumes modern adjacent offset regimes persist six hours; historical subminute offsets, skipped dates outside tested scope, real scheduling worker, persistence, dispatch/duplicate prevention and throughput not tested. Refine existing temporal principle: test calendar semantics against an independently enumerated instant oracle across non-hour, two-hour, midnight and nonstandard seasonal changes; compare first local occurrence before eligibility; validate strict-future semantics at exact calendar boundaries. No skill activation.

Fresh environment 2026-12-08T20:57:29Z: Node v22.16.0, psql not found, production HEAD curl exit 6 DNS, git ls-remote DNS failure; connected browser list_tabs requires originating browser context. Prior cloud credits and local administrator restriction not freshly retested; no bypass. No authorized isolated DB, native app role/build or MCP established, native sync and requirement denominator unavailable. Cumulative prior ledger 1809 + 52 = 1861 comparative/isolated invocations, not unique tests or coverage. No production writes, protected merge, approval, deployment, hosted dispatch or product patch. Next: actual scheduler worker/DB qualification when authorized, #424 search correction independently test, combined #418/#421, existing evidence recovery gap; exact-head CI belongs to Assurance Watch.


## Independent QA cycle 040 — 2026-12-08, 16:00 Jamaica
### Requirement review eligible-source selection (#424)
Reconciled 16 returned open PRs (#424,423,422,421,420,419,418,417,416,414,412,411,407,240,191,155), previous ledger cycle 039, #424 description and changed paths. #424 candidate c3168599bb13bbe61852cfaeef1fc970424291e7/base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad owns existing requirement source search correction; files legacy.service.ts, RequirementSourceSearch.tsx and e2e/ui/skills.spec.ts. Existing Playwright test creates 50 higher-ranked general documents plus matching manual; Development reports embedded PostgreSQL execution, not independently verified this cycle. Reuse existing suite and owner; no new competing source change. Native requirement, defect, skill, case and locator ledger readback unavailable; no independent full-team review.

Execution: retrieve actual searchKnowledgeBase methods at both refs, blobs 4db0af86ce9b34ebd7d64b7e2cea3a8b2f09bc9e and 157eb0fcbb30ac45719d700489ff7bd7700d9a83. Erase TS parameter annotations and Body[] declaration only; execute methods in isolated V8. Simulate PostgreSQL row filtering, ranking and limit with a controlled database callback keyed to emitted SQL; modeled lexical matches, dates, rank and project/deletion fields; equivalent toCamel helper, breadcrumb and access doubles. Original UI requests document and filters returned eligible types; candidate requests review_source and retains defensive filtering. No actual PostgreSQL, native ranking, index, frontend component or provider execution. Oracle defines explicit expected ordered IDs independently of query output. Phase 1 create synthetic inventories with distinct ranked records; phase 2 execute each revision and observe query shape, parameters, access-before-query and response; phase 3 assert eligible identity/order, expected count, project/deletion predicates, removal of searchVector, breadcrumb, and no query on empty term or access denial; candidate review mode additionally requires type predicate before ORDER BY, one query and response total equal to selected list. Tags unit, search contract, boundary, regression, data integrity and modeled authorization. Original no-eligible scenario checks filtered UI list, not original raw total; candidate checks raw eligible total.

| Fixture | Expected selected count | Original | Candidate |
| --- | ---: | --- | --- |
| 55 higher-ranked general + manual/policy | 2 | 0 fail | 2 pass |
| 50 higher-ranked general + manual | 1 | 0 fail | 1 pass |
| 49 higher-ranked general + manual/policy | 2 | 1 fail | 2 pass |
| Two eligible only | 2 | pass | pass |
| No eligible, 55 general | 0 | pass (filtered list) | pass |
| Foreign/deleted governing records plus two live | 2 | pass | pass |
| 51 ranked eligible records | 50 | pass | pass |
| Today filter | 1 | pass | pass |
| Week filter | 2 | pass | pass |
| Month filter | 2 | pass | pass |
| Title-only lexical match | 1 | pass | pass |
| No lexical matches | 0 | pass | pass |
| Uppercase review mode (original equivalent document request) | 2 | pass | pass |
| Blank term | 0/no query | pass | pass |
| Initial access denied | refusal/no query | pass | pass |
| Ordinary document search | 50 general records | pass | pass |
| Unknown mode | 0/no query | pass | pass |
| Two same-title distinct typed records | 2 | pass | pass |

36 comparative invocations: original 15/18, candidate 18/18; three failing controls corrected, no regression among 15 previously passing controls. One existing defect mechanism independently retested at service orchestration level; no new defect. No assertion of actual lexical recall, approval/current applicability, late authority recheck, deterministic equal-rank ordering, SQL correctness under live PostgreSQL, or complete native review journey. Ordinary mode preserved in modeled fixture. Refine existing bounded-selection/evidence principle: apply eligibility predicates before scarce ranking/selection capacity, and verify both included eligible records and excluded neighbors. No duplicate skill or activation.

Fresh local environment at 2026-12-08T21:00:52Z: Node v22.16.0, no psql/postgres on PATH, no PGlite discovered in checked locations; read-only production HEAD curl reports exit 6 DNS. Prior browser administrator/credit/context restrictions not freshly retested, no bypass. No authorized isolated DB, authenticated native role/build or MCP verified. No native sync, requirement denominator or AI accuracy established. Cumulative prior ledger 1861 + 36 = 1897 isolated/comparative invocations, not unique tests or product acceptance. No hosted dispatch, production writes, approval, protected merge or deployment. Next: native requirement reviewer journey and date/scope/approval controls when authorized; independent verification of #422 contribution-profile contract, scheduler worker integration and combined Zyra regression. Assurance Watch retains exact-head CI recovery.


## Independent QA cycle 041 — 2026-12-08, 16:04 Jamaica
### T-462 software factory profile, Git change identity and review basis (#422)
Reconciled 16 returned open PRs (#424,423,422,421,420,419,418,417,416,414,412,411,407,240,191,155), prior cycle 040, #422 exact head f856acccbf901a49fdaac779e2e7f25d1f512e10/base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad. #422 is research/proposed qualification, not a runtime implementation. Existing FR-125/T-462/AC-094 and #417/#411 owners retained. Read [research README](https://github.com/1alextest/Tesbooboo/blob/f856acccbf901a49fdaac779e2e7f25d1f512e10/docs/qa-orchestration/reviews/t462-software-factory/README.md) blob 91d443f8aff65abd12ff44c2760379df14314608 and existing verify-git-boundary.sh blob 11167186aa034e8bb42ebb0361d347b69d60339c. Reuse existing counterexample owner, no new plugin or competing test suite. Existing script already covers ordinary rename into protected path, moved candidate head and clean merge abort. Independent extension covers path quoting, copies, deletion policy, binary additions, base movement and conflicting candidates. Native skill/locator/requirement/case/defect readback unavailable; no full-team review.

Execution: actual Git 2.47.3, Node v22.16.0 and Python in disposable temporary repositories, no product checkout or remote Git mutation. For each of 14 path fixtures initialize main and candidate from a synthetic base file, perform rename/copy/add/modify/delete, commit fixture, collect actual git diff --name-status -M -C --find-copies-harder main...candidate and equivalent -z output. Execute the exact simplified legacy predicate from the #422 shell fixture in Node (first tab-separated path; any deletion or protected/ prefix escalates). Independent Python structured comparator consumes status and one path or two paths for R/C from NUL-delimited records; asserts recognized status and record length, checks both paths and deletion. Expected boolean predeclared per fixture. This is a diagnostic reference oracle, not a proposed production parser or full upstream CLI test. Copy detection explicitly enabled in this experiment; no claim upstream enables copy detection. Four additional controls compare actual Git ref identities or detect conflict from a real local --no-commit --no-ff merge and abort to clean status. No native GitHub gate, protected branch, trusted oracle execution, worker, plugin runtime or actual stale approval bypass tested. Tags security boundary, data integrity, regression, integration experiment, temporal identity, negative/positive.

| Fixture | Escalate expected | Simplified legacy | Structured comparator |
| --- | --- | --- | --- |
| Ordinary to protected rename | yes | no (fail) | yes |
| Protected to ordinary rename | yes | yes | yes |
| Ordinary rename | no | no | no |
| Protected to protected rename | yes | yes | yes |
| Unicode protected destination | yes | no (fail) | yes |
| Tab protected destination | yes | no (fail) | yes |
| Newline in protected source renamed out | yes | no (fail) | yes |
| Copy into protected (C100) | yes | no (fail) | yes |
| Ordinary deletion | yes | yes | yes |
| Protected modification | yes | yes | yes |
| Ordinary modification | no | no | no |
| Binary protected addition | yes | yes | yes |
| Binary ordinary addition | no | no | no |
| Similar prefix protected-other | no | no | no |

Actual path records include R100 ordinary/a.txt -> protected/a.txt, R100 with quoted tab/Unicode/newline paths, C100 ordinary/a.txt -> protected/copied.txt. Legacy predicate 9/14, structured comparator 14/14; five false negatives. Rename destination is known from existing #422 counterexample; filename quoting and copy are extensions of the same change-set completeness concern, not five new Tesbo defects. Additional controls: unchanged exact head/base identity equal, moved head differs, moved base differs even with same candidate head, two branches changing same config.txt cause actual merge conflict and abort leaves clean working tree. All four passed. 18 fixture-level independent controls with expected outcomes (18/18 reference checks), 14 paired legacy decisions tracked separately, not counted as another 14 execution fixtures. No runtime candidate promotion or approval. Proposed design gate: require structured full change-set identity and explicit handling of unknown records, pin both base/head and actual policy/check configuration; qualify merged result using existing GitHub controls. No path classifier alone establishes security, oracle independence or actual integrated effect. Refine existing evidence identity/authority principles, not a new active Skill.

Fresh environment 2026-12-08T21:04:16Z: Git 2.47.3, Node v22.16.0; production read-only HEAD curl exit 6 DNS; psql not found. Previous cloud/connected-browser/admin restrictions not freshly retested, no bypass. No authenticated native app build/role, isolated QA DB or MCP verified, native synchronization and requirement coverage unavailable. Cumulative prior recorded 1897 + 18 = 1915 fixture-level independent invocations (legacy comparisons separately noted). No native product execution, hosted dispatch, product change, production write, protected merge, deployment or approval. Next: #422 owner reconcile expanded counterexamples, independent trusted-oracle and combined-check design, compare existing native Task/PR/CI path before any adapter; actual authorized reviewer/scheduler/Zyra integration remains outstanding.


## Independent QA cycle 042 — 2026-12-08, 17:01 Jamaica
### V1 consolidation: stale schedule edit retest and distinct recovery/finalization fencing finding
Reconciled 18 returned open PRs (#426,425,424,423,422,421,420,419,418,417,416,414,412,411,407,240,191,155), existing #407 cycles and handoff 7531355465, #425 exact head 4ee14fffbb150b0a8dd148a29188a95a23e3c103/base fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad, #423 current head 7c9e772096abf8c191b641ccb50591b68afa45d3 (local-time.ts blob 890aa454e6dbcd2ea8b7aabaa4c2e0fc4493c410), #411 roadmap head 83b799712085b49b3958d4ea21d780709404e3ea and T-463/AC-095 proposed acceptance sections, AGENTS 8/9/10/18, docs/e2e-coverage-waves.md and e2e/README.md. #426 owns activity pages, not scheduler. Existing schedules.service.spec.ts blob 73de7e45db2c99dd044aef7880d230f828d24c42 and e2e/api/execution-ops.spec.ts blob 1836da585442588f8107594974f1be327408b960 remain owners (EXO-A-08/TES-TC-181 and EXO-A-08b/TES-TC-922). #425 adds deterministic real database lock-wait test for synthetic claim/completion transition and HTTP conflict/refresh/retry; NOT RUN independently. #425 and #423 own distinct defects; recovery/finalization risk explicitly identified in existing #407 handoff, not a duplicate native defect or competing product branch. Native skill/locator/requirement/case/defect readback still unavailable. No full-team or native UX review claimed.

Execution A: retrieve [predecessor](https://github.com/1alextest/Tesbooboo/blob/fd3828f4fcd3adc80d4a51fa93b16f0aac1228ad/Tesbo-Backend-Nest/src/schedules/schedules.service.ts) blob 8d77b5304ad60965863e8600c5ab34357933201a and [candidate](https://github.com/1alextest/Tesbooboo/blob/4ee14fffbb150b0a8dd148a29188a95a23e3c103/Tesbo-Backend-Nest/src/schedules/schedules.service.ts) blob 4c5dacd891903af13047363aeb37e4c6f486a3c3. Execute actual retrieved requireProject, requireSchedule, view, updateForUser and validation/compute helpers in V8 after TS annotation removal, with both revisions composed in-memory with the current #423 nextLocalRunAt. This is not a combined Git checkout or merge result. Initial extraction failed to compile due to object wrapper; fixed with class wrapper, no test executed in that attempt. Fixed synthetic clock; modeled PostgreSQL select snapshot, update predicate/tuple witness and row changes, membership double, exceptions, cycle row. Independent expectations: on stale edit no successful write, exact preserved row, SCHEDULE_CHANGED; on explicit refresh new update uses current cadence; ordinary mutations return expected dates and no witness field. Default time 2026-12-08T12:00Z, initial next 2026-12-10T12:00Z, advanced next 2026-12-11T12:00Z. Test tags: unit, contract, modeled concurrency, lifecycle, regression, data integrity, modeled authorization. Phase 1 read original synthetic schedule, phase 2 inject transition just before emitted UPDATE, phase 3 compare modeled persisted row and outcome, phase 4 refresh/retry where specified. Actual PostgreSQL xmin, READ COMMITTED recheck, transaction locks, HTTP status mapping, permission fencing and worker execution NOT tested.

| Control | Base composed with #423 | #425 composed with #423 |
| --- | --- | --- |
| Idle rename retains initial cadence | pass | pass |
| Claim after read, advanced cadence | stale write, restores initial cadence | conflict, no write |
| Completed claim after read | stale write, restores initial cadence | conflict; retry retains advanced cadence |
| Concurrent rename | stale write | conflict; retry succeeds |
| Same-value row rewrite | stale write | conflict; retry succeeds |
| Row deleted after read | TypeError reading cycle_id | SCHEDULE_CHANGED |
| Already running | conflict, no update | same |
| Nonmember initially | modeled refusal/no update | same |
| Interval change to 120 minutes | 14:00Z | same |
| Recurring timezone-only edit | initial cadence retained | same |
| Enable disabled 30-minute rule | 12:30Z | same |
| Rename fired one-time rule | null next retained | same |
| Daily rule edit during completion | stale write changes next to Dec 9 10:00Z | conflict, unchanged |
| Berlin weekly skipped time (Mar 22 01:31Z) | Apr 5 00:30Z | same |
| Berlin repeated time (Oct 25 00:45Z) | Oct 26 01:30Z | same |
| Invalid interval 0 | validation refusal/no update | same |

32 primary comparative controls: base 10/16, candidate 16/16; six original failures corrected in model, three additional explicit successful retry calls included within candidate scenarios. Both versions use current #423 calendar to isolate #425 edit change; do not attribute calendar improvements to #425. No deployed correction or native worker result. Candidate QA verdict is conditional on actual PostgreSQL lock-wait/API retest.

Execution B: distinct worker ownership risk (candidate reference QA-042, no native ID). From same exact candidate blob, execute actual recoverInterrupted and runClaimed bodies after signature/generic removal in V8 with modeled storage callback applying emitted WHERE id predicate, synthetic nextLocalFor date and legacy createCycleFromScheduledRun success/error. Attempt A snapshot; inject completed or replacement B state after SELECT or while run creation waits. Attempt labels A/B are harness-only, not native fields. Oracle preserves newer attempt/cadence and completed state; genuine uninterrupted completion/recovery positive controls. No actual worker process, lease, external effect, database concurrency or duplicate run creation verified. Initial next 2026-12-09T09:00Z; replacement next 2026-12-10T10:00Z. Each invoked method issued one modeled update.

| Scenario | Expected | Observed | Verdict |
| --- | --- | --- | --- |
| Genuine interrupted claim | idle/error, next Dec 9 | same | pass |
| Recovery reads stuck A, A completes before update | idle/success, next Dec 10 | idle/error, next Dec 9 | fail |
| Recovery reads stuck A, B owns claim before update | B running, next Dec 10 | B cleared, next Dec 9 | fail |
| Ordinary worker success | idle/success, next Dec 9 | same | pass |
| Ordinary worker failure | idle/error, next Dec 9 | same | pass |
| Late A success after B claim | B running, next Dec 10 | B cleared, next Dec 9 | fail |
| Late A failure after B claim | B running, next Dec 10 | B cleared, next Dec 9 | fail |
| Late A success after recovery and cadence edit | new local time and next Dec 10, recovery status retained | local time 10:00 retained but next Dec 9 and status success | fail |

8 independent modeled method invocations, 3 pass/5 fail. Source-level mechanism: recovery SELECT and update separated, recovery and both finalization paths mutate by id only; no current attempt/claim witness at effect boundary. Treat as two related failure surfaces under one worker fencing investigation, not five defects or a proven production incident. Provisional high risk to scheduler integrity (wrong status, unintended claim release, overwritten cadence, possible duplicate/missed dispatch; downstream effect not demonstrated). Development handoff via existing #407 and #425 discussion: reconcile ownership first; fence recovery and finalization against exact current attempt, qualify run creation effect separately (stale result rejection cannot undo an already created run), and verify actual two-connection/multi-worker pause/recovery/resume with positive/negative controls in existing suite. Existing #425 edit fence should remain scoped; do not duplicate branch or infer a timestamp/xmin witness is sufficient across long-lived attempts. Distill against existing AGENTS 8/9/10: temporal eligibility is not durable ownership; independently verify effect fencing at recovery and finalization, preserve known committed effects and reconcile uncertain attempts. No skill activation.

### V1 campaign / access / measurement
Existing coverage-wave tracker historical Aug 14 route/page reference figures are not December native coverage; existing e2e README inventory at 399b1803 Nov 25 is 3,092 collected entries (1,901 API, 1,191 UI), 1,384 distinct declared IDs and 357/377 HTTP route-method references, 57/59 UI pages. Neither is current requirements or execution coverage. Current denominator needs authenticated native requirements/cases + exact deployed build and fresh collection. Reuse existing suites and planned acceptance owners; order of next actual journey qualification: (1) role/tenant gate and project membership positive/negative; (2) governed requirements -> approved case revision -> run/execution/evidence -> defect/fix/retest with independent readback; (3) manuals/policies/skills exact approval and #424 discovery; (4) #423/#425 scheduler and separate worker fencing; (5) Zyra/MCP/graph, carry-forward and trace/source verification; (6) UX/accessibility, activity #426, interruptions, roadmap #411 only as available; (7) isolated performance/operability. For each record role, project, build, exact case/requirement, execution evidence, actual effect and negative control separately. Do not claim roadmap prototype acceptance or native journey from isolated controls.

Fresh 2026-12-08T21:59:34Z container: curl HEAD exit 6 DNS, Node v22.16.0, Python Playwright installed, psql/postgres/initdb absent on PATH, psycopg/pglite absent. Fresh read-only cloud browser attempt explicitly returned insufficient_credits; no browser run. No new infrastructure defect or test counted. No authorized isolated DB/API/UI target, authenticated role or build, MCP or native sync. Existing stage configuration is not proof of permission to use it or mutate its data. Require reachable owner-designated isolated stack (API/UI/DB, worker settings, safe mail sink, exact build), synthetic owner/manager/QA/developer/nonmember identities via trusted injection, browser credits or permitted connected execution, project-scoped MCP with governed approval boundaries. No blind global setup against production. This cycle: 40 primary isolated/model controls (32 comparative and 8 worker), 3 extra retry calls nested in fixtures, zero independently executed full-suite or deployed/native tests; do not aggregate these as V1 coverage or acceptance. Historical 1915 fixture invocations are prior mixed-method ledger count, not native coverage. No hosted dispatch, production writes, competing product fix, approval, protected merge or deployment. #426 next independent activity regression and native campaign when access available; #425 owner receives conditional verdict and worker fencing finding through existing handoff.
