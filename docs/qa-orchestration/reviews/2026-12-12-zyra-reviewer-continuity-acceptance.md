# Zyra human QA reviewer acceptance — 12 December 2026

**Disposition:** PARTIAL — test implementation committed; exact-head hosted execution pending. Live authenticated user acceptance not established. **Owner:** existing independent QA execution and FR-124/T-459 quality-evaluation owners. **Scope:** one native, human-controlled Zyra Change impact review → case → run-handoff → return/reload journey. **Not:** a new release gate, additional evaluator, independent AI discovery trial, native Tesbo Run, or approval.

## Reconciliation and existing ownership

- Reuse merged [#270](https://github.com/1alextest/Tesbooboo/pull/270) human-first change review, [#432](https://github.com/1alextest/Tesbooboo/pull/432) authorized case expectations, and [#433](https://github.com/1alextest/Tesbooboo/pull/433) source guidance. All are on `development`.
- [#414](https://github.com/1alextest/Tesbooboo/pull/414) retains server-side current-case approval/admission authority; this test does not change that logic.
- [#428](https://github.com/1alextest/Tesbooboo/pull/428) retains task board and knowledge recovery. Roadmap [#411](https://github.com/1alextest/Tesbooboo/pull/411) is a separately scoped specification/backlog. Automation/retest, semantic inference and security/release remain with their existing owners.
- Existing independent [QA execution baseline and follow-up](2026-12-07-independent-qa-execution-baseline.md) is retained, not copied. This document is one bounded test handoff in the same review family, not a separate quality scorecard.
- Existing [e2e/ui/zyra.spec.ts](../../../e2e/ui/zyra.spec.ts) already provisions one disposable tenant, creates a real native Draft case and human-approves it, persists a graph review receipt, uses the existing authorized QA browser, selects a native Run and verifies durable graph-run-case links. It tests denied/wrong-identity case reads, current Draft refusal, source-only and foreign-project references. The new assertions extend **that same test**, not a separate parallel fixture.

## Acceptance matrix — check, evidence and limits

| ID | Reviewer task / expected observable outcome | Existing or new verification | Current status |
| --- | --- | --- | --- |
| ZA-01 | Opening a committed change explains its observed scope, unverified source freshness, and the next human QA decision. | Existing `qa-review-focus-${historyId}` assertions against a stored review receipt. | Authored and previously hosted within existing suite; no new-head result yet. |
| ZA-02 | Reviewer explicitly inspects the exact authorized case title, preconditions and ordered recorded expectations, not inferred outcomes. | Existing #432 real persisted case GET and collapsed preview, malformed/empty/long control responses. | Implemented and previously CI-tested; live production case not verified. |
| ZA-03 | Current Draft/denied/mismatched case reads do not imply current approval or permit a new native Run. | Existing real Draft switch and write refusal, 403, identity mismatch; new post-navigation fresh current read. | Test authored; new-head execution pending. |
| ZA-04 | Reviewer can reach the exact native case, while the existing run-selection and handoff records preserve their identity. | Existing route-resolve/current native links; new return-navigation asserts two exact persisted Run links. | Test authored; new-head execution pending. |
| ZA-05 | After leaving the case view and reloading the change review, the exact receipt, selected Run links and current case state remain inspectable without another execution or duplicate handoff. | New `page.goBack()`, `page.reload()`, live case read, persisted link-count and unchanged native Run-count assertions. | Test authored; new-head execution pending. |
| ZA-06 | An unfamiliar QA reviewer understands evidence, permission, uncertainty and release authority; independently discovered omissions are correctly adjudicated. | Requires actual authenticated human comprehension, governed FR-124 held-out trial, authorized sources, and current build/role evidence. Synthetic browser assertions cannot substitute. | **NOT RUN / BLOCKED** for live user acceptance. |

## New discriminating regression and trace

The existing final case navigation only verified the destination URL. Added read-back on returning and reloading the same QA workspace:
1. Refind exact saved history by its committed `historyId`, not case title or list position.
2. Recheck current native case in the QA user's project after navigation: it is now **Draft** (the fixture deliberately changed the state), not the earlier Approved snapshot.
3. Reopen the existing handoff panel and verify each created Run has exactly its own persisted link without creating or replaying a Run.
4. Preserve source-only findings in the same history and verify no change is incorrectly treated as confirmed coverage.

No new platform route, record type, test account outside the disposable CI tenant, permission, migration, workflow, evaluator, product UI, or side-effect owner is introduced. Do not count a read-only graph nomination, a selected case, a generated script, a displayed execution status, or a previous successful UI read as independent release evidence.

## Live/browser and local execution prerequisites

As of this attempt, Browser Use could not start (provider reports insufficient credits) and Skyvern cloud browser session creation returned HTTP 402 / payment setup required. The read-only Browser extension has no originating browser context. Container DNS also cannot resolve the designated Railway or GitHub hosts. **None of these is a tested Tesbo outage.** No local authenticated Tesbo app, database, project-scoped MCP writer or approved disposable environment has been established; do not run existing provisioning suites blindly against production.

The existing CI suite has real disposable native records and must execute the new assertions with normal test data isolation and cleanup. Hosted green workflow groups at older heads do not qualify this test revision.

## Admission / next action

- Run the current commit through the existing `e2e/ui/zyra.spec.ts` Playwright smoke selection and verify the exact named graph review test, frontend/E2E type checks, authenticated test/Run creation, and complete cleanup. Examine the **actual test/job result**, not only the workflow group status.
- Reconcile with latest #414/#428 shared-test changes and rerun the final combined tree. Preserve genuine failure evidence rather than skipping or rewriting assertions.
- When an approved browser session and suitable safe project exist, perform the authentic ZA-01–ZA-06 walkthrough. Capture exact environment/build, actor/role, project, case, requirement, Run, test attempt and evidence identity, reviewer answers/observed behavior and source freshness. Distinguish unavailable from false/no findings. No accidental production writes.
- Only claim complete lifecycle acceptance when a real governed change can be followed from source and approved expectation through actual execution/evidence, defect/correction, and authorized human decision. The planned independent omission-discovery trial is a separate evaluation, not a condition that authorizes this test to invent a decision.

**Rollback:** revert this test-only Playwright addition and this review note through normal protected review; no product or stored business records are changed.
