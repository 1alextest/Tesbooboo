# Work Package B — Governed manuals and policies (design note, first slice)

**Status:** Draft for review. Not approved, not frozen, no acceptance claimed.
**Date:** 2026-11-23
**Scope owner:** existing Knowledge Base document identity, folders and governed
`knowledge_document_versions`; existing shared review machinery.
**Source:** `docs/specs/agent-synchronized-engineering/implementation-plan.md` Work Package B; `design.md`
native-KB ownership; `AGENT_RULE_TEMPLATE.md`; R-ASE-06.

---

## 1. First-slice scope

This note begins the Work Package B workflow. The first slice is deliberately bounded to:

- authoring a **user manual** or **policy** in the existing KB;
- a typed metadata extension that keeps audience, subtype, confidentiality, distribution, source authority,
  effectivity and enforcement references distinct;
- submitting an exact version through the existing governed-version writer;
- an owner/manager exact-version approve/reject decision through the shared review machinery;
- immutable history, exact-version content and authoritative readback in the KB document surface (a computed
  submitted-vs-current diff is a follow-up; the full exact snapshot is shown).

It does **not** yet implement effective manual/policy Skill staging or agent-authored candidate apply,
audience-specific public views, policy enforcement execution, or Zyra exposure of the new types. Those are
explicit follow-ups/owner decisions in §8, not silently claimed.

---

## 2. Existing representation (source-verified)

| Capability | Existing representation | What it covers / does not cover |
| --- | --- | --- |
| Document identity and folder | `knowledge_documents` (`id`, `organization_id`, `project_id`, `folder_id`, `title`, `is_deleted`) | Reused unchanged. |
| Body and editor content | `knowledge_documents.content_json` (TipTap document), `content_html`, `content_text` | `content_json` is the editor's document body. It is not a place for governance metadata without corrupting the editor contract. |
| Type and review status | `document_type` (V45/V159 CHECK), `status`, `is_ai_generated`, `reviewed_by`, `reviewed_at`, `reviewed_version_id` | Review status exists. There is no manual/policy type and no generic governed-document decision. |
| Provider provenance | `source_provider`, `source_external_id`, `source_url`, `source_role`, `source_synced_by/at`, `is_read_only` | Provider-owned mirrors are read-only and carry their actual provenance. Legacy rows keep these values. |
| Version substrate | `knowledge_document_versions` (`version_number`, exact title/content copies, `snapshot_kind` submitted/approved/rejected, `snapshot_metadata`, `submission_key`, `changed_summary`, `changed_fields`, immutability trigger) | Immutable exact versions and review snapshots exist. `snapshot_metadata.contentDigest` binds the exact document bytes. |
| Governed writer | `writeKnowledgeGovernedVersion` (submitted/approved/rejected) | Writes immutable snapshots with actor, authority, digest and source binding. Reused. |
| Submission | `submitKnowledgeDocument` with `expectedRevision` + `submissionKey` | Exact-revision, idempotent submitted snapshot. Reused. |
| Existing approvals | `approveRequirementVersion`, AI-memory review | Requirement-specific or AI-memory-specific. No generic manual/policy approval. |
| Revision and digest | `KNOWLEDGE_DOCUMENT_REVISION_SQL`, `knowledgeDocumentContentDigest` | Revision hashes the current row; digest binds project/folder/title/body/type/source. Governance metadata must participate or an approval could survive a metadata change. |
| AI context exposure | `knowledgeDocumentAiContextSql` | Non-`ai_memory` documents are currently eligible for AI context without an approval/exposure gate. New confidential/external types must be excluded until a policy exists. |
| KB UI | Document templates/types, editor, history/diff (`ChangeHistoryList`), AI-memory review | Authoring/history/diff components are reusable. There is no manual/policy metadata form, submit-for-review control, or generic exact-version decision panel. |

### 2.1 Exact gap

1. `document_type` does not admit `user_manual` or `policy` (V45/V159 CHECK).
2. Audience, subtype, confidentiality, distribution, source authority, effectivity and enforcement references have
   no typed, queryable representation. `source_role` describes provider mirror/notes, not audience or authority;
   `status` describes review state, not effectivity.
3. There is no owner/manager exact-version decision for these types; only AI memory and requirements are approved.
4. New non-`ai_memory` types would be eligible for Zyra context under the current SQL, which would leak a
   confidential/external document without an exposure policy.

---

## 3. Narrow typed extension

### 3.1 Schema

Add to `knowledge_documents` (new migration):

```sql
ALTER TABLE knowledge_documents DROP CONSTRAINT knowledge_documents_document_type_check;
ALTER TABLE knowledge_documents ADD CONSTRAINT knowledge_documents_document_type_check
  CHECK (document_type IN ('general','requirement_note','test_data_note','api_note','release_note','ai_memory','skill','user_manual','policy'));

ALTER TABLE knowledge_documents
  ADD COLUMN governed_metadata JSONB NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(governed_metadata) = 'object');
```

`governed_metadata` is the current typed projection; every submitted/approved/rejected version snapshot records the
exact metadata and includes it in the content digest. Legacy rows default to `{}` and keep their existing digests,
source fields and review state.

### 3.2 Field contract

For `user_manual` and `policy` only:

```jsonc
{
  "schemaVersion": "tesbo-governed-document/1",
  "audience": "internal" | "external",
  "subtype": "<type-specific value>",
  "confidentiality": "public" | "internal" | "confidential" | "restricted",
  "distribution": "internal" | "external" | "withheld",
  "sourceAuthority": {
    "kind": "internal" | "external" | "regulatory" | "contractual" | "other",
    "label": "1-200 chars",
    "reference": "1-500 chars or null"
  },
  "effectivity": {
    "from": "YYYY-MM-DD or null",
    "to": "YYYY-MM-DD or null"
  },
  "enforcementRefs": ["0-20 strings, each 1-500 chars, policy only"]
}
```

- Manual subtypes: `manual`, `quick_start`, `reference`, `runbook`.
- Policy subtypes: `policy`, `standard`, `procedure`, `guideline`.
- Non-governed document types must keep `{}`; unknown keys are rejected for governed types.
- Dates must be real calendar dates. `Date.parse` rolls `2026-02-31` forward to March, so validation
  round-trips the parsed value through `toISOString().slice(0, 10)` and compares it with the input.
- `effectivity.from <= effectivity.to` when both exist.
- No implicit relation between audience, distribution and confidentiality: an external-audience document can be
  withheld from distribution; a public-confidentiality document can still be internal-audience; source authority is
  not approval.
- Approval is **not** a metadata field. It is the existing `status` + `reviewed_*` + exact approved snapshot.
- Effectivity is **not** approval: an approved document can be future-effective or expired.

### 3.3 Digest and snapshot invariants

- `knowledgeDocumentContentDigest` includes `governed_metadata` when it is non-empty; legacy `{}` rows keep their
  existing digest basis.
- `writeKnowledgeGovernedVersion` records `governedMetadata` and the exact `contentDigest` in the immutable snapshot.
- Approval requires the submitted version's digest to match the current document exactly, so a metadata edit after
  submission invalidates the old approval.
- Restoring a governed decision snapshot restores the snapshot's content **and** metadata together. Autosave
  snapshots carry no metadata, so restoring one keeps the current metadata and the trigger re-drafts the document;
  that narrower exception is recorded in §8.12.

### 3.4 Writers / readers

| Surface | Change |
| --- | --- |
| `createKnowledgeDocument` | Accept and validate `governedMetadata`; default `{}`; new types require the full contract. |
| `updateKnowledgeDocument` / `writeKnowledgeDocument` | Accept, validate, store; treat a metadata change as content changed; exact-revision CAS. |
| `submitKnowledgeDocument` | Snapshots the exact document including metadata; only a `draft` can be submitted, and a repeat of the same `submissionKey` still returns its original receipt after a later decision. |
| New `approveGovernedKnowledgeDocument` / `rejectGovernedKnowledgeDocument` | Owner/manager human-session exact-version decision for manual/policy; content digest; approved/rejected snapshot; `reviewed_version_id`/status; replay; stale conflict. |
| `restoreKnowledgeDocumentVersion` | For governed types, restore the snapshot's governed metadata with the body. |
| `getKnowledgeDocument` / list / version history | Return metadata and snapshot metadata. |
| KB UI | Type templates, metadata form, submit-for-review, exact submitted-version review/readback/approve/reject, a read-only exact-version timeline, and history. Submit routes through the editor write queue and writes the current editor body + metadata before the exact submission. |
| Zyra AI context / RAG | New types excluded until the exposure policy in §8 is approved. New and duplicated governed rows are created `embedding_status='unsupported'`; the boot sweep and embedding processor also exclude `user_manual`/`policy` so a status reset or an already-queued job cannot leak text. |

