// Runs only against the disposable GitHub Actions PostgreSQL service.
// The backend's production migration runner is executed separately and twice.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

// Generation-only columns that a coherent external QA row must explicitly
// clear. Defaults are deliberately overridden to NULL rather than inherited:
// a plausible-looking zero counter or empty generation payload is still a
// fabricated fact. `model` is generation-specific but optional for legacy
// non-model producers, so it is only forbidden for external work.
const EXTERNAL_NULL_COLUMNS = [
  "agent_name", "task_status", "model", "user_story", "acceptance_criteria", "custom_prompt",
  "requested_count", "generated_count", "generated_payload", "saved_count", "save_events",
  "proposal_revision", "proposal_request_key", "proposal_request_digest", "proposal_provenance",
  "token_input", "token_output", "token_total", "style",
  "include_happy_flow", "include_negative_flow", "include_multi_tab", "include_cross_browser",
  "include_boundary", "feedback", "context", "language"
];

function externalInsertSql(provider, explicitKind, initial = "'DRAFT',0,1", id = null) {
  const columns = ["project_id", "requested_by", "provider"];
  const values = ["$1", "$2", "'" + provider + "'"];
  if (id) { columns.unshift("id"); values.unshift("'" + id + "'"); }
  if (explicitKind) {
    columns.push("task_kind");
    values.push("'external_qa_work'");
  }
  columns.push(...EXTERNAL_NULL_COLUMNS,
    "external_work_state", "external_work_revision", "external_prompt_revision", "external_prompt_digest");
  values.push(...EXTERNAL_NULL_COLUMNS.map(() => "NULL"), initial, "$3");
  return "INSERT INTO ai_generation_requests(" + columns.join(",") + ") VALUES (" + values.join(",") +
    ") RETURNING id,external_work_state,external_work_revision,external_prompt_revision";
}

// Exercise the actual migrated owner with rollback-only disposable fixtures.
async function verifyNativeQaTaskKinds(client) {
  // Assert the real installed boundary before creating fixtures. A fresh empty
  // database alone cannot demonstrate populated historical backfill.
  const constraints = await client.query(
    "SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'public.ai_generation_requests'::regclass AND conname IN ('native_qa_task_kind_values','native_qa_task_kind_matches_provider','native_qa_external_producer_closed')"
  );
  assert.deepEqual(constraints.rows.map(row => row.conname).sort(), [
    "native_qa_external_producer_closed", "native_qa_task_kind_matches_provider", "native_qa_task_kind_values"
  ]);
  assert.ok(constraints.rows.every(row => row.convalidated), "native task constraints must be validated");
  const binding = await client.query(
    "SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.ai_generation_requests'::regclass AND tgname = 'native_qa_task_kind_binding' AND NOT tgisinternal"
  );
  assert.equal(binding.rowCount, 1, "native task kind binding trigger missing");
  assert.ok(["O", "A"].includes(binding.rows[0].tgenabled), "native task kind trigger must fire for ordinary writes");
  const columns = await client.query(
    "SELECT attname, attnotnull FROM pg_attribute WHERE attrelid = 'public.ai_generation_requests'::regclass AND attname IN ('provider','task_kind') AND NOT attisdropped"
  );
  assert.equal(columns.rowCount, 2);
  assert.ok(columns.rows.every(row => row.attnotnull), "provider and task kind must both be non-null");
  // Use an independently stated expected mapping rather than the migration's
  // classifier itself. Report the population so zero is not evidence of backfill.
  const population = await client.query(
    "SELECT count(*)::int AS total, count(*) FILTER (WHERE provider = 'external_qa_work' OR task_kind IS DISTINCT FROM CASE WHEN provider IN ('external_proposal','external_requirement_proposal','external_document_proposal') THEN 'governed_proposal' ELSE 'legacy_generation_review' END)::int AS violations FROM ai_generation_requests"
  );
  assert.equal(population.rows[0].violations, 0, "persisted native task kind population violates the closed producer contract");
  console.log("Native task population checked before fixtures:", population.rows[0].total);
  await client.query("BEGIN");
  try {
    const suffix = require("node:crypto").randomUUID();
    const user = (await client.query(
      "INSERT INTO users(email,name) VALUES ($1,'Task kind QA') RETURNING id",
      ["task-kind-" + suffix + "@tesbo.invalid"]
    )).rows[0].id;
    const org = (await client.query(
      "INSERT INTO organizations(name,slug) VALUES ('Task kind QA',$1) RETURNING id",
      ["task-kind-" + suffix]
    )).rows[0].id;
    const project = (await client.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'TKQA','Task kind QA') RETURNING id",
      [org]
    )).rows[0].id;
    const read = async () => (await client.query(
      "SELECT * FROM ai_generation_requests WHERE project_id=$1 ORDER BY id", [project]
    )).rows;
    const insert = async (provider, kind, requestedBy = user) => {
      const result = kind === undefined
        ? await client.query(
          "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status) VALUES ($1,$2,$3,'Disposable kind fixture','in_review') RETURNING id,task_kind,provider,proposal_provenance",
          [project, requestedBy, provider])
        : await client.query(
          "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status,task_kind) VALUES ($1,$2,$3,'Disposable kind fixture','in_review',$4) RETURNING id,task_kind,provider,proposal_provenance",
          [project, requestedBy, provider, kind]);
      return result.rows[0];
    };
    // Probes that must be refused *by the producer fence* are inserted with the
    // full coherent external shape, so `native_qa_external_generation_inapplicable`
    // cannot fire alongside it and the refusal is attributable to the fence.
    const insertCoherentExternal = (provider, explicitKind) => client.query(
      externalInsertSql(provider, explicitKind), [project, user, "a".repeat(64)]);
    const legacy = await insert("openai");
    assert.equal(legacy.task_kind, "legacy_generation_review");
    assert.equal((await insert("anthropic")).task_kind, "legacy_generation_review");
    assert.equal((await insert("zyra_chat")).task_kind, "legacy_generation_review");
    assert.equal((await insert("zyra_archive_sweep", undefined, null)).task_kind, "legacy_generation_review");
    assert.equal((await insert("legacy")).task_kind, "legacy_generation_review");
    assert.equal((await insert("openai", "legacy_generation_review")).task_kind, "legacy_generation_review");
    const governed = [];
    for (const provider of ["external_proposal", "external_requirement_proposal", "external_document_proposal"]) {
      const row = await insert(provider);
      assert.equal(row.task_kind, "governed_proposal");
      // A historical missing producer receipt must not be manufactured by
      // classification. Actual governed staging/approval is tested elsewhere.
      assert.equal(row.proposal_provenance, null);
      governed.push(row);
    }
    assert.equal((await insert("external_proposal", "governed_proposal")).task_kind, "governed_proposal");

    // Ordinary same-lane provider and proposal review writes are legitimate;
    // neither should rewrite the stable kind or prevent existing state updates.
    await client.query("UPDATE ai_generation_requests SET provider='anthropic',task_status='todo' WHERE id=$1", [legacy.id]);
    await client.query("UPDATE ai_generation_requests SET generated_payload='[]'::jsonb,task_status='done' WHERE id=$1", [governed[0].id]);
    const baseline = await read();
    assert.equal(baseline.length, 10);

    // Compare the installed snapshot against the exact V159 SELECT on the
    // same persisted rows. No added kind field may change a review digest.
    const priorMigration = fs.readFileSync(path.resolve("migrations/V159_work_package_a_skills_publication.sql"), "utf8");
    const priorDefinition = priorMigration.match(/CREATE OR REPLACE FUNCTION testcase_proposal_review_snapshot\(request_id UUID\) RETURNS JSONB[\s\S]*?\$\$;/)?.[0];
    assert.ok(priorDefinition, "historical snapshot definition missing");
    const priorSelect = priorDefinition.split("AS $$")[1].split("$$;")[0].replace("WHERE r.id=request_id;", "WHERE r.id=$1");
    assert.ok(priorSelect.includes("WHERE r.id=$1"), "historical snapshot parameter missing");
    const installed = await client.query("SELECT pg_get_functiondef('testcase_proposal_review_snapshot(uuid)'::regprocedure) AS definition");
    assert.match(installed.rows[0].definition, /r\.task_kind IN \('legacy_generation_review','governed_proposal'\)/);
    for (const row of baseline) {
      const historical = (await client.query(priorSelect, [row.id])).rows[0].jsonb_build_object;
      const actual = (await client.query("SELECT testcase_proposal_review_snapshot($1) AS snapshot", [row.id])).rows[0].snapshot;
      assert.deepEqual(actual, historical, "snapshot basis must stay unchanged for " + row.id);
      assert.equal(actual.taskId, row.id);
      assert.equal(actual.projectId, project);
    }
    const absent = await client.query("SELECT testcase_proposal_review_snapshot($1) AS snapshot", [require("node:crypto").randomUUID()]);
    assert.equal(absent.rows[0].snapshot, null);
    console.log("Native task review snapshots: 10 existing-kind fixtures match historical V159 basis; missing identity returns null.");
    assert.equal(baseline.find(row => row.id === legacy.id).task_kind, "legacy_generation_review");
    assert.equal(baseline.find(row => row.id === legacy.id).provider, "anthropic");
    assert.equal(baseline.find(row => row.id === governed[0].id).task_kind, "governed_proposal");
    assert.equal(baseline.find(row => row.id === governed[0].id).task_status, "done");

    const reject = async (label, operation, allowedConstraints) => {
      await client.query("SAVEPOINT task_kind_probe");
      let failure;
      try { await operation(); } catch (error) { failure = error; }
      await client.query("ROLLBACK TO SAVEPOINT task_kind_probe");
      await client.query("RELEASE SAVEPOINT task_kind_probe");
      assert.equal(failure?.code, "23514", label + " must be refused by the actual kind boundary");
      assert.ok(allowedConstraints.includes(failure?.constraint),
        label + " failed for an unrelated constraint: " + failure?.constraint);
      assert.deepEqual(await read(), baseline, label + " must preserve the entire fixture population");
    };
    await reject("reserved external provider with omitted kind", () => insertCoherentExternal("external_qa_work", false),
      ["native_qa_external_producer_closed"]);
    await reject("explicit external kind", () => insertCoherentExternal("external_qa_work", true),
      ["native_qa_external_producer_closed"]);
    await reject("external kind disguised as legacy provider", () => insertCoherentExternal("openai", true),
      ["native_qa_external_producer_closed", "native_qa_task_kind_matches_provider"]);
    await reject("governed kind with legacy provider", () => insert("openai", "governed_proposal"),
      ["native_qa_task_kind_matches_provider"]);
    await reject("legacy kind with governed provider", () => insert("external_proposal", "legacy_generation_review"),
      ["native_qa_task_kind_matches_provider"]);
    await reject("unknown kind", () => insert("openai", "unknown"),
      ["native_qa_task_kind_values", "native_qa_task_kind_matches_provider"]);
    await reject("change stored kind", () => client.query(
      "UPDATE ai_generation_requests SET task_kind='governed_proposal' WHERE id=$1", [legacy.id]),
      ["native_qa_task_kind_immutable"]);
    await reject("erase stored kind", () => client.query(
      "UPDATE ai_generation_requests SET task_kind=NULL WHERE id=$1", [legacy.id]),
      ["native_qa_task_kind_immutable"]);
    await reject("legacy provider switched to governed", () => client.query(
      "UPDATE ai_generation_requests SET provider='external_proposal' WHERE id=$1", [legacy.id]),
      ["native_qa_task_kind_matches_provider"]);
    await reject("governed subtype substituted", () => client.query(
      "UPDATE ai_generation_requests SET provider='external_document_proposal' WHERE id=$1", [governed[0].id]),
      ["native_qa_governed_lane_immutable"]);
    await reject("legacy provider switched to reserved external provider without changing kind", () => client.query(
      "UPDATE ai_generation_requests SET provider='external_qa_work' WHERE id=$1", [legacy.id]),
      ["native_qa_task_kind_matches_provider"]);
    await reject("multi-row update mixes permitted legacy and forbidden governed lane substitution", () => client.query(
      "UPDATE ai_generation_requests SET provider=CASE WHEN id=$1 THEN 'openai' ELSE 'external_document_proposal' END WHERE id IN ($1,$2)", [legacy.id, governed[0].id]),
      ["native_qa_governed_lane_immutable"]);
    await reject("combined provider and kind conversion", () => client.query(
      "UPDATE ai_generation_requests SET provider='external_qa_work',task_kind='external_qa_work' WHERE id=$1", [legacy.id]),
      ["native_qa_task_kind_immutable"]);
    console.log("Native task kinds: 10 legitimate fixture rows; 13 exact constraint refusals; all prior rows preserved; external producer closed.");
  } finally {
    await client.query("ROLLBACK");
  }
}


