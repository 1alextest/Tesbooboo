# Embedding-model compatibility at the existing retrieval boundary

**Status: draft; NOT FROZEN.** Source pin e9f0c41a2299d3a63109cc2c6e1afdbac0e0ecbf. Existing FR-124/R-ASE and whole-system exact source-basis principles, #295 specification owner, #320 evaluation owner. Merged #342 verifies native current-text/project basis and #343 preserves successful retrieval paths. #344 owns publication/ready integrity and is independently pending. No new index, registry, model provider, permissions, or exposure policy.

## Finding and decision

RagRetrievalService previously compared ANN vectors stored by any model with the currently allocated query model, despite recording embedding_model on both knowledge_document_chunks and testcase_embeddings. The existing providers use different models even though the platform width is 1024. Equal dimension and even identical numeric coordinates do not establish a common semantic space. The source-level defect can nominate incompatible knowledge or testcase matches. No observed production incident is asserted.

Reuse the current allocation.model and existing stored embedding_model on both readers, bind as SQL parameters, retain native project/parent/current-text/approval filters and existing ranking/thresholds. Preserve keyword retrieval and failure diagnostics. Model-label equality is a necessary condition, not proof of identical provider endpoint, model revision, input convention, or compatible geometry. This narrow reader change neither reindexes sources nor prevents an existing worker/backfill from incorrectly relabelling vectors; provider identity, revision provenance, allocation changes and generation-bound writer/recovery remain open. A bounded empty ANN result is not a complete artifact inventory; it does not establish no obligation or no similar test.

## Qualification

- Unit contract: actual SQL parameters for both ANN owners and the optional excluded testcase; keyword retrieval is independent of embedding_model.
- Migrated DB controls extend the current native fixture: same source/width/coordinates, different model identity excluded; same-model document/file/testcase remains available; switching the selected model selects the corresponding rows. Existing foreign source and current-text controls keep model identity equal so a wrong-model filter cannot mask a tenant/freshness failure. Existing exact-reviewed-memory control uses the actual allocation model label.
- Existing Zyra API suite, selected by the existing ZYR-A-RAG-PARTIAL smoke selector: seed two current-text, equal-width/equal-coordinate synthetic chunks with distinct model labels; verify neither matches the lexical terms, then invoke the actual chat route and fake query-embedding endpoint, inspect the actual drafting request and persisted citation. Wrong model content must not ground generation through ANN. Fixtures are in a disposable tenant; no new provider or real external calls. This tests retrieval and citation plumbing, not model intelligence.
- No workflow or gate changes, no model calls during this authoring session. Native Jest/Playwright/database execution and exact-head hosted results pending.

## Distillation and assurance

**Compatibility before comparison:** derived representations can be compared only within a justified common interpretation basis (units, coordinate system, schema, version, context and transformation). Equal shape, numerical value or a shared identifier is not sufficient to establish semantic equivalence. Preserve evidence of the producing and consuming basis; reject or qualify incompatible comparisons instead of treating them as missing underlying facts. This is an application of existing semantic identity, evidence-bound reasoning, qualified negative space, and exact-source principles. Canonical 03/04/05/06 own the method; propose this contextual reinforcement in #295 rather than introduce a duplicate normative owner. Falsifier: same width/coordinates, different embedding models; legitimate same-model neighbor; FTS still works without compatible ANN.

Coordinator lenses (not independent dispatch): Blue reuse; Red incompatible geometry and same-label residual risk; Green allocation/reader/worker/backfill seams; QA discrimination and control integrity; Security no expanded authorization or disclosure; Grey/Purple truthful grounding without claiming unavailable source is absent; Graph similarity is not relationship proof/coverage; Operability reindex and allocation transitions outstanding. EG and formal White not run. Independent native authorization, current-head verification and signed approval remain required.

Rollback: revert the four runtime/test files and this review. No migration, feature flag, backfill, active Skill or native project record changed.

## Hosted failure reconciliation

At e784a20b both first and retry attempts reached the actual provider with only the compatible fixture (47 seconds), not the incompatible fixture (91 seconds). The borrowed keyword-path helper expected the weak-match-specific wording instead of the actual strong-ANN system instruction to use the exact stated value. The successor asserts the actual common instruction, correct/incorrect source content, no fallback warning, and persisted citation. The source-control oracle is not relaxed; the first failing evidence remains historical and exact successor CI is still required.