### 3.4.1 Ambiguous Submit recovery

A governed Submit crosses two distinct server commits: editor UPDATE and immutable submission POST.
The editor write queue serializes these client actions but does not make them an atomic DB transaction.
After UPDATE acknowledges, retain the returned edit revision, immutable submission key, and
a snapshot fingerprint of the editor title/body/metadata. If POST fails or its response is lost,
the next same-key attempt must **not repeat UPDATE**: first read the authoritative document
and replay POST with the original revision/key. The server's exact-key receipt resolves
a prior successful POST, even if a later decision changed document status. Reject retries
after intervening local editor changes rather than quietly submitting a different draft.
Keep pending ambiguity on network/readback failure; never manufacture success.

Regression coverage: KBU-72 proves pre-UPDATE failure retains the editor draft without a
submission. KBU-73 runs both pre-POST-commit failure and post-commit response loss,
verifies same-key replay, no duplicate editor UPDATE, one immutable submitted version,
and preservation of visible content. KBU-74 forces a competing external edit after the
first POST fails and asserts that retry neither overwrites the competing revision nor
manufactures a submitted snapshot, while retaining the visible local draft. KBU-75 verifies that an exact-key retry
returns the existing immutable submission receipt even when an authorized owner has
already approved that version; retry must not rewrite or re-open the approved document.
KBU-77 verifies a separate local-edit race: a title edited while the governed save/submit
request is in flight must remain visible and unsaved rather than being overwritten by
the older acknowledged response. This matches ordinary editor save revision fencing. Official Tesbo execution remains
distinct from the Playwright CI result.

### 3.5 Mutation permission matrix

All governed mutation paths use the shared `assertAgentMayTouchGoverned` owner (and its folder-subtree counterpart)
and the existing KB role rules. The agent restriction is re-checked against the **locked** document inside the write
transaction, so a document that becomes governed while a token operation waits is refused before any write, folder
change or version snapshot. Folder delete/restore/move are refused for a token when the subtree contains a governed
document, because the cascade would archive, unarchive or relocate it.

| Operation | Human session | API/MCP token | Notes |
| --- | --- | --- | --- |
| create governed | any project member (as before) | refused | token cannot originate governed types or `governedMetadata` |
| update / submit | creator, owner or manager; submit only from `draft` | refused | exact-revision CAS; submit snapshots body + metadata |
| duplicate | any project member with project access | refused for a governed source | copies the locked source's type/metadata; new row is a draft |
| move | creator, owner or manager | refused | locked type re-check; trigger re-drafts when folder changes |
| restore-version | creator, owner or manager | refused | locked type re-check; restores body + decision-snapshot metadata |
| archive (delete) | creator, owner or manager | refused | soft delete only; no approval change while archived |
| unarchive | owner or manager | refused | locked type re-check; original provenance preserved |
| approve / reject | owner or manager, human session | refused (`HUMAN_REVIEW_REQUIRED`) | exact submitted version; manager aliases normalized |

**Unresolved permission policy (owner evidence):** the matrix deliberately keeps governed authoring available to
any project member, matching the existing KB create rule, while approval remains owner/manager. A project may want
authoring restricted to owners/managers or to a named document role; that is a product decision because it changes
who can originate a manual/policy draft. Archive is also currently refused to agent tokens even though it changes
no content; the alternative is to allow archive/unarchive for tokens while keeping content/metadata/status writes
closed. Both alternatives are tracked, not implemented.

---

## 4. Decision semantics

1. An authorised owner/manager chooses **the exact submitted version**; the decision is `approved` or `rejected`.
2. Approval writes one approved snapshot with `authority: "governed_document_review"`, `sourceVersionId`, and the
   exact metadata/digest; it sets `status='approved'` and `reviewed_version_id`.
3. Rejection writes one rejected snapshot with the source version and reason; it sets `status='rejected'` and also
   sets `reviewed_version_id` to that rejected decision snapshot. `reviewed_version_id` names the exact decision
   snapshot, not an approval flag; `status` and the snapshot kind carry approved vs rejected. A rejection therefore
   never creates an approved binding by itself.
4. A later edit clears the exact binding through the existing review-invalidation rules; a stale approval is refused.
5. A QA reader can read/author where the existing KB mutation rule allows but cannot approve/reject.
6. Agent-authored content remains a draft/submission until this human decision; no agent token can approve.
7. The UI's current decision comes from the document's `reviewed_version_id` + `status`, joined to that exact
   snapshot. History can retain an older approval after an edit, but it is not reported as current. Supersession
   uses the latest decision snapshot and the submitted snapshot's bound content, so a later rejection supersedes an
   approval and an edited undecided submission is not offered for a decision.

---

## 5. Exposure and confidentiality

`knowledgeDocumentAiContextSql` currently admits every non-`ai_memory` document. The first slice must add:

```sql
AND document_type NOT IN ('user_manual','policy')
```

to the non-memory branch, and skip `enqueueEmbedding` for the new types. New and duplicated governed rows are
created with `embedding_status='unsupported'`, and both the boot-time `resumeInterruptedEmbeddings` sweep and
`RagEmbeddingProcessor` also exclude by document type. The type filter is the durable guard: a future migration
that resets terminal statuses (V85 did this for a dimension change) or a job queued before the item became governed
still cannot put its text on the embedding wire. This is a deliberate containment boundary, not a final exposure
policy. An approved document does not become Zyra-visible merely because it is approved.

---

## 6. UI reuse

- KB document templates/labels gain Manual and Policy.
- The document page gains a governance metadata form and a submit-for-review action using the existing exact-revision
  submission.
- The review card loads the exact submitted version through the existing version endpoint, renders it with the shared
  `VersionContent`, shows typed metadata and the existing `ChangeHistoryList`/diff, and offers approve/reject to an
  owner/manager only.
- Readback shows current status, reviewed version, exact metadata, authority/effectivity and immutable history.

---

## 7. Verification

- DB/API: metadata validation (valid, missing, unknown key, invalid enum/impossible date/inverted effectivity/
  misplaced refs), duplicate metadata preservation and embedding hold, legacy `{}` compatibility, digest change on
  metadata edit, submitted snapshot metadata, owner approve, QA refusal, stale approval, lost-response replay,
  later rejection superseding an earlier approval, AI-context exclusion for draft and approved governed documents,
  owner/manager API approval, QA engineers, guests and unauthenticated users refused; project boundary 404; machine API token
  `HUMAN_REVIEW_REQUIRED`, refusal of agent-token governed creation/update, a policy with enforcement references
  through submit/approve, replay, and refusal of a governed→general type change.
- UI: author a manual/policy with metadata, submit, owner reviews the exact version and its metadata and approves;
  QA is refused while the owner still has the actions (not after a decision hides them); an edit clears the
  reported decision even though history keeps the snapshot; a later rejection supersedes the approval on reload;
  exact-version history/readback. The Zyra context picker filters governed documents before a selection can copy
  their body into task context; the API/RAG gates remain the authoritative exclusion.
- Native Tesbo: REQ-WPB-01 task `d5b7ab51-1c6b-460b-971f-280d1f567edb` staged; execution UNRUN until human apply.

---

## 8. Follow-ups and owner decisions

1. **Effective manual/policy Skills.** The first slice does not stage or pin effective manual/policy Skills. Work
   Package B requires them for agent-authored candidates. Do not treat this slice as full WP-B closure.
2. **Exposure policy.** When may an approved manual/policy enter Zyra context? Which audience/confidentiality/
   distribution/effectivity combinations are eligible? The first slice is intentionally dark.
3. **Rejection binding (decided for this slice).** A rejected decision records a rejected snapshot and sets both
   `status='rejected'` and `reviewed_version_id` to that rejected decision snapshot. `reviewed_version_id` identifies
   the exact decision snapshot, while `status` and snapshot kind distinguish approved from rejected; no approved
   binding is created. Revisit only if a consumer needs to interpret `reviewed_version_id` as approval-only.
4. **Distribution semantics.** The first slice uses `internal | external | withheld` as a scope. If distribution is a
   channel list or per-recipient entitlement, that is a wider model requiring a separate decision.
5. **Policy enforcement references.** The first slice stores references only; it does not execute or enforce them.
6. **Audience-specific views.** Internal/external views and section-level review are not part of this first slice.
7. **Changing a decision on the same exact version.** The API currently allows a later opposite decision on the same
   submitted version (matching digest), recording a second snapshot and flipping `status`; the UI hides the actions
   once a version is decided. Treating a decision as final or as a deliberate "change of mind" is a governance
   decision. Until it is made, do not rely on API finality; the snapshot history preserves both decisions.