// V170 prepares the conditional shape an external QA task must have once the
// producer is admitted. The producer stays physically closed, so every probe
// that needs an external row temporarily drops that one fence inside a
// savepoint and rolls the savepoint back. The fence is asserted closed again
// afterwards; nothing here can persist an external row.
async function verifyExternalWorkShape(client) {
  const names = [
    "native_qa_external_work_shape",
    "native_qa_external_work_state_values",
    "native_qa_external_work_revision_nonnegative",
    "native_qa_external_prompt_revision_positive",
    "native_qa_external_prompt_digest_format",
    "native_qa_generation_fields_required",
    "native_qa_external_generation_inapplicable"
  ];
  const constraints = await client.query(
    "SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'public.ai_generation_requests'::regclass AND conname = ANY($1::text[])",
    [names]
  );
  assert.deepEqual(constraints.rows.map((row) => row.conname).sort(), [...names].sort(),
    "external work shape constraints missing");
  assert.ok(constraints.rows.every((row) => row.convalidated), "external work shape constraints must be validated");
  const trigger = await client.query(
    "SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.ai_generation_requests'::regclass AND tgname = 'native_qa_external_work_revision' AND NOT tgisinternal"
  );
  assert.equal(trigger.rowCount, 1, "external work revision trigger missing");
  const nullable = await client.query(
    "SELECT attname, attnotnull FROM pg_attribute WHERE attrelid = 'public.ai_generation_requests'::regclass AND attname = ANY($1::text[]) AND NOT attisdropped",
    [["agent_name", "task_status", "user_story", "requested_count", "generated_count",
      "generated_payload", "saved_count", "save_events", "proposal_revision",
      "token_input", "token_output", "token_total", "external_work_state",
      "external_work_revision", "external_prompt_revision", "external_prompt_digest",
      "style", "include_happy_flow", "include_negative_flow", "include_multi_tab",
      "include_cross_browser", "include_boundary", "feedback", "context", "language"]]
  );
  assert.equal(nullable.rowCount, 25, "conditional external work columns missing");
  assert.ok(nullable.rows.every((row) => !row.attnotnull), "conditional external work columns must be kind-conditionally nullable");

  await client.query("BEGIN");
  try {
    const suffix = require("node:crypto").randomUUID();
    const user = (await client.query(
      "INSERT INTO users(email,name) VALUES ($1,'External shape QA') RETURNING id",
      ["external-shape-" + suffix + "@tesbo.invalid"]
    )).rows[0].id;
    const org = (await client.query(
      "INSERT INTO organizations(name,slug) VALUES ('External shape QA',$1) RETURNING id",
      ["external-shape-" + suffix]
    )).rows[0].id;
    const project = (await client.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'EXQA','External shape QA') RETURNING id",
      [org]
    )).rows[0].id;
    const chatSession = (await client.query(
      "INSERT INTO zyra_chat_sessions(project_id,user_id,title) VALUES ($1,$2,'External shape chat') RETURNING id",
      [project, user]
    )).rows[0].id;
    const testcase = (await client.query(
      "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,$2,'External shape case') RETURNING id",
      [project, "EXQA-" + suffix.slice(0, 8)]
    )).rows[0].id;
    const legacy = (await client.query(
      "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status) VALUES ($1,$2,'openai','Legacy fixture','in_review') RETURNING id",
      [project, user]
    )).rows[0].id;
    // Legitimate legacy ownership stays allowed and intact.
    const legacyChat = (await client.query(
      "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status,chat_session_id) VALUES ($1,$2,'zyra_chat','Legacy chat fixture','in_review',$3) RETURNING id,chat_session_id",
      [project, user, chatSession]
    )).rows[0];
    const legacySweep = (await client.query(
      "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status,sweep_testcase_id) VALUES ($1,$2,'zyra_archive_sweep','Legacy sweep fixture','in_review',$3) RETURNING id,sweep_testcase_id",
      [project, user, testcase]
    )).rows[0];
    assert.equal(legacyChat.chat_session_id, chatSession, "legacy chat ownership must remain valid");
    assert.equal(legacySweep.sweep_testcase_id, testcase, "legacy archive-sweep ownership must remain valid");

    // The pointer must reference retained content. Both reviewed revisions are
    // authored before the fenced task so every state transition can bind.
    const externalTaskId = require("node:crypto").randomUUID();
    const promptOne = "a".repeat(64);
    const promptTwo = "b".repeat(64);
    await client.query(
      "INSERT INTO native_qa_task_prompt_revisions(task_id,project_id,revision,digest,investigation_objective,target_application,authored_by,reviewed_by,reviewed_at) VALUES ($1,$2,1,$3,'Investigate the fixture','https://example.invalid',$4,$4,now()),($1,$2,2,$5,'Clarified fixture','https://example.invalid',$4,$4,now())",
      [externalTaskId, project, promptOne, user, promptTwo]
    );
    const externalInsert = externalInsertSql("external_qa_work", true, "'DRAFT',0,1", externalTaskId);

    const reject = async (label, operation, allowedConstraints) => {
      await client.query("SAVEPOINT external_shape_probe");
      let failure;
      try { await operation(); } catch (error) { failure = error; }
      await client.query("ROLLBACK TO SAVEPOINT external_shape_probe");
      await client.query("RELEASE SAVEPOINT external_shape_probe");
      assert.equal(failure?.code, "23514", label + " must be refused by the actual conditional shape");
      assert.ok(allowedConstraints.includes(failure?.constraint),
        label + " failed for an unrelated constraint: " + failure?.constraint);
    };

    // The shape constraints themselves do not open the producer.
    await reject("reserved external provider while the producer is closed", () => client.query(
      externalInsert, [project, user, "a".repeat(64)]),
      ["native_qa_external_producer_closed"]);

    await client.query("SAVEPOINT external_shape_open");
    await client.query("ALTER TABLE ai_generation_requests DROP CONSTRAINT native_qa_external_producer_closed");
    try {
      // A producer may only create the canonical initial state.
      for (const [label, initial] of [
        ["outside DRAFT", "'READY',0,1"],
        ["at a nonzero revision", "'DRAFT',5,1"],
        ["at a later prompt revision", "'DRAFT',0,2"]
      ]) {
        await reject("external work inserted " + label, () => client.query(
          externalInsertSql("external_qa_work", true, initial), [project, user, "a".repeat(64)]),
          ["native_qa_external_work_initial_state"]);
      }

      const external = (await client.query(
        externalInsert, [project, user, "a".repeat(64)]
      )).rows[0];
      assert.equal(external.external_work_state, "DRAFT");
      assert.equal(Number(external.external_work_revision), 0);
      assert.equal(Number(external.external_prompt_revision), 1);

      // Row-level CAS: a governed change must present exactly the next revision.
      await client.query("UPDATE ai_generation_requests SET external_work_state='READY',external_work_revision=1 WHERE id=$1", [external.id]);
      await client.query("UPDATE ai_generation_requests SET external_work_state='ASSIGNED',external_work_revision=2 WHERE id=$1", [external.id]);
      let row = (await client.query("SELECT external_work_state,external_work_revision FROM ai_generation_requests WHERE id=$1", [external.id])).rows[0];
      assert.equal(row.external_work_state, "ASSIGNED");
      assert.equal(Number(row.external_work_revision), 2);

      await reject("governed change without an expected revision", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='CLAIMED' WHERE id=$1", [external.id]),
        ["native_qa_external_work_revision_stale"]);
      await reject("governed change with a stale revision", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='CLAIMED',external_work_revision=2 WHERE id=$1", [external.id]),
        ["native_qa_external_work_revision_stale"]);
      await reject("governed change with a wrong next revision", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='CLAIMED',external_work_revision=9 WHERE id=$1", [external.id]),
        ["native_qa_external_work_revision_stale"]);
      await reject("revision changed without a governed change", () => client.query(
        "UPDATE ai_generation_requests SET external_work_revision=3 WHERE id=$1", [external.id]),
        ["native_qa_external_work_revision_advance"]);
      await reject("direct lifecycle skip", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='CLOSED',external_work_revision=3 WHERE id=$1", [external.id]),
        ["native_qa_external_work_transition"]);

      // Prompt identity is fixed at and after assignment.
      await reject("prompt swapped while entering claim", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='CLAIMED',external_work_revision=3,external_prompt_revision=2 WHERE id=$1", [external.id]),
        ["native_qa_external_prompt_immutable"]);
      await reject("prompt swapped on an assigned task", () => client.query(
        "UPDATE ai_generation_requests SET external_prompt_revision=2,external_work_revision=3 WHERE id=$1", [external.id]),
        ["native_qa_external_prompt_immutable"]);

      // Classification: every remaining generation default is refused.
      for (const [label, assignment] of [
        ["a style", "style='strict'"],
        ["an include flag", "include_happy_flow=true"],
        ["legacy feedback", "feedback=''"],
        ["legacy context", "context=''"],
        ["a generation language", "language='en'"]
      ]) {
        await reject("external row carrying " + label, () => client.query(
          "UPDATE ai_generation_requests SET " + assignment + " WHERE id=$1", [external.id]),
          ["native_qa_external_generation_inapplicable"]);
      }
      await reject("external row attached to a chat session", () => client.query(
        "UPDATE ai_generation_requests SET chat_session_id=$2 WHERE id=$1", [external.id, chatSession]),
        ["native_qa_external_generation_inapplicable"]);
      await reject("external row attached to an archive-sweep case", () => client.query(
        "UPDATE ai_generation_requests SET sweep_testcase_id=$2 WHERE id=$1", [external.id, testcase]),
        ["native_qa_external_generation_inapplicable"]);

      // Canonical clarification: revise the prompt pre-assignment, then resume.
      await client.query("UPDATE ai_generation_requests SET external_work_state='NEEDS_CLARIFICATION',external_work_revision=3 WHERE id=$1", [external.id]);
      await client.query("UPDATE ai_generation_requests SET external_prompt_revision=2,external_prompt_digest=$2,external_work_revision=4 WHERE id=$1", [external.id, promptTwo]);
      await client.query("UPDATE ai_generation_requests SET external_work_state='ASSIGNED',external_work_revision=5 WHERE id=$1", [external.id]);
      row = (await client.query("SELECT external_work_state,external_work_revision,external_prompt_revision FROM ai_generation_requests WHERE id=$1", [external.id])).rows[0];
      assert.equal(row.external_work_state, "ASSIGNED");
      assert.equal(Number(row.external_work_revision), 5);
      assert.equal(Number(row.external_prompt_revision), 2);

      await client.query("UPDATE ai_generation_requests SET external_work_state='CANCELLED',external_work_revision=6 WHERE id=$1", [external.id]);
      await reject("terminal external work rewound", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='DRAFT',external_work_revision=7 WHERE id=$1", [external.id]),
        ["native_qa_external_work_terminal"]);

      // Non-external rows still require the generation facts.
      await reject("legacy row omitting a generation fact", () => client.query(
        "UPDATE ai_generation_requests SET user_story=NULL WHERE id=$1", [legacy]),
        ["native_qa_generation_fields_required"]);
      await reject("legacy row omitting an include flag", () => client.query(
        "UPDATE ai_generation_requests SET include_happy_flow=NULL WHERE id=$1", [legacy]),
        ["native_qa_generation_fields_required"]);
      await reject("legacy row acquiring external work fields", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='DRAFT' WHERE id=$1", [legacy]),
        ["native_qa_external_work_shape"]);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT external_shape_open");
      await client.query("RELEASE SAVEPOINT external_shape_open");
    }
    // The saved rollback must have restored the physical producer fence.
    const fence = await client.query(
      "SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.ai_generation_requests'::regclass AND conname = 'native_qa_external_producer_closed'"
    );
    assert.equal(fence.rowCount, 1, "external producer fence must remain installed");
    assert.ok(fence.rows[0].convalidated, "external producer fence must remain validated");
    console.log("External work shape: 1 coherent DRAFT fixture, row-level CAS, canonical transitions, 22 exact conditional refusals, legacy chat/sweep ownership preserved; producer fence restored closed.");
  } finally {
    await client.query("ROLLBACK");
  }
}


