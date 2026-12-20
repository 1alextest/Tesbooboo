## Purpose and named scope

Describe what changed and why.

## Architecture, reuse and impact

- Base/head revision and existing authoritative owner:
- Existing implementation/helper/component/workflow inspected (paths):
- Reuse / extend / compose / extract / new, and why:
- Affected entry points and downstream consumers (REST, MCP, jobs, data, UI, SDK, reports):
- Impact-plan artifact and gaps requiring human review:

Follow the canonical principles in `AGENTS.md`; static mapping does not prove behavior.
Affected areas need verification, not gratuitous edits in every layer.

## Validation

- Exact commands and results, tied to the current head:
- Selected versus executed tests, skips and unverified paths:
- [ ] Architecture/reuse and migration-history gates checked
- [ ] Existing impacted backend/frontend/SDK/contract lanes checked
- [ ] Product E2E run under `CLAUDE.md`, or explicitly reported blocked/not run
- [ ] Documentation updated, if needed

## Coupled scope

List necessary cross-area changes and their justification.

## Findings not fixed

Give file/source evidence, consequence and next action. Do not silently expand scope.

## Deliberately not done, limitations and rollback

Include configuration/migration steps, remaining owner decisions and rollback.

## User-facing acceptance

For a user-facing change, record the following in the validation evidence. For internal work, explain which consumer benefits and why no interface change is needed.

- Who encounters the change, where can they discover it, and which task gets easier?
- Which information is needed for a human decision, and which is agent working material or technical provenance? Keep the default human flow task-oriented; preserve necessary decision inputs and discoverable authorized inspection of secondary details.
- What is the starting state, next action and observable outcome? Include the handoff to the next screen or record.
- What happens with empty, unavailable or stale data and restricted access? Check keyboard interaction and narrow layouts where relevant.
- Which browser journey ran, against which revision, role and environment? Distinguish fixtures, integrated tests and deployed verification. Identify any missing evidence and who can verify it.
- What observed effort, error or rework changed? Mark benefits unmeasured until the comparison is available.