8. **`reviewBinding` read model.** `reviewBinding='exact_snapshot'` currently means "an exact decision snapshot is
   bound", including a rejection. Consumers that require approval semantics must also check `status`; the governed
   panel does. Splitting approval/rejection into separate read fields is a follow-up once a consumer needs it.
9. **Newer submission supersedes an older one (implemented).** The governed reviewer refuses a version when a newer
   `submitted` snapshot exists (`GOVERNED_VERSION_SUPERSEDED`), matching the Skill reviewer. A lost-response replay
   of the already-recorded decision still returns its receipt first.
10. **One-time `editRevision` change on deploy.** Adding `governed_metadata` changes the legacy `editRevision` hash
    once for every row. A client holding a pre-deploy revision sees a `DOCUMENT_REVISION_CONFLICT` and must reload.
    No persisted state depends on the old value; excluding the column from the hash would let concurrent metadata
    edits bypass the CAS, so the one-time invalidation is deliberate.
11. **Sweep exclusion test depth.** The processor exclusion is behavioural; the boot sweep is asserted by its SQL
    predicate because the query is global across projects and a DB fixture would contend with unrelated pending rows.
    The terminal `embedding_status='unsupported'` state is asserted through the real DB.
12. **Autosave restore metadata.** Decision snapshots carry the exact governance metadata; autosave snapshots do not.
    Restoring an autosave therefore keeps the current metadata and the trigger re-drafts the document. Restore of a
    decision snapshot restores its metadata with the body.
13. **Agent write boundary for governed documents.** API-token principals are refused when they create a
    `user_manual`/`policy`, supply `governedMetadata`, update/submit a governed document, duplicate one, move it,
    restore one of its versions, archive it or unarchive it. The REST controller and MCP handlers pass the token
    principal; the service enforces it across those paths, re-checking the locked document type for operations that
    wait on a row lock. Folder delete/restore/move are refused for a token when their subtree contains a governed
    document, since the cascade would archive, unarchive or relocate it. Agents may still read/list governed
    documents and their metadata, and none of them can set `status` or approve. This is a containment rule for the
    first slice, not a complete MCP schema; a future governed-authoring contract would need an explicit human-review
    design.
14. **Submit binds the current editor state (implemented).** Save metadata, Submit and decisions run through the
    document write queue. Submit cancels a pending debounce and writes the current title/body + metadata in one
    operation, then submits that returned revision. A failed save or stale revision leaves the draft in the editor,
    surfaces the API error and does not submit; retries reuse the pending submission key until it succeeds.
15. **Zyra context picker (filtered).** The task composer no longer offers `user_manual`/`policy` documents,
    because selecting one copies its full text into the task context sent to the model. The backend snapshot and
    AI-context gates remain authoritative; a future exposure policy may reintroduce an explicitly labelled option.
16. **Submitted-vs-current diff.** Governed snapshots intentionally carry no changed summary/fields, so the history
    list does not render a text diff for them. The panel shows the complete exact snapshot and its metadata; a
    computed diff against the current working copy is a follow-up, not a current capability.

### 8.1 Owner decision brief — decision reversal on the same exact version

**Question:** may an owner or manager reverse an already-recorded approval/rejection on the same submitted version?

**Current evidence:** `reviewGovernedKnowledgeDocument` only replays when `reviewed_version_id` points at a decision
snapshot with the same kind and `sourceVersionId`. A later opposite call with the same matching digest creates a
second decision snapshot, flips `status` and rewrites `reviewed_version_id`; the UI hides actions once decided.

**Options and consequences:**

- **Final decision (block opposite calls):** simplest auditor story and matches the current UI; an accidental or
  mistaken approval needs a new submission/revision, which is a heavier but more defensible correction path.
- **Explicit reversal (allow, require a reason, label it as a reversal):** matches the API's current capability and
  supports genuine changes of mind without editing content; requires a new receipt/UI affordance and consumers must
  read the latest decision snapshot rather than assume one decision per version.
- **Recommended pending decision:** keep the API's recorded reversals during the pilot but do not present them as a
  supported workflow; add an explicit reversal endpoint/UI and reason before relying on it. No silent change.

### 8.2 Owner decision brief — future AI-context exposure

**Question:** which approved manuals/policies, if any, may enter Zyra context or RAG?

**Current evidence:** every governed row is created `embedding_status='unsupported'`; the boot sweep and embedding
processor exclude `user_manual`/`policy`; `knowledgeDocumentAiContextSql` excludes them from both the non-memory and
the approved-memory branches; the task-composer picker filters them. No governed content is *automatically* admitted to
Zyra context/RAG. A read-scope MCP token can still explicitly fetch a governed document through
`get_knowledge_document`; closing that explicit-read path is part of the exposure decision, not a claim of this slice.

**Options and consequences:**

- **Remain dark (current):** strongest confidentiality posture; owners must read manuals/policies in the KB and
  cannot use them as Zyra context, including for policy-aware generation.
- **Explicit selection only (recommended first exposure):** allow an owner to mark one exact approved revision as
  context-eligible per project, with audience/distribution/confidentiality checks and a visible receipt; requires a
  new eligibility field/decision and retrieval/audit tests.
- **Automatic by metadata:** derive eligibility from confidentiality/distribution/effectivity; risks silently
  admitting content when metadata is wrong or a policy becomes effective, and needs a durable enforcement model.

Do not change the exposure gate or embedding hold until the owner chooses an option and the corresponding retrieval,
audit and UI contract is reviewed. GitHub CI is not evidence that native publication/execution occurred.

---

## 9. Agent-authored manual/policy proposals (next workflow)

The existing proposal task owner (`ai_generation_requests`) now carries one inert managed-document candidate under
provider `external_document_proposal`. The candidate is not a knowledge document and does not alter the target.

- **Payload.** `opType='managed_document_revision'`, `operation='create'|'update'`, `documentType`, optional
  `documentId`/`targetEditRevision`, create-only `folderId`, a `document` with `title`, `governedMetadata` and the
  proposed `contentJson`/`contentHtml`/`contentText` representations, and a producer `reason`. On update an
  omitted representation means "preserve the current one"; it is not stored or applied as null.
- **Exact base.** An update stages only after comparing the caller's `expectedRevision` with the target's locked
  `editRevision`; the task stores a base snapshot (title/content/metadata/type/status/revision/content digest).
  A target edit, type change, provider-owned row or deletion after staging refuses apply with
  `PROPOSAL_TARGET_CONFLICT` and writes nothing.
- **Pinned Skills.** Targets are `user_manuals` or `policies`, subtype `internal`/`external` from the metadata
  audience, operation `manual_revision`/`policy_revision`. Staging pins the resolved assignment IDs, exact Skill
  document/version IDs and content digests. Reading classifies the live basis as `current`, `stale`, `conflict` or
  `unavailable`. Apply proceeds only when the pinned and current basis are exactly equal; otherwise
  `DOCUMENT_PROPOSAL_SKILL_STALE` is returned with the current resolution.
- **Review.** The task view exposes the exact target/base, full proposed content and metadata, a
  `summarizeDocumentChange` diff, reason, producer provenance, pinned Skill context/assignments and current
  applicability. It never offers direct editing of the governed document.
- **Apply.** Human session only; owner/manager checked after the task row wait. The task row, project Skill
  assignments and target row are locked in one transaction. Create publishes a native `draft` governed document with
  `embedding_status='unsupported'`; update uses the existing KB writer, preserving the prior body as a version and
  letting the invalidation trigger clear any review. The receipt is stored in `save_events` and the task becomes
  `done`. The same decision key returns the receipt; a changed proposal revision is refused.
- **State distinctions.** Candidate staged (`in_review`, no document write) → applied native Draft (document/version
  exists, not submitted) → submitted exact version (existing submission) → human approved/rejected (existing review).
  Apply does not submit or approve; submission does not approve.
- **REST/MCP.** `POST/GET /knowledge-base/document-proposals`, `GET /:taskId`, `POST /:taskId/apply|reject`;
  MCP `propose_manual_revision`, `propose_policy_revision`, `get_document_proposal`, `list_document_proposals`.
  API-token producers need a write scope and current MCP consent; they cannot apply, reject or approve.
- **Known limits / decisions.** Candidate revision is a new `requestKey` (an exact key replay resolves to the original
  task). Archive/delete proposals, direct governed authoring, auto-submit and automatic approval are out of scope.
  Whether a future Skill rename should preserve pinned applicability, and whether candidate revision should replace
  an earlier task, remain owner decisions. The task record cannot be updated through the available native tools;
  REQ-WPB-03 `4c6d84b3-64e9-4508-a4fd-d6001fbb4c75` remains staged/`in_review`, execution **UNRUN**.