// Gate A foundation slice 1: installation identity, project capability
// grants and credential binding. Nothing here admits a producer or an
// execution route; the checks prove the identity/scope/retention invariants.
async function verifyInstallationFoundation(client) {
  const tables = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('agent_installations','agent_installation_project_grants')"
  );
  assert.deepEqual(tables.rows.map((row) => row.table_name).sort(),
    ["agent_installation_project_grants", "agent_installations"]);
  const tokenColumn = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='api_tokens' AND column_name='installation_id'"
  );
  assert.equal(tokenColumn.rowCount, 1, "api_tokens.installation_id missing");

  await client.query("BEGIN");
  try {
    const suffix = require("node:crypto").randomUUID();
    const user = (await client.query(
      "INSERT INTO users(email,name) VALUES ($1,'Installation QA') RETURNING id",
      ["installation-" + suffix + "@tesbo.invalid"]
    )).rows[0].id;
    const orgA = (await client.query(
      "INSERT INTO organizations(name,slug) VALUES ('Installation A',$1) RETURNING id",
      ["installation-a-" + suffix]
    )).rows[0].id;
    const orgB = (await client.query(
      "INSERT INTO organizations(name,slug) VALUES ('Installation B',$1) RETURNING id",
      ["installation-b-" + suffix]
    )).rows[0].id;
    const projectA = (await client.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'INA','Installation A') RETURNING id",
      [orgA]
    )).rows[0].id;
    const projectB = (await client.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'INB','Installation B') RETURNING id",
      [orgB]
    )).rows[0].id;
    const agentA = (await client.query(
      "INSERT INTO agents(slug,display_name) VALUES ($1,'Workstation A') RETURNING id",
      ["workstation-a-" + suffix.slice(0, 8)]
    )).rows[0].id;
    const agentB = (await client.query(
      "INSERT INTO agents(slug,display_name) VALUES ($1,'Workstation B') RETURNING id",
      ["workstation-b-" + suffix.slice(0, 8)]
    )).rows[0].id;
    const shared = (await client.query("SELECT id FROM agents WHERE slug='tesbo-mcp'")).rows[0].id;
    assert.ok(shared, "the shared Tesbo MCP agent must exist");

    const installationA = (await client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name,created_by) VALUES ($1,$2,'opencode-workstation-a','Workstation A',$3) RETURNING id,status",
      [orgA, agentA, user]
    )).rows[0];
    assert.equal(installationA.status, "active");
    // The same stable key is meaningful only inside its organization.
    await client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name) VALUES ($1,$2,'opencode-workstation-a','Workstation B')",
      [orgB, agentB]
    );

    const reject = async (label, operation, sqlstate, constraints) => {
      await client.query("SAVEPOINT installation_probe");
      let failure;
      try { await operation(); } catch (error) { failure = error; }
      await client.query("ROLLBACK TO SAVEPOINT installation_probe");
      await client.query("RELEASE SAVEPOINT installation_probe");
      assert.equal(failure?.code, sqlstate, label + " must be refused: " + (failure?.message || "succeeded"));
      if (constraints) {
        assert.ok(constraints.includes(failure?.constraint),
          label + " failed for an unrelated constraint: " + failure?.constraint);
      }
    };

    await reject("shared Tesbo MCP actor as an installation", () => client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name) VALUES ($1,$2,'shared-actor','Shared')",
      [orgA, shared]), "23514", ["agent_installations_not_shared_actor"]);
    await reject("duplicate installation key in one organization", () => client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name) VALUES ($1,$2,'opencode-workstation-a','Duplicate')",
      [orgA, agentB]), "23505", ["agent_installations_key_unique"]);
    await reject("reusing one agent identity for two installations", () => client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name) VALUES ($1,$2,'second-key','Reuse')",
      [orgA, agentA]), "23505", ["agent_installations_agent_unique"]);

    const grant = (await client.query(
      "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities,granted_by) VALUES ($1,$2,ARRAY['task.claim.assigned','report.submit.assigned'],$3) RETURNING id",
      [installationA.id, projectA, user]
    )).rows[0];
    await reject("unknown capability in a grant", () => client.query(
      "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities) VALUES ($1,$2,ARRAY['task.everything'])",
      [installationA.id, projectA]), "23514");
    await reject("grant crossing an organization boundary", () => client.query(
      "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities) VALUES ($1,$2,ARRAY['task.claim.assigned'])",
      [installationA.id, projectB]), "23514", ["agent_installation_grants_same_organization"]);

    await client.query(
      "INSERT INTO api_tokens(user_id,project_id,name,token_hash,installation_id) VALUES ($1,$2,'Installation credential',$3,$4)",
      [user, projectA, "c".repeat(64), installationA.id]
    );
    await reject("deleting an installation with grants and credentials", () => client.query(
      "DELETE FROM agent_installations WHERE id=$1", [installationA.id]), "23503");
    await reject("deleting an agent identity an installation depends on", () => client.query(
      "DELETE FROM agents WHERE id=$1", [agentA]), "23503");

    // Deactivation preserves attribution rather than deleting history.
    await client.query("UPDATE agent_installations SET status='deactivated',updated_at=now() WHERE id=$1", [installationA.id]);
    const state = (await client.query("SELECT status FROM agent_installations WHERE id=$1", [installationA.id])).rows[0];
    assert.equal(state.status, "deactivated");
    console.log("Installation foundation: shared MCP actor rejected, per-organization keys, cross-org grant refused, unknown capability refused, credential binding retained, deactivation preserves attribution.");
  } finally {
    await client.query("ROLLBACK");
  }
}


