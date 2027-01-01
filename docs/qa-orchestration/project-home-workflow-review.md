# Resuming QA work from Project home

Review date 17 December 2026. Development baseline b087f397a. This record traces D-01 and T-423 to the current application. The authenticated production observation used the TESBOPROJECT owner view. The deployed commit was unknown. The proposed interface changes below require release verification.

| Journey | Baseline observation and implementation owner | Candidate behaviour and remaining gap |
| --- | --- | --- |
| Project home | The dashboard showed 75 cases, one open bug, no runs and recent activity. The saved action was elsewhere. | Continue testing surfaces the pinned action, open bugs and relevant review links. No inference about priority, personal assignment or changes since last login. |
| Roadmap | The existing roadmap controller reads the pinned document version. The live saved action included historical PR status. | Reuse its list and exact version link. Never treat most recently pinned as most important. Compare the revision with current activity before acting. A failed read offers retry. |
| Requirements | The live disconnected state led only to integration settings. The legacy requirements summary counts mapped tickets with at least one linked active case. | Offer the Knowledge base and change review. A document alone does not create a tracked ticket. Show an unknown percentage without a denominator. |
| Test cases | All 75 live cases were drafts. The repository summary and filtered list have different scopes. | Draft, In Review and Approved toggle the existing list filter. Preserve suite and other constraints. The combined deprecated and archived count remains informational. |
| Execution | The empty Runs screen directed users to create a run. A failed list request could look empty. | Offer case review to run managers and explain when results and evidence are recorded. Distinguish failed reads, stale lists and confirmed empty results. Preserve existing approval rules. |
| Investigation | Change impact review already owns source setup, candidates, verification and native links. This was verified in source. | Surface it on Home, Requirements and Agents. Return to tasks and reports from review. Independent exploratory session capture and conversion are outside this navigation change. |
| Agents | Live catalogue grouped one active and two future agents. Task access also existed in the sidebar and modal. | Separate availability counts and surface active task count with board access. A task count cannot establish approval, online presence or completion. |
| Insights | Live 0% referred to executed cases. Home showed an unavailable requirement percentage. The legacy coverageBySuite query excludes Untested results. | Show executed and total cases. No denominator displays a dash. Time saved, release readiness and semantic confidence cannot be inferred from this measure. |

## Acceptance and evidence

Follow Project home to a saved revision after a newer version has been submitted. Verify project identity, version and criterion evidence. Exercise no milestone, multiple plans, mismatched project and retry. Check 390px and desktop widths, keyboard focus, long action text and a restricted user. Compare a failed runs request with an empty success. Confirm case filters do not mutate approval status. Verify the execution denominator with no cases and with unexecuted cases.

The repository tests live in project-dashboard, knowledge-base and testcases-repository under e2e/ui. The PR records the checks actually executed. The next integrated run requires the disposable screens tenant. Never use the production project for destructive fixtures.

For native review, locate existing TESBOPROJECT roadmap and dashboard cases before proposing revisions. Reuse the pinned milestone and link actual results only after execution. The manual changes here track the candidate interface. No policy, Skill, permission, database or publication changes are required. No duplicate agent task, bug or evidence record is justified by the isolated fixtures.

For the existing FR-124 comparison, record time to the correct revision, wrong-plan selections, navigation steps, assistance and missed evidence under equivalent starting conditions. No human efficiency gain has been measured. Keep semantic provenance, distillation and internal scoring in their existing owners. Expose a recommendation only when its source, limitations and permitted action can travel with it.

## Follow-up against development 27379eac9

The signed-in production check still showed the earlier dashboard. Verify the deployed revision before attributing any visible change to this work. PR #492 already contains the continuation region and the roadmap destination. Extend that region using the existing dashboard summary and complete run list, with the recent panel still limited to four entries.

| Review | Decision and boundary |
| --- | --- |
| Product | Show the reason for a suggestion. Use the selected, current failed execution for a regression brief. Check any notes against evidence before reusing them. |
| UX | Group Open and Reopened only for the summary handoff. Preserve the exact status filters. A failed read offers recovery and cannot establish an empty result. |
| Human factors | Keep one current navigation destination, restore focus on compact navigation changes and show the complete saved instruction alongside its revision. |
| Architecture | Derive plan and run controls from the project membership returned by the API. Unknown roles get no creation controls. Existing server checks remain authoritative. |
| QA | Extend the FR-124 discovery scorecard with optional continuation observations. The six practice assignments have no outcomes. |

Suggested review lists critical or high severity bugs first, then active failed or blocked runs, remaining open bugs, requirements with missing case links and pending tests. Ignore closed and empty runs. A rounded coverage percentage can hide small gaps. Inspect the requirements filter directly when checking completeness. Linked cases do not prove execution. Recent agent task counts cover only the returned sample.

After deployment, repeat the same project, role and viewport checks. Follow a failure outside the recent four into the Failed filter and clear it. Compare a draft-only repository with a mixed one. Reopen a pinned plan from a fresh session, check the original evidence and record assistance and incorrect selections in the existing comparison before claiming a benefit.

## Human workflow review, 23 December 2026

The production owner view still showed 75 test cases, one medium bug, zero active runs and no Continue testing section. The development baseline for this comparison is bdd7cf8. Use the same project, role, data and viewport for both builds. An empty production project history cannot exercise the failed-run path.

| Task | Change to verify | Guard against regression |
| --- | --- | --- |
| Resume work | Put the current suggestion before the saved plan on narrow screens. Keep the reason with the action. | A plan remains a pinned revision. Preserve the warning, multiple-plan choice, unavailable state and direct roadmap link. |
| Inspect activity | Keep human events visible. Expand agent events and tools on demand. | Show the agent count and identity. Never remove a decision, warning or source record from its owning workflow. |
| Find a case | Use the suite picker on a phone. Apply Approved, then return to the same suite after clearing filters. | Retain the suite and unrelated URL parameters. Verify keyboard focus, resize and filtered results. |
| Review a run | Use the result counts themselves to inspect failed or pending cases. | Skipped cases count toward progress. They do not contribute to pass rate. A skipped-only run has no verdict. Preserve source exceptions. |

Use the existing FR-124 RESUME_WORK comparison and the existing fresh-context roadmap check. Record wrong selections, assistance, lost evidence and elapsed time separately for equivalent tasks. A browser regression pass establishes behavior only. Keep participant results empty until observed and independently adjudicated.