### 9.1 Review-surface hardening after review

- An update may omit all three of `contentText`/`contentHtml`/`contentJson` to keep the current
  body, and an explicit `null` clears one representation; an omitted representation is never
  coerced to JSON null. A body-changing proposal (create or update) must supply all three
  together, so the published Draft cannot show revised text/HTML over stale editor JSON (which the
  next editor save would revert). The panel distinguishes "preserved" from "cleared" and shows the
  base title/status/revision, the changed representations and the producer provenance.
- A text-only diff no longer has to stand in for HTML/JSON or metadata-only changes: the read
  model lists `Title`, `Plain text`, `HTML`, `Editor JSON` and `Governance metadata` changes, and
  compares the effective value of an omitted representation (the current one), not `""`.
- Managed candidates are immutable through the generic Zyra close/feedback/edit/delete draft
  paths, and are excluded from `list_testcase_proposals`; only the dedicated owner/manager
  Apply/Reject actions decide them.
- Reject requires the exact `expectedProposalRevision`, stores a decision receipt and refuses a
  candidate already applied/decided or changed since review. Its decision key is independent of
  the optional reason text, so a retry after a lost response replays the stored receipt. All
  managed REST reads/apply/reject share the same preview gate as staging.
- Apply asserts the row's `external_document_proposal` provider and revalidates governed type,
  provider ownership/read-only state, the exact target revision and the reserved Zyra-memory title.
  A no-op update records `no_change` and the actual status instead of claiming a new Draft.
- With the preview capability off, AI history excludes managed candidates. The generic agent-task
  read redacts the staged payload, receipts, pinned Skill context, both revision aliases, request
  identity/digest, provenance and raw or rendered activity/source entries (which can themselves
  contain Skill pins). The dedicated endpoints refuse with `not_implemented`. Basic task metadata
  remains visible; this is a capability gate, not a replacement for project access control.
- Apply gives the published document its own `created`/`updated` project activity entry in the
  same transaction (the task receipt remains the authoritative applied-proposal record), so a
  replay cannot append a second history row for one publication.
- The managed review revision is a digest of the exact operation + pinned Skill context, not the
  unrelated testcase proposal dependency snapshot.
- e2e now covers: non-owner apply refusal, generic draft tamper refusal, target moved after
  staging (`PROPOSAL_TARGET_CONFLICT`), Skill deactivated after staging
  (`DOCUMENT_PROPOSAL_SKILL_STALE`), token apply refusal, revision-bound reject/replay and the
  no-change receipt.

### 9.2 Merge and deployment record (2026-11-24)

- PR #251 merged into `development` as `0bde8123726f0ad4c3b4e22d5fba4031a336e156`. The last
  exact-head CI run at `9b1a61d6` passed all 32 required checks (1 expected skip), and fresh
  Independent and White reviews at that head reported no BLOCKER or HIGH findings.
- The Railway deployment for `0bde8123` reported success, and production `GET /api/health`
  returned `{"status":"ok","gitSha":"0bde8123726f0ad4c3b4e22d5fba4031a336e156"}`.
- Native Tesbo evidence writing remains unavailable in this session: the read-only MCP probe
  requires a separately operator-approved origin file beside the project token, and no Tesbo MCP
  tools are exposed to the agent. REQ-WPB-02 and REQ-WPB-03 stay `in_review`/unassigned with
  execution **UNRUN**; the PR, CI and deployment evidence above is the authoritative record until
  the native task can be updated.

---

## 10. PR #250 carried findings — disposition

| Finding | Disposition |
| --- | --- |
| Title edited during governed Save/Submit could be overwritten | Fixed in #250 (in-flight local revision fence + refresh guard); KBU-77 covers save/submit. |
| Decision path could overwrite a title/body edited during the in-flight decision | Fixed here: the decision captures the local revision and preserves the visible draft as unsaved; KBU-78 covers the browser path. |
| `writer.needsReadback` blocked a decision retry after a failed decision | Fixed in #250: removed from the pre-decision guard; draft state still blocks a genuinely unsaved body. |
| Ambiguous governed UPDATE acknowledgement | Confirmed follow-up: POST ambiguity is covered (KBU-73), but a PATCH that commits with a lost response still requires reload/readback. Not an authority or draft-loss defect. |
| Reload-persistent submission key | Confirmed follow-up/product decision: a lost POST plus reload can create a second identical submitted snapshot; server-side identical resubmission is intentional. |
| Create-vs-folder-delete race | Fixed in #257 (`ca18d6c8`): document create rechecks the folder under `FOR SHARE` in the insert + audit transaction and revalidates authority after the wait; a delete either cascades the new document or makes the create 404. Regression race + audit-rollback tests run in `behavioral-quality`; deployment health returned the merge SHA. Move/duplicate destination integrity was re-investigated in #263 — see §10.1. |
| Native record cannot be updated by the available native tools | Recorded; evidence is retained in the PR/CI, and native execution remains UNRUN. |

### 10.1 Move/duplicate destination integrity (PR #263)

**Lock map.** `moveKnowledgeDocument` and `moveKnowledgeFolder` take
`pg_advisory_xact_lock('skill-assignments:<project>')` before any domain row lock. `duplicateKnowledgeDocument`
did not; it now takes the same lock as its first transaction statement, before the source `FOR SHARE` (taking
it after would invert the order against `deleteKnowledgeFolder` and can deadlock). `deleteKnowledgeFolder`
takes the project lock before its `FOR UPDATE` and recursive cascade. Therefore ordinary deletion, subtree
deletion, moves and duplicates in the same project are serialised:

- Delete acquires first → the move/duplicate waits on the advisory lock, then reads the destination/source
  after the delete committed and refuses with 404; no row is written.
- Move/duplicate acquires first → the delete waits, then its cascade statement sees the newly moved/copied
  row and soft-deletes it. No live row can point at a deleted folder.

The move regressions observe that advisory wait in `pg_stat_activity`; the duplicate orphan regression was
red before the advisory-first fix and green after it. No extra destination row lock was added: the project
lock is the ordering boundary, and adding a folder lock after the source-document wait would reintroduce the
deadlock it prevents.

**Confirmed gaps fixed.** `duplicateKnowledgeDocument` did not revalidate membership/archive after its
source-document wait; it now calls `requireCurrentProjectAuthority` under the transaction and inserts from the
current authority row. Document/folder move and duplicate wrote their audit entry after commit (best-effort),
so an audit failure left an unaudited mutation; all three now write it on the mutation transaction's client.
External effects (duplicate embedding enqueue) remain after commit.

**Sibling disposition (not changed).** These are the same unlocked-destination shape but belong to different
owners; they are recorded, not widened into this KB move/duplicate repair:
- `integration-sync.processor.ts` upserts provider mirrors with a `folder_id` resolved earlier, without the
  project mutation advisory lock or a locked recheck. Owner: integration-sync.
- `createKnowledgeFolder` (`legacy.service.ts`) checks the parent in a preflight and inserts without the
  advisory lock or a locked parent recheck. Owner: KB folder writes; follow-up.
- `rememberZyraMemory` (`legacy.service.ts`) resolves the AI Memory folder unlocked, then inserts the memory
  document; an ancestor delete in that window can strand it. Owner: Zyra memory; follow-up.
- `setup.service.ts` seeds a document during project bootstrap inside the project-creation transaction,
  before the project is reachable, so no concurrent deletable destination exists.
There is no hard-delete path for `knowledge_folders` in product code.

**Evidence.** Two failing-first runs against tests-only heads:
- `6a415207` (`actions/runs/45513840933/job/138868072480`): 4 new regressions failed (duplicate resolved with
  `null`; the three audit cases resolved instead of rejecting); 721 existing tests passed.
- `5214acf9` (`actions/runs/45522403393`): the new duplicate/ancestor-delete regression failed with `Expected:
  0, Received: 1` live copies under the deleted folder; 725 existing tests passed.

The advisory-first fix is verified green at `2060ae82`
(`actions/runs/45524121118`, 726 database tests). PR #263 merged into `development` as
`551e7eab4906f11a67c4046c2a02ca2be80dc8ce`; the Railway deployment succeeded and production `/api/health`
returns that exact SHA. Native execution remains UNRUN; native record update is blocked as in §9.2.

### 10.2 Sibling destination writers (PR #268)

Lifecycle and competing deletion paths:
- `createKnowledgeFolder`: preflight parent read, plain INSERT. A folder delete/cascade could commit
  after the preflight but before the insert, leaving a live child under a soft-deleted parent.
