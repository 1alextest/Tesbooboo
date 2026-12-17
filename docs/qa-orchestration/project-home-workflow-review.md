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