// Gate A slice 2: assignment ownership and fenced attempts. The producer fence
// is lifted only inside a rolled-back savepoint; nothing can persist.
async function verifyAssignmentFencing(client, historicalFixture = null) {
  // The normal Gate A probe is rollback-only. For the populated upgrade
  // control, retain synthetic predecessor rows ONLY in a separately created
  // throwaway CI database, with the closed producer predicate restored before
  // commit. Never use this mode on the main CI database or an application DB.
  let retained = false;
  let originalProducerGuard;
  if (historicalFixture !== null) {
    assert.ok(["valid", "invalid"].includes(historicalFixture));
    const database = (await client.query("SELECT current_database() AS name")).rows[0].name;
    assert.match(database, /^tesbo_ci_upgrade_[a-f0-9]{32}$/);
    assert.equal((await client.query("SELECT max(version)::int AS version FROM schema_migrations")).rows[0].version, 178);
    originalProducerGuard = (await client.query(
      "SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='ai_generation_requests'::regclass AND conname='native_qa_external_producer_closed'"
    )).rows[0];
    assert.ok(originalProducerGuard?.convalidated, "historical fixture requires the original closed producer guard");
  }
  await client.query("BEGIN");
  try {
    const suffix = require("node:crypto").randomUUID();
    const user = (await client.query(
      "INSERT INTO users(email,name) VALUES ($1,'Fencing QA') RETURNING id",
      ["fencing-" + suffix + "@tesbo.invalid"]
    )).rows[0].id;
    const org = (await client.query(
      "INSERT INTO organizations(name,slug) VALUES ('Fencing QA',$1) RETURNING id",
      ["fencing-" + suffix]
    )).rows[0].id;
    const project = (await client.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'FNC','Fencing QA') RETURNING id",
      [org]
    )).rows[0].id;
    const agent = (await client.query(
      "INSERT INTO agents(slug,display_name) VALUES ($1,'Fencing workstation') RETURNING id",
      ["fencing-" + suffix.slice(0, 8)]
    )).rows[0].id;
    const installation = (await client.query(
      "INSERT INTO agent_installations(organization_id,agent_id,installation_key,display_name) VALUES ($1,$2,'fencing-workstation','Fencing workstation') RETURNING id",
      [org, agent]
    )).rows[0].id;
    const grant = (await client.query(
      "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities) VALUES ($1,$2,ARRAY['task.claim.assigned','task.progress.assigned','report.submit.assigned']) RETURNING id",
      [installation, project]
    )).rows[0].id;

    await client.query("SAVEPOINT fencing_open");
    await client.query("ALTER TABLE ai_generation_requests DROP CONSTRAINT native_qa_external_producer_closed");
    try {
      const taskId = require("node:crypto").randomUUID();
      const promptOne = "a".repeat(64);
      const promptTwo = "b".repeat(64);
      await client.query(
        "INSERT INTO native_qa_task_prompt_revisions(task_id,project_id,revision,digest,investigation_objective,target_application,authored_by,reviewed_by,reviewed_at) VALUES ($1,$2,1,$3,'Fencing objective','https://example.invalid',$4,$4,now()),($1,$2,2,$5,'Fencing objective v2','https://example.invalid',$4,$4,now())",
        [taskId, project, promptOne, user, promptTwo]
      );
      await client.query(externalInsertSql("external_qa_work", true, "'DRAFT',0,1", taskId), [project, user, promptOne]);
      await client.query("UPDATE ai_generation_requests SET external_work_state='READY',external_work_revision=1 WHERE id=$1", [taskId]);
      await client.query("UPDATE ai_generation_requests SET external_work_state='ASSIGNED',external_work_revision=2 WHERE id=$1", [taskId]);

      const assignment = (await client.query(
        "INSERT INTO native_qa_assignments(task_id,project_id,installation_id,grant_id,prompt_revision,prompt_digest,assigned_by) VALUES ($1,$2,$3,$4,1,$5,$6) RETURNING id,state",
        [taskId, project, installation, grant, promptOne, user]
      )).rows[0];
      assert.equal(assignment.state, "assigned");

      const reject = async (label, operation, sqlstate, constraints) => {
        await client.query("SAVEPOINT fencing_probe");
        let failure;
        try { await operation(); } catch (error) { failure = error; }
        await client.query("ROLLBACK TO SAVEPOINT fencing_probe");
        await client.query("RELEASE SAVEPOINT fencing_probe");
        assert.equal(failure?.code, sqlstate, label + " must be refused: " + (failure?.message || "succeeded"));
        if (constraints) {
          assert.ok(constraints.includes(failure?.constraint),
            label + " failed for an unrelated constraint: " + failure?.constraint);
        }
      };

      await reject("assignment pinning a different prompt than the task", () => client.query(
        "INSERT INTO native_qa_assignments(task_id,project_id,installation_id,grant_id,prompt_revision,prompt_digest) VALUES ($1,$2,$3,$4,2,$5)",
        [taskId, project, installation, grant, promptTwo]), "23514", ["native_qa_assignments_prompt_mismatch"]);

      const attempt = (await client.query(
        "INSERT INTO native_qa_attempts(task_id,assignment_id,installation_id,lease_hash,state,prompt_revision,prompt_digest,expected_task_revision,lease_expires_at) VALUES ($1,$2,$3,$4,'claimed',1,$5,2,now()+interval '5 minutes') RETURNING id,fence,state",
        [taskId, assignment.id, installation, "d".repeat(64), promptOne]
      )).rows[0];
      assert.equal(Number(attempt.fence), 1);
      assert.equal(attempt.state, "claimed");

      await reject("second active attempt on the same task", () => client.query(
        "INSERT INTO native_qa_attempts(task_id,assignment_id,installation_id,lease_hash,state,prompt_revision,prompt_digest,expected_task_revision,lease_expires_at) VALUES ($1,$2,$3,$4,'claimed',1,$5,2,now()+interval '5 minutes')",
        [taskId, assignment.id, installation, "e".repeat(64), promptOne]), "23505");

      await reject("claim against a stale task revision", () => client.query(
        "INSERT INTO native_qa_attempts(task_id,assignment_id,installation_id,lease_hash,state,prompt_revision,prompt_digest,expected_task_revision,lease_expires_at) VALUES ($1,$2,$3,$4,'claimed',1,$5,1,now()+interval '5 minutes')",
        [taskId, assignment.id, installation, "f".repeat(64), promptOne]), "23514", ["native_qa_attempts_task_stale"]);

      await reject("attempt substituting a different prompt revision", () => client.query(
        "INSERT INTO native_qa_attempts(task_id,assignment_id,installation_id,lease_hash,state,prompt_revision,prompt_digest,expected_task_revision,lease_expires_at) VALUES ($1,$2,$3,$4,'claimed',2,$5,2,now()+interval '5 minutes')",
        [taskId, assignment.id, installation, "1".repeat(64), promptTwo]), "23514", ["native_qa_attempts_prompt_mismatch"]);

      await reject("manual finalization while an executor attempt is active", () => client.query(
        "UPDATE ai_generation_requests SET external_work_state='REPORTED',external_work_revision=3 WHERE id=$1", [taskId]),
        "23514", ["native_qa_external_manual_blocked"]);

      // Exercise both primary transition boundaries in the existing rollback-only
      // Gate A fixture. The same probes on the V178 predecessor establish that
      // the otherwise valid elapsed writes reached and passed the old guards.
      const snapshotPrimary = async () => ({
        task: (await client.query("SELECT to_jsonb(t) AS row FROM ai_generation_requests t WHERE id=$1", [taskId])).rows,
        attempts: (await client.query("SELECT to_jsonb(a) AS row FROM native_qa_attempts a WHERE task_id=$1 ORDER BY fence", [taskId])).rows,
        receipts: (await client.query("SELECT to_jsonb(r) AS row FROM native_qa_execution_receipts r WHERE project_id=$1 ORDER BY command,request_key", [project])).rows,
      });
      for (const state of ["claimed", "in_progress"]) {
        await client.query("SAVEPOINT primary_lease");
        try {
          await client.query("UPDATE ai_generation_requests SET external_work_state='CLAIMED',external_work_revision=3 WHERE id=$1", [taskId]);
          const revision = state === "claimed" ? 4 : 5;
          if (state === "in_progress") {
            await client.query("UPDATE native_qa_attempts SET state='in_progress' WHERE id=$1", [attempt.id]);
            await client.query("UPDATE ai_generation_requests SET external_work_state='IN_PROGRESS',external_work_revision=4 WHERE id=$1", [taskId]);
          }
          const reportAttempt = () => client.query("UPDATE native_qa_attempts SET state='reported',ended_at=clock_timestamp(),end_reason='synthetic primary report' WHERE id=$1", [attempt.id]);
          const reportTask = () => client.query("UPDATE ai_generation_requests SET external_work_state='REPORTED',external_work_revision=$2 WHERE id=$1", [taskId, revision]);
          const live = await snapshotPrimary();
          // Positive structural neighbors: both write orderings with a live lease.
          // This does not claim the future command protocol or its atomicity.
          for (const order of [[reportAttempt, reportTask], [reportTask, reportAttempt]]) {
            await client.query("SAVEPOINT primary_live");
            try {
              for (const action of order) assert.equal((await action()).rowCount, 1);
              const result = await snapshotPrimary();
              assert.equal(result.task[0].row.external_work_state, "REPORTED");
              assert.equal(Number(result.task[0].row.external_work_revision), revision);
              assert.equal(result.attempts.length, 1);
              assert.equal(result.attempts[0].row.state, "reported");
              assert.deepEqual(result.receipts, live.receipts);
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT primary_live");
              await client.query("RELEASE SAVEPOINT primary_live");
            }
            assert.deepEqual(await snapshotPrimary(), live);
          }
          // An attempt can be structurally reported while its lease is live
          // without proving that task finalization occurred. If the task is
          // still active at expiry, a later primary transition is not recovery.
          // Use the DB clock and a bounded server wait, not JS timer ordering.
          await client.query("SAVEPOINT primary_reported");
          try {
            await client.query("UPDATE native_qa_attempts SET lease_expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1", [attempt.id]);
            assert.equal((await reportAttempt()).rowCount, 1);
            await client.query("SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (lease_expires_at-clock_timestamp())))::double precision) FROM native_qa_attempts WHERE id=$1", [attempt.id]);
            assert.equal((await client.query("SELECT lease_expires_at <= clock_timestamp() AS elapsed FROM native_qa_attempts WHERE id=$1", [attempt.id])).rows[0].elapsed, true);
            const late = await snapshotPrimary();
            if (historicalFixture === null) {
              await reject("late task primary after attempt reported", reportTask, "23514", ["native_qa_external_report_lease_expired"]);
              assert.deepEqual(await snapshotPrimary(), late);
            } else {
              assert.equal((await reportTask()).rowCount, 1, "predecessor admitted late task primary after attempt reported");
            }
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT primary_reported");
            await client.query("RELEASE SAVEPOINT primary_reported");
          }
          assert.deepEqual(await snapshotPrimary(), live);

          // A terminalized attempt cannot regain authority, irrespective of
          // whether the task has separately reconciled the terminal disposition.
          for (const terminal of ["expired", "cancelled", "superseded"]) {
            await client.query("SAVEPOINT primary_terminal");
            try {
              assert.equal((await client.query("UPDATE native_qa_attempts SET state=$2,ended_at=clock_timestamp(),end_reason='synthetic terminal disposition' WHERE id=$1", [attempt.id,terminal])).rowCount, 1);
              const terminalRows = await snapshotPrimary();
              await reject(terminal + " attempt reporting", reportAttempt, "23514", ["native_qa_attempts_terminal"]);
              await reject(terminal + " attempt task reporting", reportTask, "23514", ["native_qa_external_report_requires_attempt"]);
              assert.deepEqual(await snapshotPrimary(), terminalRows);
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT primary_terminal");
              await client.query("RELEASE SAVEPOINT primary_terminal");
            }
            assert.deepEqual(await snapshotPrimary(), live);
          }

          // Force the still-live OLD lease to a positive but already elapsed
          // value, then observe expiration against the actual database clock.
          await client.query("UPDATE native_qa_attempts SET lease_expires_at=claimed_at+interval '1 microsecond' WHERE id=$1", [attempt.id]);
          assert.equal((await client.query("SELECT lease_expires_at <= clock_timestamp() AS elapsed FROM native_qa_attempts WHERE id=$1", [attempt.id])).rows[0].elapsed, true);
          const elapsed = await snapshotPrimary();
          for (const [label, action, constraint] of [
            ["elapsed " + state + " attempt primary report", reportAttempt, "native_qa_attempts_lease_expired"],
            ["elapsed " + state + " task primary report", reportTask, "native_qa_external_report_lease_expired"],
          ]) {
            if (historicalFixture === null) {
              await reject(label, action, "23514", [constraint]);
            } else {
              await client.query("SAVEPOINT primary_predecessor");
              try {
                assert.equal((await action()).rowCount, 1, label + " must reproduce the predecessor admission");
              } finally {
                await client.query("ROLLBACK TO SAVEPOINT primary_predecessor");
                await client.query("RELEASE SAVEPOINT primary_predecessor");
              }
            }
            assert.deepEqual(await snapshotPrimary(), elapsed, label + " must preserve the exact task/attempt/receipt population");
          }
          // A failed second statement must not leave a first statement's effect
          // behind. Stage an unrelated receipt inside the same savepoint then
          // exercise actual SQL rollback on the refused primary transition.
          if (historicalFixture === null) {
            await client.query("SAVEPOINT primary_atomic");
            try {
              await client.query("INSERT INTO native_qa_execution_receipts(project_id,command,request_key,request_digest,attempt_id,assignment_id,receipt) VALUES ($1,'report','staged-primary-probe',$2,$3,$4,'{}'::jsonb)", [project,"7".repeat(64),attempt.id,assignment.id]);
              await assert.rejects(reportAttempt, { code: "23514", constraint: "native_qa_attempts_lease_expired" });
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT primary_atomic");
              await client.query("RELEASE SAVEPOINT primary_atomic");
            }
            assert.deepEqual(await snapshotPrimary(), elapsed);
          }
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT primary_lease");
          await client.query("RELEASE SAVEPOINT primary_lease");
        }
      }
      console.log(historicalFixture === null
        ? "V180 primary lease: both elapsed active states refused at both native boundaries; live orderings and exact rollback verified."
        : "V178 primary lease predecessor: both elapsed active states admitted at both native boundaries (rollback-only discrimination).");

      // An elapsed lease cannot renew authority. The lease must stay positive
      // relative to claimed_at, so shorten it and let real time pass rather
      // than writing a negative lease.
      await client.query("UPDATE native_qa_attempts SET lease_expires_at=claimed_at+interval '1 second' WHERE id=$1", [attempt.id]);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await reject("expired attempt renewing to in_progress", () => client.query(
        "UPDATE native_qa_attempts SET state='in_progress' WHERE id=$1", [attempt.id]),
        "23514", ["native_qa_attempts_lease_expired"]);

      // Terminal attempts are immutable.
      await client.query("UPDATE native_qa_attempts SET state='expired',ended_at=now(),end_reason='lease elapsed' WHERE id=$1", [attempt.id]);
      await reject("expired attempt reporting again", () => client.query(
        "UPDATE native_qa_attempts SET state='reported' WHERE id=$1", [attempt.id]),
        "23514", ["native_qa_attempts_terminal"]);

      // Idempotency receipts are unique per (project, command, request key).
      await client.query(
        "INSERT INTO native_qa_execution_receipts(project_id,command,request_key,request_digest,attempt_id,assignment_id,receipt) VALUES ($1,'claim','key-1',$2,$3,$4,'{}'::jsonb)",
        [project, "2".repeat(64), attempt.id, assignment.id]
      );
      await reject("duplicate receipt request key", () => client.query(
        "INSERT INTO native_qa_execution_receipts(project_id,command,request_key,request_digest,attempt_id,assignment_id,receipt) VALUES ($1,'claim','key-1',$2,$3,$4,'{}'::jsonb)",
        [project, "3".repeat(64), attempt.id, assignment.id]), "23505");
      await reject("receipt mutation", () => client.query(
        "UPDATE native_qa_execution_receipts SET receipt='{\"x\":1}'::jsonb WHERE project_id=$1 AND command='claim' AND request_key='key-1'", [project]),
        "23514", ["native_qa_execution_receipts_immutable"]);

      // Scope integrity is independent of command-time authority. These are
      // rollback-only rows in the existing disposable Gate A fixture, never
      // an authorized executor report or a target-side effect.
      const otherProject = (await client.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'FNC2','Fencing neighboring project') RETURNING id", [org]
      )).rows[0].id;
      await client.query("UPDATE native_qa_assignments SET state='expired',closed_at=now(),close_reason='fixture prior attempt expired' WHERE id=$1", [assignment.id]);
      const successor = (await client.query(
        "INSERT INTO native_qa_assignments(task_id,project_id,installation_id,grant_id,prompt_revision,prompt_digest,assigned_by) VALUES ($1,$2,$3,$4,1,$5,$6) RETURNING id",
        [taskId, project, installation, grant, promptOne, user]
      )).rows[0].id;
      assert.notEqual(successor, assignment.id);

      const insertReceipt = (projectId, command, requestKey, attemptId, assignmentId) => client.query(
        "INSERT INTO native_qa_execution_receipts(project_id,command,request_key,request_digest,attempt_id,assignment_id,receipt) VALUES ($1,$2,$3,$4,$5,$6,'{}'::jsonb)",
        [projectId, command, requestKey, "4".repeat(64), attemptId, assignmentId]
      );
      // Each supplied FK is individually valid; the combined scope is not.
      for (const [label, receiptProject, attemptId, assignmentId] of [
        ["foreign project with both valid references", otherProject, attempt.id, assignment.id],
        ["foreign project with assignment only", otherProject, null, assignment.id],
        ["foreign project with attempt only", otherProject, attempt.id, null],
        ["same project with different valid assignment", project, attempt.id, successor]
      ]) {
        if (historicalFixture === "invalid") {
          // Failing-first control: each mismatch really was accepted by V178.
          assert.equal((await insertReceipt(receiptProject, "claim", label, attemptId, assignmentId)).rowCount, 1, label);
        } else if (historicalFixture === null) {
          await reject(label, () => insertReceipt(receiptProject, "claim", label, attemptId, assignmentId),
            "23514", ["native_qa_execution_receipts_reference_scope"]);
        }
      }

      // Preserve the existing nullable shapes; this constraint only validates
      // structural references and is not permission for a particular command.
      await insertReceipt(project, "reassign", "assignment-only", null, successor);
      await insertReceipt(project, "progress", "attempt-only", attempt.id, null);
      await insertReceipt(project, "cancel", "unbound", null, null);
      // Revocation does not erase or invalidate the structural identity of an
      // already recorded historical receipt. It must still deny new authority
      // at the command boundary, which is not implemented by this migration.
      await client.query("UPDATE agent_installation_project_grants SET revoked_at=clock_timestamp() WHERE id=$1", [grant]);
      if (historicalFixture !== null) {
        const rows = (await client.query(
          "SELECT project_id::text AS project, request_key, attempt_id::text AS attempt, assignment_id::text AS assignment FROM native_qa_execution_receipts WHERE project_id IN ($1,$2) ORDER BY request_key",
          [project, otherProject]
        )).rows;
        const expected = [
          { project, request_key: "assignment-only", attempt: null, assignment: successor },
          { project, request_key: "attempt-only", attempt: attempt.id, assignment: null },
          { project, request_key: "key-1", attempt: attempt.id, assignment: assignment.id },
          { project, request_key: "unbound", attempt: null, assignment: null }
        ];
        if (historicalFixture === "invalid") expected.push(
          { project: otherProject, request_key: "foreign project with both valid references", attempt: attempt.id, assignment: assignment.id },
          { project: otherProject, request_key: "foreign project with assignment only", attempt: null, assignment: assignment.id },
          { project: otherProject, request_key: "foreign project with attempt only", attempt: attempt.id, assignment: null },
          { project, request_key: "same project with different valid assignment", attempt: attempt.id, assignment: successor }
        );
        assert.equal(rows.length, expected.length, "complete predecessor receipt population");
        assert.deepEqual(rows.sort((a,b) => a.request_key.localeCompare(b.request_key)),
          expected.sort((a,b) => a.request_key.localeCompare(b.request_key)));
        // Flush deferred FKs before altering the fixture table. The original
        // predicate is restored as NOT VALID solely to retain the deliberately
        // seeded historical external task. It still refuses every new external
        // insert/update; no application is connected to this throwaway DB.
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await client.query("ALTER TABLE ai_generation_requests ADD CONSTRAINT native_qa_external_producer_closed CHECK (task_kind<>'external_qa_work') NOT VALID");
        const restored = (await client.query(
          "SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='ai_generation_requests'::regclass AND conname='native_qa_external_producer_closed'"
        )).rows[0];
        assert.equal(restored.definition.replace(/ NOT VALID$/, ""), originalProducerGuard.definition);
        assert.equal(restored.convalidated, false);
        await reject("restored producer guard refuses a new external task", () =>
          client.query(externalInsertSql("external_qa_work", true), [project, user, promptOne]),
          "23514", ["native_qa_external_producer_closed"]);
        retained = true;
        return rows.length;
      }
      const receiptRows = (await client.query(
        "SELECT project_id::text AS project, request_key, attempt_id::text AS attempt, assignment_id::text AS assignment, native_qa_execution_receipt_scope_matches(project_id,attempt_id,assignment_id) AS scope_matches FROM native_qa_execution_receipts WHERE project_id IN ($1,$2) ORDER BY request_key",
        [project, otherProject]
      )).rows;
      assert.equal(receiptRows.length, 4, "all and only the four structurally valid fixture receipts must remain");
      assert.deepEqual(receiptRows, [
        { project, request_key: "assignment-only", attempt: null, assignment: successor, scope_matches: true },
        { project, request_key: "attempt-only", attempt: attempt.id, assignment: null, scope_matches: true },
        { project, request_key: "key-1", attempt: attempt.id, assignment: assignment.id, scope_matches: true },
        { project, request_key: "unbound", attempt: null, assignment: null, scope_matches: true }
      ]);
      console.log("Native execution receipt scope: 4 mismatched populations refused; 4 exact structurally valid historical rows retained after grant revocation.");

      // V173 makes each grant row an authority generation; V175 must use that
      // exact row, not whichever grant happens to be live for the installation.
      // Keep this probe after the historical-fixture return: it tests current
      // native schema only, without changing the existing V178 upgrade inventory.
      const grantSnapshot = async () => (await client.query(
        "SELECT to_jsonb(g) AS row FROM agent_installation_project_grants g WHERE installation_id=$1 AND project_id=$2 ORDER BY generation",
        [installation, project]
      )).rows;
      const assignmentSnapshot = async () => (await client.query(
        "SELECT to_jsonb(a) AS row FROM native_qa_assignments a WHERE task_id=$1 ORDER BY id", [taskId]
      )).rows;
      const revokedGrants = await grantSnapshot();
      assert.equal(revokedGrants.length, 1);
      const originalGrant = revokedGrants[0].row;
      assert.equal(originalGrant.id, grant);
      assert.equal(Number(originalGrant.generation), 1);
      assert.ok(originalGrant.revoked_at, "original grant must be durably revoked");
      const beforeRegrant = await snapshotPrimary();
      const beforeAssignments = await assignmentSnapshot();
      for (const [label, expression, constraint] of [
        ["revoked grant resurrection", "revoked_at=NULL", "agent_installation_grants_revoked_immutable"],
        ["grant capability rewrite", "capabilities=ARRAY['task.claim.assigned']", "agent_installation_grants_authority_immutable"],
        ["grant expiry rewrite", "expires_at=clock_timestamp()+interval '1 hour'", "agent_installation_grants_authority_immutable"],
        ["grant generation rewrite", "generation=generation+1", "agent_installation_grants_authority_immutable"],
      ]) {
        await reject(label, () => client.query(
          "UPDATE agent_installation_project_grants SET " + expression + " WHERE id=$1", [grant]),
          "23514", [constraint]);
        assert.deepEqual(await grantSnapshot(), revokedGrants);
        assert.deepEqual(await snapshotPrimary(), beforeRegrant);
        assert.deepEqual(await assignmentSnapshot(), beforeAssignments);
      }

      const regrant = (await client.query(
        "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities) VALUES ($1,$2,$3) RETURNING id,generation",
        [installation, project, originalGrant.capabilities]
      )).rows[0];
      assert.notEqual(regrant.id, grant);
      assert.equal(Number(regrant.generation), 2);
      const afterRegrant = await grantSnapshot();
      assert.equal(afterRegrant.length, 2);
      assert.deepEqual(afterRegrant[0], revokedGrants[0], "regrant must retain the exact revoked row");
      assert.equal(afterRegrant[1].row.id, regrant.id);
      assert.deepEqual(afterRegrant[1].row.capabilities, originalGrant.capabilities);
      assert.equal(afterRegrant[1].row.revoked_at, null);
      await reject("second unrevoked grant for the same installation/project", () => client.query(
        "INSERT INTO agent_installation_project_grants(installation_id,project_id,capabilities) VALUES ($1,$2,$3)",
        [installation, project, originalGrant.capabilities]), "23505", ["agent_installation_project_grants_active_unique"]);
      assert.deepEqual(await grantSnapshot(), afterRegrant);

      const claimAssignment = (assignmentId, leaseHash) => client.query(
        "INSERT INTO native_qa_attempts(task_id,assignment_id,installation_id,lease_hash,state,prompt_revision,prompt_digest,expected_task_revision,lease_expires_at) VALUES ($1,$2,$3,$4,'claimed',1,$5,2,now()+interval '5 minutes') RETURNING id,fence,state,assignment_id",
        [taskId, assignmentId, installation, leaseHash, promptOne]
      );
      // The prior successor is still current and the task/prompt/lease inputs
      // are otherwise valid. The only failing authority is its revoked grant.
      await reject("regrant cannot revive a previously assigned claim",
        () => claimAssignment(successor, "8".repeat(64)), "23514", ["native_qa_attempts_grant_live"]);
      assert.deepEqual(await snapshotPrimary(), beforeRegrant);
      assert.deepEqual(await assignmentSnapshot(), beforeAssignments);
      assert.deepEqual(await grantSnapshot(), afterRegrant);

      assert.equal((await client.query(
        "UPDATE native_qa_assignments SET state='superseded',closed_at=clock_timestamp(),close_reason='fixture regrant' WHERE id=$1",
        [successor]
      )).rowCount, 1);
      const assignGrant = (grantId) => client.query(
        "INSERT INTO native_qa_assignments(task_id,project_id,installation_id,grant_id,prompt_revision,prompt_digest,assigned_by) VALUES ($1,$2,$3,$4,1,$5,$6) RETURNING id,grant_id,state",
        [taskId, project, installation, grantId, promptOne, user]
      );
      const afterSupersession = await assignmentSnapshot();
      await reject("new assignment cannot reuse a revoked grant", () => assignGrant(grant),
        "23514", ["native_qa_assignments_grant_live"]);
      assert.deepEqual(await assignmentSnapshot(), afterSupersession);
      assert.deepEqual(await snapshotPrimary(), beforeRegrant);

      // Positive structural neighbor: only an explicitly new assignment can
      // consume the new grant. Direct fixture SQL is not a command receipt or
      // proof of permission to act on an external application.
      const newAssignment = (await assignGrant(regrant.id)).rows[0];
      assert.notEqual(newAssignment.id, successor);
      assert.equal(newAssignment.grant_id, regrant.id);
      assert.equal(newAssignment.state, "assigned");
      const newAttempt = (await claimAssignment(newAssignment.id, "9".repeat(64))).rows[0];
      assert.equal(newAttempt.assignment_id, newAssignment.id);
      assert.equal(Number(newAttempt.fence), 2);
      assert.equal(newAttempt.state, "claimed");
      const final = await snapshotPrimary();
      assert.deepEqual(final.task, beforeRegrant.task);
      assert.equal(final.attempts.length, 2);
      assert.deepEqual(final.attempts[0], beforeRegrant.attempts[0]);
      assert.equal(final.attempts[1].row.id, newAttempt.id);
      assert.deepEqual(final.receipts, beforeRegrant.receipts, "historical receipt population must not be rewritten");
      const allAssignments = await assignmentSnapshot();
      assert.equal(allAssignments.length, 3);
      for (const oldAssignment of allAssignments.filter(a => a.row.id !== newAssignment.id)) {
        assert.equal(oldAssignment.row.grant_id, grant);
      }
      assert.deepEqual(await grantSnapshot(), afterRegrant);
      console.log("V173/V175 grant generation: 4 authority rewrites refused; duplicate live grant refused; old claim and old assignment refused after regrant; distinct successor assignment/fence and exact historical receipts retained.");


      console.log("Assignment/fencing: server fence 1, competing authority refused, stale revision refused, prompt substitution refused, active-attempt manual finalization blocked, expired/terminal attempts cannot regain authority, duplicate receipt refused.");
    } finally {
      if (!retained) {
        await client.query("ROLLBACK TO SAVEPOINT fencing_open");
        await client.query("RELEASE SAVEPOINT fencing_open");
      }
    }
  } finally {
    await client.query(retained ? "COMMIT" : "ROLLBACK");
  }
}