- `rememberZyraMemory` insert branch: resolves the "AI Memory" folder (or root fallback), then inserts
  the memory document. A concurrent delete of that folder/ancestor could strand a live memory document.
- `integration-sync.processor` mirror upsert: the coordinator resolves the provider folder once and
  passes its id to per-ticket jobs; a later job could write into a folder deleted after fan-out.

All are now transaction-scoped:
- `createKnowledgeFolder` takes the project mutation advisory lock first, rechecks the parent
  `FOR SHARE` inside the transaction, revalidates membership/archive, and writes the audit row on the
  same client. A delete wins → 404 with no child; create wins → the later cascade sees the child.
- `rememberZyraMemory` takes the same advisory lock, resolves/locks the AI Memory folder
  (`FOR SHARE`) inside the transaction with the root fallback, and keeps the per-document advisory for
  appends. A deleted AI Memory folder falls back to the undeletable root; embedding enqueue stays
  after commit.
- The sync worker takes the advisory lock, re-resolves the existing provider folder under it
  (source_provider-tagged, or the untagged default-named folder the coordinator adopts), and writes
  the mirror in the same transaction; the stale coordinator `folderId` is no longer carried in the job
  payload. It never recreates a deleted folder: that ticket fails and the next sync's coordinator
  recreates it, so a user deletion or disconnect is not resurrected by a late job.
  Post-commit sync-event/notification/embedding effects are unchanged.

Evidence:
- Failing-first tests-only head `1100ea3d` (`actions/runs/45539631646`): the Zyra-memory race failed
  with `Expected: 0, Received: 1` live memory document under the deleted folder; 726 tests passed.
- The final folder-create regression was run tests-only at `827a20af`
  (`actions/runs/45554682776`): the pre-fix create resolved (`Received has value: null`), i.e. a live
  child was inserted under the folder the paused delete had already soft-deleted. The same test is
  green with the fix (`e684b92f`, `actions/runs/45551136629`, 728 database tests).
- The integration-worker defect was established from the coordinator→job folder-id lifecycle and is
  pinned by a processor contract test that fails if the transaction, exact shared advisory key or
  in-transaction `findProviderFolderForWrite` call is removed; a deterministic queue/DB interleaving
  was not reproducible in the DB suite.
- Protected paths already covered by #263: move document/folder, duplicate, ordinary and ancestor
  deletion, with observed advisory waits.
- `setup.service.ts` seeds inside project creation before exposure; there is no product hard-delete of
  folders.
- Remaining same-class follow-up: `uploadKnowledgeFiles` and `moveKnowledgeFile` still insert/update
  `knowledge_files.folder_id` without the project mutation lock or a locked destination recheck, so a
  file upload/move can still be stranded under a deleted folder. The storage write precedes the row
  write, so its repair needs a compensating delete and belongs to the files owner.
- `restoreKnowledgeFolder` does not reject restoring a child under a still-deleted parent; the Trash
  API marks it non-restorable, but the service can be called directly. Recorded, not a lock race.
- Integration-sync recreation of a provider folder mid-run was deliberately removed; `folderId` is no
  longer carried in per-ticket jobs.
- Coverage note: this PR's deterministic proof is the observed-wait DB suite plus the processor
  transaction contract; the existing `api/knowledge-base`/`api/integrations` Playwright specs were not
  re-run in this PR, and no new e2e route/response changed.

Native coverage was staged through the approved project-scoped MCP connection (origin
`https://tesbooboo-production.up.railway.app`, verified project `df072dfe-e4d0-406a-9350-e0d022c6323f`):
review task `1d615021-4c92-46df-bcef-2d9745ca557b`, proposal revision
`24f89e425bca573b52a41e1aa3281a7dae818ccb49fd7af463cf96c9e47644cc`, containing one requirement
revision, one Draft case and one explicit case link. Because the final sync policy re-resolves but does
not recreate a deleted provider folder, a corrected proposal was staged as task
`d2cae745-c550-4a58-b85e-6d000f28b472` (revision
`3aff650be7f35792f0d49f06967ead360761688c1b110e9b06e52f635fa3842e`); the earlier task is left as
history rather than deleted. Both remain `in_review`, **unassigned**, with no approved Skill
assignment, so apply stays a human action; manual execution **UNRUN**.

PR #268 merged into `development` as `313dd1e649bd21ae05356d0e82dea4f5db7f7e1a`; the Railway
deployment succeeded and production `/api/health` returned that exact SHA. The approved-origin
binding was created beside the existing project token as `tesbo-approved-origin` (exact origin,
regular file, ACL restricted to the owning Windows principal), and the connection was verified as
project `df072dfe-e4d0-406a-9350-e0d022c6323f` before staging.

### 10.3 Native readback for the duplicate/delete pilot, 25 November 2026

A signed-in read of TESBOPROJECT located the existing [REQ-WPB-04 correction](https://tesbooboo-production.up.railway.app/projects/df072dfe-e4d0-406a-9350-e0d022c6323f/agents/tasks/d2cae745-c550-4a58-b85e-6d000f28b472). AC-2 and step 3 of its staged case cover both orders of document duplication and ancestor deletion from #263. AC-5 covers rollback and renewed authority checks. The proposal incorporates #268's other writers. Keep revision `3aff650be7f35792f0d49f06967ead360761688c1b110e9b06e52f635fa3842e` as the reviewed reference. A second proposal for the same expectation would duplicate it.

| Evidence checked | Observation |
| --- | --- |
| [Native repository](https://tesbooboo-production.up.railway.app/projects/df072dfe-e4d0-406a-9350-e0d022c6323f/testcases) | 35 cases across seven suites. All 35 were Draft. The four Knowledge Base cases covered editing, lost acknowledgements or AI-memory review. The project dashboard showed no test runs. The source tag `TES-TC-352` on `KB-A-20` could not be matched to an approved case in this project. |
| [Skills & Governance](https://tesbooboo-production.up.railway.app/projects/df072dfe-e4d0-406a-9350-e0d022c6323f/settings/skills) | Requirements authoring v2 was approved with zero active bindings. Test-case authoring v1 was awaiting review. The three required contexts, requirement revision, requirement–case link and manual case creation, each showed Unassigned. The immutable task displayed its publication block. |
| [Fresh disposable PostgreSQL run on the pre-fix revision](https://github.com/1alextest/Tesbooboo/actions/runs/45522403393/job/139250229892) | On `5214acf9`, the race left one live document under the deleted ancestor. The test expected zero. This was the only failure among 726 tests. |
| [Fresh disposable PostgreSQL run on the #263 merge commit](https://github.com/1alextest/Tesbooboo/actions/runs/45528077400/job/139248435195) | 726/726 passed on `551e7eab4906f11a67c4046c2a02ca2be80dc8ce`. The original race check observed zero live documents in the deleted destination. That count alone cannot distinguish a correctly cascaded copy from a copy that was never persisted. |
| [Targeted automation in #274](https://github.com/1alextest/Tesbooboo/pull/274) | The stronger database check tracks the returned copy and an unaffected sibling. The selected Playwright API case exercises ordinary duplication and independent editing. Both use disposable data. |

**Native execution remains UNRUN.** The project owner can inspect the two Skill versions, review the proposed test-case Skill, and choose the appropriate approved version for each context. An authorized agent can then stage a refreshed proposal against those assignments. Human review and publication of the selected requirement, case and link precede approval of the exact case revision and creation of a native Run. Record the build, attempt, actual observations and evidence there. Verify the exact copy and unaffected sibling before crediting the race scenario. The six-step staged case also covers other writers, which need their own execution evidence.

**What the reviewer needed to see.** One separate QA agent inspected selected excerpts from the pre-#268 revision `551e7eab` before seeing the coding agent’s explanation, the later sync policy, or the expected findings. It identified the child-folder creation race and distinguished initial project seeding, which occurs inside one transaction. Its first pass raised a later reimport question and missed deletion during the original sync. Providing the lines that [put the folder ID into the queued ticket](https://github.com/1alextest/Tesbooboo/blob/551e7eab/Tesbo-Backend-Nest/src/integration-sync/integration-sync.processor.ts#L216) and [consume that payload](https://github.com/1alextest/Tesbooboo/blob/551e7eab/Tesbo-Backend-Nest/src/integration-sync/integration-sync.processor.ts#L451) exposed the stale-destination risk. The reviewer then distinguished the integrity requirement from the policy choice that #268 later settled. This single, selected source-review exercise supports including producer/consumer code in a PR assessment. Deployed Zyra and human reviewer performance remain unevaluated.

**26 November 2026 — production reviewer readback.** The signed-in Task window, Kanban card, quick view and full task for the [existing corrected proposal](https://tesbooboo-production.up.railway.app/projects/df072dfe-e4d0-406a-9350-e0d022c6323f/agents/tasks/d2cae745-c550-4a58-b85e-6d000f28b472) each showed three proposal operations, one case candidate and zero Draft cases created. Quick view listed the requirement revision, case candidate and requirement-to-case link under “Proposed changes (3)”. Requirements authoring v2 still had approval, case-authoring v1 remained submitted, and all three required assignments showed Unassigned. The project Runs screen showed “No test runs yet”. The WPB-04 candidate remains unpublished and its official execution is UNRUN. [Merged reviewer fix](https://github.com/1alextest/Tesbooboo/pull/283)

**Input for the refreshed WPB-04 case.** The submitted case-authoring Skill v1 asks the author to specify actors, data and preconditions. Prepare two authorized editors in a disposable project, a source document under a child folder, and a known live document outside the subtree. For each ordering, start with fresh records and record their IDs. When duplication wins, capture the returned copy ID and confirm its destination. After the other editor deletes the ancestor, verify that both the original and that exact copy are soft-deleted and the outside document stays live. When ancestor deletion wins, verify that the subsequent duplication returns an explicit refusal, creates no copy and adds no successful duplication audit entry. The outside document must retain its identity, parent, content and live state. Record each observed outcome and its evidence against the approved case revision when a native Run exists. [Database and HTTP regression coverage](https://github.com/1alextest/Tesbooboo/pull/282)

**Review of the full staged content.** The live WPB-04 bundle marked AC-6 as normative and linked the case to it, although AC-6 lists historical CI runs. The prepared revision keeps those references as informational context and links the case to AC-1 through AC-5. Step 4 now requires one identifiable live memory containing the submitted marker in the surviving root folder. A missing write fails. The case records the constituent automation separately from its six-step native procedure. The prepared staging arguments passed 11 offline checks, including the native schema and normalizer. Publication and native execution still require their own records.

For this review, the assignments captured when the bundle was staged and the project's current assignments answer different questions. Reviewers need the affected operations, a route to the current assignments, and the instruction to stage a refreshed proposal after resolving them. A missing historical assignment record cannot establish which Skill is assigned today.

---

## 11. Human discovery of pending governable candidates

The owner journey reuses the existing Zyra Tasks navigation: a fourth tab, **Document proposals**,
lists pending `external_document_proposal` tasks from
`GET /knowledge-base/document-proposals`. The existing duplicate-test-case Review Board stays a
separate tab with its own contract and pricing behaviour; this list does not import or alter it.

**API.** The dedicated list now returns `{ list, total, limit, offset, hasMore }` and accepts
`limit`, `offset`, `q` (proposal title), `documentType`, `operation` and `status`
(`pending`/`in_review`/`failed`). The count uses the same filtered predicate as the page, so a
limited page is never presented as the whole set; invalid filters are 400 and another project is 404.
Each item is the existing managed-proposal view, so content, metadata, diff, provenance, pinned Skill
identity/digest, apply receipt and exact target/base revision stay available for review. The view
adds `target.applicability` (`current`/`changed`/`missing`) so a candidate whose target moved after
staging shows that blocker before apply.

**UI.** Cards show title, manual/policy type, create/update intent, target/base identity, proposer
(human or token), updated date, changes and diff summary. Blockers list missing/conflicting/stale
Skill assignment, target drift, failed staging, missing review revision and the owner/manager role
requirement. Opening a card goes to the existing exact task review surface; the list itself has no
apply/reject controls, so submission and approval keep their separate controls. After returning, a
refresh re-reads the filtered set and total.

**States and safety.** Loading, successful-empty, preview-unavailable (501), denied (403/404) and
generic retry are distinct. A request sequence number fences late responses after a project switch or
filter change. The tab can be opened by any project member; the API still enforces project access and
the preview gate, and a disabled preview keeps the existing redaction/confidentiality behaviour.

**Coverage.** UI journey `e2e/ui/skills.spec.ts` stages eleven candidates, checks pagination ranges,
filters, target drift after apply, stale Skill and the QA role blocker. API assertions in
`e2e/api/requirements.spec.ts` pin the filtered total/limit/offset/hasMore, document-type filter,
invalid filter 400 and cross-project 404. Native requirement/case staging: task
`d15e29fc-b5c4-44e2-9d2c-fbf481c2084f`, revision
`a290d99fd0a86f56683940a5322d913a0f2d9759afb869d03e70299c0cfe92ae`, `in_review`, unassigned.
Manual execution remains **UNRUN**; native task-evidence writing is unavailable through the exposed
tools.

Review hardening: the list re-reads `target.applicability` in the reused detail panel and disables Apply for
`changed`/`missing`; an out-of-range offset after a concurrent apply clamps to the last real page and reloads;
`q` is escaped for `ILIKE` and NUL bytes; page + count come from one windowed statement when rows exist; the
member list not being loaded yet suppresses (rather than falsely shows) the role blocker; the client keys the
list by project so a previous project's cards cannot paint under a new one.

PR #279 merged into `development` as `e45675c76f079acdba0c6df09a17f20fc93d4be4`; the Railway deployment
succeeded and production `/api/health` returned that exact SHA. The deployed MCP catalog advertises the
preview tool set and `list_document_proposals` returns the new `{list,total,limit,offset,hasMore}` shape
against the verified TESBOPROJECT connection. The automated Playwright API/UI checks were run in GitHub
Actions and passed; **manual execution of the native case remains UNRUN**, and native task-evidence
writing (execution results) is still unavailable through the exposed tools.

---

## 12. Exact comparison journey

**Agent proposals** reuse `ManagedDocumentProposalPanel`. The comparison is between the exact pinned base
(`target.base.editRevision` + `contentDigest`) and the effective proposed document. Omitted
`contentText`/`contentHtml`/`contentJson` are labelled **inherited** and carry the pinned value; an explicit
`null`/empty value is a **clear**. Create proposals are labelled **New governed document** with no base.
Title, plain text, stored HTML (inert text), editor JSON and governance metadata are compared independently, with metadata-only and HTML/JSON representation-only badges.

**Governed versions** extend `GovernedDocumentPanel` with two comparisons of the submitted snapshot:
1. an earlier immutable version selected from the exact version list — defaulting to the latest approved
   snapshot earlier than the submission — labelled "historical, not current authority", with the live
   decision binding shown on the current comparison instead; and
2. the current persisted working revision, labelled with its status/edit revision and never described as an
   approval.

Both bases expose exact version ids/numbers, content digests and edit revisions, and "Open exact version"
reuses the existing read-only version detail. First submission (no earlier immutable version) says so;
identical states say so; missing/denied version reads and load failures show an explicit retry. Comparison
fetching is read-only and sequence-fenced across project/document/selection changes; it never resets the
metadata draft or editor state. Governed comparisons also include the digest-bound source/placement fields
(folder, document type, provider/source identity, read-only), so a moved or re-sourced document cannot be
reported as byte-identical to its submission.

Excerpts are bounded (line/character caps), while every field keeps complete old/new values behind an explicit
disclosure. Stored HTML is rendered only as `pre` text; interface labels sit outside content. History decisions
remain distinguishable from the current document binding (`reviewedVersionId`/status).

**Coverage.** `e2e/ui/skills.spec.ts` covers inherited vs cleared vs new-document proposals and a long
document's bounded excerpt with full-value access. `e2e/ui/knowledge-base.spec.ts` KBU-79 covers first
submission, current-identical, HTML/JSON-only, metadata-only, digest-bound folder placement, denied-version
retry and historical-base comparison with exact-version access. PR #286 completed the identical-disclosure
follow-up: the Identical summary stays while every field's full old/new values remain inspectable (failing-first
KBU-79 run 45708009410; merged 33245701). A corrected native requirement proposal is staged as task
`1d6995fb-431a-44be-8908-3a92362065d3`, revision
`3770f45c35b7b6fc192490ee42dfb46fec8ec123bdaff0e66a57c049802d4a7f`, in_review/unassigned. Original
requirement/case: task `1d61b5d5-48cd-4c84-9fe6-8aa8757868cf`, revision
`1c957dfea4cc767b14bfe7c8f49906256e8a1de5d8ba13db31dcd18ba596c037`, `in_review`, unassigned. Manual
execution remains **UNRUN**; native execution-evidence writing remains unavailable.


PR #285 merged into `development` as `6f7799383fc3277f6586df4d94cdcaa3bd7c13d4`; the Railway deployment
succeeded and production `/api/health` returned that exact SHA. The deployed MCP catalog and proposal-preview
tool set were verified at that SHA. Automated UI checks (including KBU-79) ran in GitHub Actions and passed;
manual execution of the native case remains **UNRUN**.

---

## 13. KB file/folder integrity continuation

- `uploadKnowledgeFiles` writes bytes first (the storage API is not transactional), then inserts
  under the project mutation advisory lock with a live folder `FOR SHARE` recheck, current
  membership/archive authority and a transactional audit. If the destination disappeared or authority
  changed, only that upload's newly written object is deleted; pre-existing objects are untouched.
  If the upload wins, a later folder cascade includes the file.
- `moveKnowledgeFile` now locks the file and destination in one transaction, revalidates current
  authority and the file's creator rights, rechecks the destination is live and writes its audit with
  the move. Existing preflight reads remain only as fast failures.
- `restoreKnowledgeFolder` recursively checks the whole ancestor chain under the project lock and
  refuses (400) while any ancestor remains deleted, so restoring a child cannot create a
  live-but-invisible folder under a deleted ancestor; restoring the parent first still restores the
  child subtree and documents. Its restore and audit now share one transaction.
- `restoreKnowledgeFile` applies the same recursive ancestry rule, is idempotent for an already-live
  file, revalidates owner/manager authority under the project lock, and writes its audit transactionally.
- Upload compensation never deletes bytes when the transaction outcome is uncertain after an attempted
  COMMIT. For a failure before COMMIT, reconciliation by the unique storage key must establish that
  the upload row is absent before deleting only the new object. If reconciliation fails or finds a row,
  the object is preserved. This protects referenced bytes; it does not establish complete upload recovery.
- New HTTP contracts run in smoke: KB-A-80 (direct child restore refused, parent restore returns it)
  and KBF-A-80 (upload/move into a deleted folder refused, existing file unchanged).
- Existing integration-disconnect non-restorable refusals, storage-key cleanup on file delete, and the
  document/folder/memory/sync protections are unchanged.

Evidence: failing-first DB run `45731230795` (upload, move and folder-restore regressions all resolved
pre-fix; 3 failed / 728 passed); the later tests-only commit `8f5e0d9d` characterized the lost-COMMIT
compensation defect (database-integrity failed with one test). Green runs: `45732950964`, `45734330589`
(file-restore parent regression added with the fix; its pre-fix failure is deterministic — the old
code returned 200), `45742031601` (735 DB tests incl. uncertain-COMMIT reconciliation) and the final
exact-head `46ec5644`, where database-integrity passed and smoke ran and passed KB-A-80 + KBF-A-80
(46 tests in 3 files, run 45748345549). Remaining LOWs: filename uniqueness outside the lock, per-file
batch atomicity, storage-delete retry, DB-global lock-wait helper, and no one-time repair of rows
stranded by the old code.

**Open lifecycle follow-ups (source inspection, not executed acceptance).** On merged development
`6ea0b839a1037032dcfa8104504776f0e93dfd83`, `uploadKnowledgeFiles` generates a new storage key
per attempt, propagates an uncertain COMMIT error, and dispatches transcription/embedding only after
the transaction returns successfully. A database connectivity error can still instruct the caller to
retry. The completed compensation regression verifies preservation of bytes, not request idempotency
or eventual processing. Distinguish the following unresolved decisions and test obligations:

- **Ambiguous upload retry:** establish the intended client/request identity and reconciliation contract
  before implementing idempotency; the same logical retry must not create another committed file or
  duplicate audit/effect, but a deliberate second upload must remain possible under the chosen policy.
  Fault-inject both a committed-but-unacknowledged operation and a definite rollback, then retry and
  check record IDs, stored objects, audit activity and caller-visible outcome. Do not infer identity
  from filename or content equality alone.
- **Dependent processing recovery:** the existing `RagIngestionService.resumeInterruptedEmbeddings`
  can re-enqueue eligible files at restart, but its file query excludes pending extraction. Audio/video
  transcription currently dispatches after the successful transaction return. Verify recovery of both
  ordinary files and pending audio/video extraction after lost COMMIT acknowledgement and after process
  restart, including current authority, duplicate work/external cost, and terminal unsupported/failed
  outcomes. The restart embedding sweep is partial mitigation, not evidence that transcription resumes.

These are source-level risks; runtime reproduction and severity/ownership disposition remain open.
Do not describe them as resolved by #288, or claim native execution before the tests actually run.

### 13.1 Upload request identity and restart-safe processing (implementation)

`V166_knowledge_file_upload_recovery.sql` adds optional request identity and a transcription lease to
`knowledge_files`. The contract is deliberately caller-driven because the service cannot infer intent:
a retry of one logical upload and a deliberate second upload of identical bytes are indistinguishable
from filenames or content alone.

- The upload route accepts an optional multipart `requestKey` (trimmed, 1–160 characters when present).
  It is scoped to `(project_id, uploaded_by)`; a key from another project or another uploader is a
  different request. Omitting it preserves the previous non-idempotent behaviour, so existing clients
  remain compatible.
- Request identity is the key plus the zero-based batch position, protected by
  `UNIQUE(project_id, uploaded_by, upload_request_key, upload_request_file_index)`. The stored digest
  covers the destination folder and the ordered manifest (name, declared size, MIME type and SHA-256 of
  each buffer). Reusing a key for different bytes, a different folder or a different order is a
  `409 UPLOAD_REQUEST_CONFLICT`; it never overwrites or adopts the earlier row.
- A fully committed request returns the original rows with `replayed: true` and performs no storage
  write, insert or audit; the original folder need not still exist for that answer. A partially
  committed batch returns `replayed: false`, rechecks the destination, and writes only the missing
  positions. A committed row whose file was later deleted refuses replay with
  `409 UPLOAD_REQUEST_CLOSED`; the upload does not resurrect deleted content under an old key.
  A changed manifest is evaluated before plan storage, so a replay is not refused because the workspace
  has since filled its storage allowance. A duplicated multipart `requestKey` field is refused rather
  than silently treated as absent.
- A concurrent retry that loses the unique-index race reconciles by the authoritative keyed row,
  deletes only its own unreferenced object, and returns that row. A lost COMMIT acknowledgement still
  skips reconciliation and compensation entirely; the client retries with the same key instead.
- Audio/video extraction now has an explicit claim (`extraction_status = 'processing'`,
  `extraction_claimed_at` and a UUID `extraction_claim_token`) taken by an atomic conditional UPDATE
  that rechecks the file is live and the project is not archived. The claim has a five-minute lease,
  refreshed every minute while bytes are read and while the provider call runs. The token fences every
  terminal write, so a takeover cannot be clobbered by the previous owner. A provider failure remains
  terminal `failed`; a missing OpenAI allocation remains terminal `unsupported`. A deleted file or
  archived project is never claimed, and a project archived between claim and dispatch is released to
  `pending`.
- Background startup/periodic execution is controlled by `TESBO_KB_TRANSCRIPTION_RECOVERY_MODE` and
  `TESBO_KB_TRANSCRIPTION_RECOVERY_PROJECT_ID`, independently of graph recovery. Unset preserves the
  existing automatic **global** sweep; explicit `off` registers and dispatches nothing; `project`
  requires a UUID and constrains the same sweep to it; invalid explicit configuration fails closed.
  The process-local timer is cleared on module shutdown. Authorized upload transcription is not gated
  by this flag. See [knowledge-transcription-recovery-modes.md](knowledge-transcription-recovery-modes.md).
  Native KB recovery coverage is staged separately as task
  `aa42edf8-585c-49c1-adeb-44430752c0d4`, revision
  `3ade16efbe499dafc222757f9ea07c18667b9630b2d36902b68047ee38e01565`, `in_review`, one unpublished
  Draft case; manual execution remains **UNRUN**.
- `resumeInterruptedKnowledgeTranscriptions` runs at boot and every five minutes, bounded to 25 rows per
  sweep, ordered by least-recently-claimed, and can be scoped to one project. It claims before
  reading bytes or dispatching, so overlapping sweeps and a live worker cannot both own the row; fencing
  prevents duplicate state effects. It cannot prevent a *repeat provider call* if the process crashes
  after the provider returned but before the result is persisted — the Whisper endpoint has no
  idempotency key — so recovery is at-least-once externally and exactly-once in persisted state. A
  missing object becomes terminal `failed`; a transient byte-read failure (including a bounded read
  timeout) releases the claim to `pending` and records the attempt time so the next sweep does not
  keep the same rows at the head. In-flight `processing` is surfaced to Zyra as "still in progress",
  not as an unsupported file type. This complements, and does not replace,
  `RagIngestionService.resumeInterruptedEmbeddings`: that sweep still covers ordinary-file embeddings
  whose extraction already completed, while a pending transcript has no text to embed and is recovered
  here.
- The frontend generates one request key per upload batch and replays once — with that same key — on a
  lost transport response or a 502/503/504 response, including the backend's explicit uncertain-COMMIT
  503. The shared fetch wrapper still refuses to replay any other mutation without a key. A manual
  re-selection after that one replay is a new logical upload; a duplicated multipart `requestKey` is
  refused rather than silently dropped.
- Internal coordination columns (`uploadRequestKey`, `uploadRequestFileIndex`, `uploadRequestDigest`,
  `extractionClaimedAt`, `extractionClaimToken`) are stripped from every file response.
- Database regressions in `knowledge-document-writes.db.spec.ts` cover full replay, digest conflict,
  deliberate duplicate under a new key, partial-batch resume after a pre-COMMIT audit failure,
  committed-but-unacknowledged retry, deleted-row refusal, a paused concurrent same-key insert that
  exercises the unique-index race, concurrent sweep claiming, a live claim being left alone,
  deleted/archived exclusion, terminal missing-object failure, transient read-release, stale-token
  fencing on success and failure, and the in-progress AI-context wording. HTTP coverage is KBF-A-81–87
  (including duplicated and whitespace-only keys, and ten concurrent same-name uploads); browser coverage KBU-80 lets the backend commit and then
  replaces the acknowledgement with a 503, so the second request is a real replay and a missing key
  would leave two rows. Fault injection is disclosed where used: the uncertain-COMMIT DB tests fault
  acknowledgement delivery, and the race test pauses after the INSERT, not inside PostgreSQL.

Evidence on final code head `5c76cba0` (merged as `72924518`): database-integrity job
`139857636428` passed all 749 tests in 18 suites; backend-quality job `139857632241`,
frontend-quality job `139857632644`, CodeQL and smoke run `45804954679` all passed. The smoke log
shows KBF-A-81 (747 ms), KBF-A-82 (666 ms), KBF-A-83 (561 ms), KBF-A-84 (487 ms), KBF-A-85 (538 ms),
KBF-A-86 (567 ms) and KBU-80 (2.2 s) passing, and the updated ci-smoke transport test passing with the
same-key replay assertion. Production `/api/health` returned `72924518` with `status: ok` after the
merge. These are CI results, not native manual execution; every native linked case remains **UNRUN**.

**Decisions taken and remaining owner choices.** Request keys are optional (backward compatible) rather
than mandatory; requiring them would give every client automatic retry safety but breaks existing
integrations until all callers send one. Replay returns the original rows rather than a `202`-style
"already accepted" response, because callers need the file IDs. A key is closed after any of its files
is deleted, so a deleted position makes the whole logical batch non-replayable rather than silently
resurrecting or filling around it. An explicitly supplied whitespace-only key is a `400`, not an
absence, so a caller cannot believe it has retry safety it does not have; an empty multipart value is
indistinguishable from an omitted field after parsing, so the transport-level case is documented
rather than guessed at. Transcription failure is terminal instead
of automatically retried, because a provider rejection is not evidence that a restart would succeed;
manual re-upload remains the recovery path. The owner may still choose mandatory keys, per-position
reopening after deletion, an explicit reconciliation endpoint, or automatic bounded retries for
provider failures.

**Upload filename allocation (fixed).** The displayed-name suffix used to be computed before the
transaction, so concurrent uploads of the same name could both choose the unsuffixed one. It is now
allocated on the transaction's own client after the project mutation advisory lock, so the second
writer observes the first committed row and takes the next suffix. No new unique index or second
naming owner is introduced; the upload writer is the only path using this allocation. This closes
the upload-vs-upload race only: move, rename and restore still do not reallocate a displayed name,
so the broader folder-wide uniqueness invariant remains a separate disposition. Native
coverage is staged as task `5a9fa3ab-5fc9-468a-b673-bb7c1cbac3e9`, revision
`d7da6e4267199877a951068f5555fe23cd3248c47a8f6f1413e27cc666646847`, `in_review`, one unpublished
Draft case; manual execution remains **UNRUN**.

**Separate dispositions (unchanged, not silently fixed here).** Per-file batch atomicity still
permits committed prefixes before a later file fails (resume now makes that state recoverable but
does not make the batch all-or-nothing); storage deletion is still best-effort with no retry queue;
rows stranded by the pre-V166 code receive no one-time repair. The two new indexes are built non-concurrently by the existing migrator, so they hold
a share lock on `knowledge_files` during deployment; that is the repository's established migration
pattern, not a change in this PR. The global sweep still sees every tenant, matching the existing
embedding sweep; a local backend booted against shared infrastructure can therefore recover another
tenant's pending transcript. That is recorded as an operational risk and an owner decision (dedicated
worker, configuration gate, or per-tenant scheduling), not silently accepted as correct.

Native REQ-WPB-07 is staged as task
`1a403a7e-db47-40dd-9e30-a54536615b85`, revision
`e8cfe48f06af5c08ad36b19732ff295209a3d20492662d613e3c367eef2daa03`, `in_review`, unassigned.
REQ-WPB-08 is staged as task `f0463d10-7acc-4b1d-8103-46cd2be3a40d`, revision
`b5ed3de2541662f8dffdfbc2d8f075fc74809857e0772690a07b8aa4534b82b4`, `in_review`, unassigned, with
its linked cases still **UNRUN**; this session had no native execution-evidence writer.

PR #286 merged as `33245701`; PR #288 merged as `6ea0b839a1037032dcfa8104504776f0e93dfd83`; PR #296
merged as `729245181f72fa4d76a00adbd4188c9842d5be38`. Production `/api/health` returned the #288 and
#296 merge SHAs; the deployed MCP catalog/proposal-preview tool set was verified at #288. Manual
execution remains **UNRUN**; native execution-evidence writing remains unavailable.


## 28 November 2026 — whole-system owner direction (1.4.49 continuation, NOT FROZEN)

**Owner decision clarification for §8.2 (not enabled).** The owner rejects permanent artifact-type exclusion and intends future user-configurable inclusion. Governed manuals and policies must be potentially eligible through the same type-neutral architecture as other artifacts, with inclusion, actual access, processing/distribution entitlement and normative force resolved independently on exact revisions. A permitted draft can inform candidate analysis without becoming an approved norm. Existing exposure holds remain until the corresponding reviewed and verified selection, retrieval, processing/egress, queue/restart, invalidation and UI contract exists. No mass opt-in, provider disclosure or default was authorized; do not remove isolated filters. Native exact-version approval and direct-read authorization remain authoritative. Canonical 00–07 owner-direction continuation contains the cross-domain requirements and acceptance.

## 1 December 2026 — project-shared Architecture pilot (draft, not accepted)

Architecture is a distinct governed KB document type, not a separate repository or a new permission grant. Reuse native identity, folder, editor, typed metadata, immutable submission and exact human decision, history and revision invalidation. Subtypes: architecture description, decision record, interface design, data model, deployment view, architecture constraint. The template captures scope, components, interfaces, decisions and constraints. This is descriptive knowledge, not an approved requirement or executed verification. Approval binds the exact document version, not its accuracy or a control implementation.

The narrow candidate permits only project-shared internal classification and explicitly communicates the existing read surface: authorized project KB readers, including authorized connected clients. It does **not** provide document-level confidential/restricted access or external publication. Do not store sensitive architecture in this pilot. No automatic AI context, embedding, external proposal capability, security control type, risk acceptance or graph conformance assertion is enabled. Retain explicit processing and proposal-type admission. Require an interactive human principal for architecture creation, direct mutation and decision; existing token folder-cascade protections include architecture. A new record is required instead of conversion, to preserve earlier content and derivation lineage. Database guard retains prior document types and review invalidation. Reconcile the migration with any concurrent numbering before integration.

Acceptance: validate type/subtype and project-shared metadata; verify create, edit, submit, exact approve/reject, old snapshot, stale binding and role controls; deny foreign project, machine mutation and conversion; demonstrate no automatic AI context/embedding or proposal inheritance; test template and metadata UI; preserve previous manual/policy behavior. The authored tests do not yet establish full native execution, independent assurance, permission/disclosure census, native artifact synchronization, or production readiness. Restricted architecture and security material remain blocked until a purpose-specific disclosure/authorization and retention contract is qualified. Distillation: an artifact classification is not an ACL; exposing a new classification without an enforced access contract creates misleading assurance. A governed artifact's approval is not a claim of implemented behavior.