// Use the existing disposable upgrade path for both historical migration
// controls. Never undo a migration or manipulate the normal CI database ledger.
async function withDisposableUpgrade(admin, migrationFiles, predecessor, work) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/tesbo_ci" && !url.search && !url.hash,
    "Populated upgrade requires the dedicated loopback CI database");
  const { randomUUID } = require("node:crypto");
  const { spawnSync } = require("node:child_process");
  const database = "tesbo_ci_upgrade_" + randomUUID().replaceAll("-", "");
  const directory = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "tesbo-pre-upgrade-"));
  let created = false;
  let upgrade;
  const peers = [];
  const fullDirectory = path.resolve("migrations");
  const priorFiles = migrationFiles.filter(name => Number(name.match(/^V(\d+)_/)[1]) <= predecessor);
  assert.equal(priorFiles.length, predecessor, "Expected the exact predecessor migration sequence");
  try {
    for (const name of priorFiles) fs.copyFileSync(path.join(fullDirectory, name), path.join(directory, name));
    await admin.query('CREATE DATABASE "' + database + '"');
    created = true;
    url.pathname = "/" + database;
    const migrate = (migrationDir, expectedFailure = null) => {
      const env = { ...process.env, DATABASE_URL: url.toString(), MIGRATIONS_DIR: migrationDir };
      const result = spawnSync(process.execPath, [path.resolve("dist/database/migrate.js")],
        { env, encoding: "utf8", timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
      if (result.error) throw result.error;
      if (expectedFailure) {
        assert.notEqual(result.status, 0, "incompatible historical data must stop the real migrator");
        assert.match(result.stderr, expectedFailure);
      } else {
        assert.equal(result.status, 0, "migration CLI failed: " + result.stderr);
      }
      return result.stdout;
    };
    migrate(directory);
    upgrade = new Client({ connectionString: url.toString() });
    await upgrade.connect();
    const ledger = async () => (await upgrade.query("SELECT version, filename, checksum FROM schema_migrations ORDER BY version")).rows;
    const connectPeer = async () => {
      const peer = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
      peers.push(peer);
      await peer.connect();
      await peer.query("SET statement_timeout = '20s'");
      await peer.query("SET lock_timeout = '15s'");
      return peer;
    };
    return await work({ upgrade, ledger, migrate, fullDirectory, connectPeer });
  } finally {
    try {
      await Promise.all(peers.map(peer => peer.end()));
      if (upgrade) await upgrade.end();
      if (created) await admin.query('DROP DATABASE "' + database + '"');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

// Reproduce the populated V167 task-kind upgrade with the same exact controls.
async function verifyPopulatedTaskKindUpgrade(admin, migrationFiles) {
  const { randomUUID } = require("node:crypto");
  const expected = new Map([
    ["openai", "legacy_generation_review"],
    ["anthropic", "legacy_generation_review"],
    ["zyra_chat", "legacy_generation_review"],
    ["zyra_archive_sweep", "legacy_generation_review"],
    ["legacy", "legacy_generation_review"],
    ["external_proposal", "governed_proposal"],
    ["external_requirement_proposal", "governed_proposal"],
    ["external_document_proposal", "governed_proposal"]
  ]);
  await withDisposableUpgrade(admin, migrationFiles, 167, async ({ upgrade, ledger, migrate, fullDirectory }) => {
    const beforeLedger = await ledger();
    assert.equal(beforeLedger.length, 167);
    const suffix = randomUUID();
    const user = (await upgrade.query("INSERT INTO users(email,name) VALUES ($1,'Historical task QA') RETURNING id", ["historical-" + suffix + "@tesbo.invalid"])).rows[0].id;
    const org = (await upgrade.query("INSERT INTO organizations(name,slug) VALUES ('Historical task QA',$1) RETURNING id", ["historical-" + suffix])).rows[0].id;
    const project = (await upgrade.query("INSERT INTO projects(organization_id,key,name) VALUES ($1,'HTQA','Historical task QA') RETURNING id", [org])).rows[0].id;
    for (const [provider, kind] of expected) {
      const governed = kind === "governed_proposal";
      await upgrade.query(
        "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status,generated_payload,generated_count,proposal_request_key,proposal_request_digest,proposal_provenance,save_events) VALUES ($1,$2,$3,$4,$5,$6::jsonb,1,$7,$8,$9::jsonb,$10::jsonb)",
        [project, provider === "zyra_archive_sweep" ? null : user, provider,
          "Historical " + provider, governed ? "done" : "in_review",
          JSON.stringify([{ title: "Retained " + provider }]),
          governed ? "historical-" + provider : null, governed ? "a".repeat(64) : null,
          governed ? JSON.stringify({ principalKey: "synthetic:" + user, issuerId: user }) : null,
          governed ? JSON.stringify([{ decisionKey: "synthetic-" + provider, proposalRevision: "b".repeat(64) }]) : "[]"]
      );
    }
    const retained = async () => (await upgrade.query(
      "SELECT to_jsonb(r) AS row, testcase_proposal_review_snapshot(r.id) AS snapshot FROM ai_generation_requests r WHERE r.project_id=$1 ORDER BY r.id",
      [project]
    )).rows;
    const before = await retained();
    assert.equal(before.length, expected.size);
    assert.ok(before.every(x => !Object.hasOwn(x.row, "task_kind") && x.snapshot !== null));

    // An unexpected reserved historical lane must fail the transaction, not
    // quietly acquire a new ownership classification or migration receipt.
    const bad = (await upgrade.query(
      "INSERT INTO ai_generation_requests(project_id,requested_by,provider,user_story,task_status) VALUES ($1,$2,'external_qa_work','Invalid historical reserved lane','in_review') RETURNING id",
      [project, user]
    )).rows[0].id;
    migrate(fullDirectory, /native_qa_external_producer_closed/);
    assert.deepEqual(await ledger(), beforeLedger, "failed upgrade must not advance migration ledger");
    assert.equal((await upgrade.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_generation_requests' AND column_name='task_kind'")).rowCount, 0);
    assert.equal((await upgrade.query("SELECT to_regprocedure('native_qa_task_kind_for_provider(text)') AS function")).rows[0].function, null);
    assert.equal((await upgrade.query("SELECT id FROM ai_generation_requests WHERE id=$1", [bad])).rowCount, 1);
    await upgrade.query("DELETE FROM ai_generation_requests WHERE id=$1", [bad]);
    assert.deepEqual(await retained(), before, "failure must preserve all valid historical rows and snapshots");

    migrate(fullDirectory);
    const afterLedger = await ledger();
    assert.equal(afterLedger.length, migrationFiles.length);
    assert.deepEqual(afterLedger.slice(0, 167), beforeLedger);
    const after = await retained();
    assert.equal(after.length, before.length);
    for (let i = 0; i < after.length; i++) {
      const {
        task_kind, external_work_state, external_work_revision,
        external_prompt_revision, external_prompt_digest, ...original
      } = after[i].row;
      assert.equal(task_kind, expected.get(original.provider));
      // V170 adds the external-work columns as NULL for every historical row.
      assert.equal(external_work_state, null);
      assert.equal(external_work_revision, null);
      assert.equal(external_prompt_revision, null);
      assert.equal(external_prompt_digest, null);
      // V186 must preserve inherited project defaults for every pre-existing task.
      assert.deepEqual(original, { ...before[i].row, explicit_count: false }, "upgrade changed historical row " + original.id);
      assert.deepEqual(after[i].snapshot, before[i].snapshot, "upgrade changed review basis " + original.id);
    }
    assert.match(migrate(fullDirectory), /Database schema is up to date/);
    assert.deepEqual(await ledger(), afterLedger);
    assert.deepEqual(await retained(), after);
    console.log("Populated native task upgrade: 8 historical rows, original IDs/sequence/payloads/receipts/snapshots preserved, reserved history rejected atomically, second migration idempotent.");
  });
}

// V179 audit must reject committed predecessor history, not merely new
// inserts. Exercise the actual migration and its production transaction
// wrapper, then the real CLI, against separate populated V178 databases.
// No immutable receipt is removed or rewritten to make the migration pass.
async function verifyPopulatedReceiptUpgrade(admin, migrationFiles) {
  const filename = "V179_native_qa_execution_receipt_scope.sql";
  assert.ok(migrationFiles.includes(filename));
  const migrationPath = path.resolve("migrations", filename);
  const checksum = require("node:crypto").createHash("sha256").update(fs.readFileSync(migrationPath)).digest("hex");
  const { applyMigration } = require("../../dist/database/migrate.js");
  const migration = { version: 179, name: filename.slice(5,-4), filename, path: migrationPath, checksum };
  for (const kind of ["invalid", "valid", "writer-first", "migration-first"]) {
    await withDisposableUpgrade(admin, migrationFiles, 178, async ({ upgrade, ledger, migrate, fullDirectory, connectPeer }) => {
      const beforeLedger = await ledger();
      assert.equal(beforeLedger.length, 178);
      const count = await verifyAssignmentFencing(upgrade, kind === "invalid" ? "invalid" : "valid");
      assert.equal(count, kind === "invalid" ? 8 : 4);
      const retained = async () => (await upgrade.query(
        "SELECT to_jsonb(r) AS row FROM native_qa_execution_receipts r ORDER BY r.project_id,r.command,r.request_key"
      )).rows;
      const scopeObjects = async () => (await upgrade.query(
        "SELECT to_regprocedure('native_qa_execution_receipt_scope_matches(uuid,uuid,uuid)')::text AS predicate, to_regprocedure('assert_native_qa_execution_receipt_scope()')::text AS guard, (SELECT count(*)::int FROM pg_trigger WHERE tgrelid='native_qa_execution_receipts'::regclass AND tgname='native_qa_execution_receipts_assert_scope' AND NOT tgisinternal) AS triggers"
      )).rows[0];
      const before = await retained();
      assert.equal(before.length, count, "all committed predecessor receipts must be present");
      const absent = { predicate: null, guard: null, triggers: 0 };
      assert.deepEqual(await scopeObjects(), absent);
      if (kind === "invalid") {
        // The CLI prints only the message; the exported production migration
        // wrapper gives the actual SQLSTATE and named constraint as well.
        await assert.rejects(() => applyMigration(upgrade, migration), {
          code: "23514", constraint: "native_qa_execution_receipts_reference_scope"
        });
        assert.deepEqual(await ledger(), beforeLedger, "failed migration must leave ledger untouched");
        assert.deepEqual(await retained(), before, "failed migration must preserve the full immutable population");
        assert.deepEqual(await scopeObjects(), absent, "failed migration must roll back every new scope object");
        migrate(fullDirectory, /Existing native execution receipt has inconsistent reference scope/);
        assert.deepEqual(await ledger(), beforeLedger);
        assert.deepEqual(await retained(), before);
        assert.deepEqual(await scopeObjects(), absent);
        console.log("Populated V178 receipt upgrade: four previously admitted mismatches plus four valid receipts retained exactly; V179 refused by 23514/named constraint and real CLI; ledger and scope objects unchanged.");
      } else if (kind === "valid") {
        migrate(fullDirectory);
        const afterLedger = await ledger();
        assert.deepEqual(afterLedger.slice(0,178), beforeLedger);
        assert.deepEqual(afterLedger.find(row => row.version === 179), { version: 179, filename, checksum });
        const installed = await scopeObjects();
        assert.ok(installed.predicate && installed.guard);
        assert.equal(installed.triggers, 1);
        assert.deepEqual(await retained(), before, "successful migration must preserve all valid historical receipt fields");
        assert.equal((await upgrade.query("SELECT count(*)::int AS count FROM native_qa_execution_receipts WHERE native_qa_execution_receipt_scope_matches(project_id,attempt_id,assignment_id)")).rows[0].count, count);
        assert.match(migrate(fullDirectory), /Database schema is up to date/);
        assert.deepEqual(await ledger(), afterLedger);
        assert.deepEqual(await retained(), before);
        console.log("Populated V178 receipt upgrade: four valid committed historical receipts preserved by V179 and idempotent second migration.");
      } else {
        await verifyReceiptUpgradeInterleaving({ upgrade, ledger, retained, scopeObjects, before, beforeLedger,
          absent, connectPeer, migration, applyMigration, kind });
      }
    });
  }
}

// Exercise the real migration transaction with competing sessions. The observer
// proves relation-specific lock waits, not a guessed ordering based on sleeps.
// All connections are to the same separately allocated predecessor CI database.
async function verifyReceiptUpgradeInterleaving({ upgrade, ledger, retained, scopeObjects, before,
  beforeLedger, absent, connectPeer, migration, applyMigration, kind }) {
  const writer = await connectPeer();
  const migrator = await connectPeer();
  const prior = before.find(entry => entry.row.request_key === "key-1")?.row;
  assert.ok(prior?.attempt_id && prior?.assignment_id);
  const neighbors = (await upgrade.query("SELECT id FROM projects WHERE key='FNC2'")).rows;
  assert.equal(neighbors.length, 1);
  const otherProject = neighbors[0].id;
  assert.notEqual(otherProject, prior.project_id);
  const pid = async client => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const writerPid = await pid(writer), migratorPid = await pid(migrator), observerPid = await pid(upgrade);
  assert.equal(new Set([writerPid, migratorPid, observerPid]).size, 3);
  const receiptTable = "native_qa_execution_receipts";
  const insert = (projectId, requestKey) => writer.query(
    "WITH inserted AS (INSERT INTO native_qa_execution_receipts(project_id,command,request_key,request_digest,attempt_id,assignment_id,receipt) VALUES ($1,'claim',$2,$3,$4,$5,'{}'::jsonb) RETURNING *) SELECT to_jsonb(inserted) AS row FROM inserted",
    [projectId, requestKey, "5".repeat(64), prior.attempt_id, prior.assignment_id]);
  const settle = promise => promise.then(value => ({ value }), error => ({ error }));
  const waitForLock = async (waitingPid, blockingPid, relation, mode) => {
    const deadline = Date.now() + 5000;
    do {
      const state = (await upgrade.query(
        "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1 AND relation=$3::regclass AND mode=$4 AND NOT granted) AND $2=ANY(pg_blocking_pids($1)) AS waiting",
        [waitingPid, blockingPid, relation, mode]
      )).rows[0];
      if (state.waiting) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.fail("Expected observed relation lock wait: " + relation + "/" + mode);
  };
  const namedRefusal = result => {
    assert.equal(result.error?.code, "23514", result.error?.message || "unexpected success");
    assert.equal(result.error?.constraint, "native_qa_execution_receipts_reference_scope");
  };
  const assertPopulation = async (extra) => {
    const rows = await retained();
    assert.equal(rows.length, before.length + 1);
    assert.deepEqual(rows.filter(entry => entry.row.request_key !== extra.row.request_key), before);
    assert.deepEqual(rows.filter(entry => entry.row.request_key === extra.row.request_key), [extra]);
  };
  let migrationResult, writerResult;
  try {
    if (kind === "writer-first") {
      await writer.query("BEGIN");
      const inserted = await insert(otherProject, "concurrent-predecessor-mismatch");
      assert.equal(inserted.rowCount, 1);
      migrationResult = settle(applyMigration(migrator, migration));
      await waitForLock(migratorPid, writerPid, receiptTable, "ShareRowExclusiveLock");
      await writer.query("COMMIT");
      namedRefusal(await migrationResult);
      assert.deepEqual(await ledger(), beforeLedger);
      assert.deepEqual(await scopeObjects(), absent);
      await assertPopulation(inserted.rows[0]);
      console.log("V179 concurrent writer-first: observed migration wait, committed predecessor mismatch, named migration refusal, full historical population and ledger/schema rollback.");
    } else {
      assert.equal(kind, "migration-first");
      // Hold a separate ledger lock to stop the production wrapper after its
      // SQL has installed the guard but before it can commit. Observe both
      // that wait and the held receipt lock before starting the writer.
      await upgrade.query("BEGIN");
      await upgrade.query("LOCK TABLE schema_migrations IN SHARE MODE");
      migrationResult = settle(applyMigration(migrator, migration));
      await waitForLock(migratorPid, observerPid, "schema_migrations", "RowExclusiveLock");
      const held = (await upgrade.query(
        "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1 AND relation=$2::regclass AND mode='ShareRowExclusiveLock' AND granted) AS held",
        [migratorPid, receiptTable]
      )).rows[0];
      assert.equal(held.held, true);
      writerResult = settle(insert(otherProject, "concurrent-post-migration-mismatch"));
      await waitForLock(writerPid, migratorPid, receiptTable, "RowExclusiveLock");
      await upgrade.query("COMMIT");
      const migrated = await migrationResult;
      assert.ifError(migrated.error);
      namedRefusal(await writerResult);
      const afterLedger = await ledger();
      assert.equal(afterLedger.length, beforeLedger.length + 1);
      assert.deepEqual(afterLedger.slice(0,178), beforeLedger);
      assert.deepEqual(afterLedger[178], { version: 179, filename: migration.filename, checksum: migration.checksum });
      const installed = await scopeObjects();
      assert.ok(installed.predicate && installed.guard);
      assert.equal(installed.triggers, 1);
      assert.deepEqual(await retained(), before, "waiting incompatible write must leave every historical row intact");
      const valid = await insert(prior.project_id, "concurrent-valid-neighbor");
      assert.equal(valid.rowCount, 1);
      await assertPopulation(valid.rows[0]);
      console.log("V179 concurrent migration-first: observed ledger and writer waits, migration committed, waiting incompatible insert refused by named guard; exact history and valid neighbor retained.");
    }
  } finally {
    // Release either blocker even when an assertion fails; settle outstanding
    // queries before the existing helper closes peers and drops the database.
    await upgrade.query("ROLLBACK");
    await writer.query("ROLLBACK");
    if (migrationResult) await migrationResult;
    if (writerResult) await writerResult;
  }
}

async function main() {
  assert.match(process.env.DATABASE_URL || "", /\/tesbo_ci(?:\?|$)/, "Refusing to run outside the isolated tesbo_ci database");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const migrationFiles = fs.readdirSync(path.resolve("migrations")).filter((name) => /^V\d+_.+\.sql$/.test(name));
    const tracked = await client.query("SELECT version, filename, checksum FROM schema_migrations ORDER BY version");
    assert.equal(tracked.rowCount, migrationFiles.length, "all migrations must be recorded exactly once");
    assert.equal(new Set(tracked.rows.map((r) => r.version)).size, migrationFiles.length);
    assert.equal(new Set(tracked.rows.map((r) => r.filename)).size, migrationFiles.length);
    assert.ok(tracked.rows.every((r) => /^[a-f0-9]{64}$/.test(r.checksum)), "migrations require SHA-256 checksums");

    const vector = await client.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
    assert.equal(vector.rowCount, 1, "pgvector migration not installed");

    // Soft-delete changed this from a table constraint to a partial unique
    // index: only active cycle membership must be unique. Deleted rows are
    // intentionally permitted so a case can be re-added after soft deletion.
    const indexes = await client.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'cycle_items' AND indexname = 'cycle_items_cycle_id_testcase_id_key'"
    );
    assert.equal(indexes.rowCount, 1, "active run/test-case unique index missing");
    const definition = indexes.rows[0].indexdef;
    assert.match(definition, /^CREATE UNIQUE INDEX /i, "cycle membership index must be UNIQUE");
    assert.match(definition, /\(cycle_id, testcase_id\)/, "cycle membership index has incorrect columns");
    assert.match(definition, /WHERE \(deleted_at IS NULL\)/, "cycle membership uniqueness must only cover active items");

    const auditTriggers = await client.query(
      "SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'public.audit_logs'::regclass AND NOT tgisinternal AND tgname IN ('audit_logs_immutable', 'audit_logs_no_truncate')"
    );
    assert.deepEqual(auditTriggers.rows.map((r) => r.tgname).sort(), ["audit_logs_immutable", "audit_logs_no_truncate"]);
    assert.ok(auditTriggers.rows.every((r) => r.tgenabled !== "D"), "audit immutability trigger disabled");

    // Behavioral check: a real audit row must be append-only, not just carry a named trigger.
    await client.query("BEGIN");
    try {
      const inserted = await client.query(
        "INSERT INTO audit_logs (action, entity_type, entity_id) VALUES ('ci_audit_probe', 'ci_probe', 'ci') RETURNING id"
      );
      const id = inserted.rows[0].id;
      for (const [kind, sql] of [
        ["update", "UPDATE audit_logs SET action = 'tampered' WHERE id = $1"],
        ["delete", "DELETE FROM audit_logs WHERE id = $1"],
      ]) {
        await client.query("SAVEPOINT ci_probe");
        let rejected = false;
        try { await client.query(sql, [id]); }
        catch (e) { rejected = true; }
        await client.query("ROLLBACK TO SAVEPOINT ci_probe");
        assert.ok(rejected, `audit row ${kind} must be rejected by database`);
      }
    } finally {
      await client.query("ROLLBACK");
    }
    await verifyNativeQaTaskKinds(client);
    await verifyExternalWorkShape(client);
    await verifyInstallationFoundation(client);
    await verifyAssignmentFencing(client);
    await verifyPopulatedTaskKindUpgrade(client, migrationFiles);
    await verifyPopulatedReceiptUpgrade(client, migrationFiles);
    console.log(`Database integrity passed: ${tracked.rowCount} migrations, pgvector, unique run membership, immutable audit rows, native task kinds, external work conditional shape, installation identity foundation and fenced assignment authority.`);
  } finally {
    await client.end();
  }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
