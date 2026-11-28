import { randomUUID } from "node:crypto";
import { Client, Pool, type QueryResult } from "pg";
import { DatabaseService } from "../database/database.service";
import { buildMcpTools } from "../mcp/mcp.tools";
import { RpcCode, type McpToolContext } from "../mcp/mcp.types";
import type { CustomFieldsService } from "../custom-fields/custom-fields.service";
import type { CustomTagsService } from "../custom-tags/custom-tags.service";
import type { SuitesCacheService } from "../cache/suites-cache.service";
import type { TestcasesListCacheService } from "../cache/testcases-list-cache.service";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";
import type { Job, Queue } from "bullmq";
import { RagIngestionService } from "../rag/rag-ingestion.service";
import { RagEmbeddingProcessor } from "../rag/rag-embedding.processor";
import { RagChunkingService } from "../rag/rag-chunking.service";
import { RAG_EMBEDDING_DIMENSION, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "../rag/rag.constants";
import type { TestcaseEmbeddingJobPayload } from "../rag/rag.types";
import * as ragAiAllocation from "../rag/rag-ai-allocation";
import { markTestcaseEmbeddingStatus, publishTestcaseEmbedding, testcaseEmbeddingSourceSql, type TestcaseEmbeddingBasis, type TestcaseEmbeddingClaim } from "../rag/testcase-embedding-basis";
import { TESTCASE_EMBEDDING_GENERATION_SQL } from "../rag/rag.types";

const url = process.env.DATABASE_URL ?? "";
const enabled = /\/tesbo_ci(?:\?|$)/.test(url);
type RawQuery = (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
type Hook = (sql: string, result: QueryResult<Record<string, unknown>>, raw: RawQuery) => Promise<void>;

(enabled ? describe : describe.skip)("repository partial edits — migrated PostgreSQL", () => {
  let setup: Client, pool: Pool;
  let projectId: string, otherProjectId: string, root: string, nextRoot: string, child: string, testcaseId: string, control: string;
  const owner = randomUUID(), otherOwner = randomUUID(), stamp = randomUUID();
  let sequence = 0;

  beforeAll(async () => {
    setup = new Client({ connectionString: url }); await setup.connect();
    pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 3000 });
    await setup.query("INSERT INTO users (id,email,name) VALUES ($1,$2,'Repository owner'),($3,$4,'New owner')", [owner, `repo-${stamp}@tesbo.invalid`, otherOwner, `repo-other-${stamp}@tesbo.invalid`]);
    const org = (await setup.query<{ id: string }>("INSERT INTO organizations (name,slug) VALUES ('Repository integrity',$1) RETURNING id", [`repo-${stamp}`])).rows[0].id;
    projectId = (await setup.query<{ id: string }>("INSERT INTO projects (organization_id,key,name) VALUES ($1,'REPO','Repository integrity') RETURNING id", [org])).rows[0].id;
    otherProjectId = (await setup.query<{ id: string }>("INSERT INTO projects (organization_id,key,name) VALUES ($1,'OTHER','Bulk isolation control') RETURNING id", [org])).rows[0].id;
    await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'qa_engineer')", [projectId, owner, otherOwner]);
    await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'qa_engineer')", [org, owner, otherOwner]);
    await setup.query("UPDATE users SET active_organization_id=$1 WHERE id=ANY($2::uuid[])", [org, [owner, otherOwner]]);
    root = await suite("Original parent"); nextRoot = await suite("Concurrent parent");
    control = await seedCase("Unselected control");
  });
  beforeEach(async () => { child = await suite("Child", root); testcaseId = await seedCase("Original case"); });
  afterAll(async () => {
    // Retain synthetic records, trigger history and identity/audit provenance until CI DB teardown.
    await pool?.end(); await setup?.end();
  });
  async function suite(name: string, parent: string | null = null) {
    return (await setup.query<{ id: string }>("INSERT INTO suites (project_id,parent_id,name,description,preconditions,position) VALUES ($1,$2,$3,'Original description','Original preconditions',2) RETURNING id", [projectId, parent, name])).rows[0].id;
  }
  async function seedCase(title: string) {
    return (await setup.query<{ id: string }>(
      `INSERT INTO testcases (project_id,suite_id,owner_id,external_id,title,description,steps,jira_issue_key,jira_url,created_by,updated_by)
       VALUES ($1,$2,$3,$4,$5,'Keep this body','[{"action":"Keep action","expectedResult":"Keep expectation"}]'::jsonb,'REPO-1','https://example.invalid/REPO-1',$3,$3) RETURNING id`,
      [projectId, root, owner, `REPO-TC-${++sequence}`, title]
    )).rows[0].id;
  }
  const state = async () => ({
    row: (await setup.query("SELECT * FROM testcases WHERE id = $1", [testcaseId])).rows[0],
    versions: (await setup.query("SELECT * FROM testcase_versions WHERE testcase_id = $1 ORDER BY version", [testcaseId])).rows,
    child: (await setup.query("SELECT * FROM suites WHERE id = $1", [child])).rows[0],
    control: (await setup.query("SELECT * FROM testcases WHERE id = $1", [control])).rows[0],
    controlHistory: (await setup.query("SELECT * FROM testcase_versions WHERE testcase_id = $1 ORDER BY version", [control])).rows,
  });
  function service(dbPool = pool) {
    const db = new DatabaseService(dbPool), svc = makeLegacy(db);
    // Native SQL/registry tests, NOT HTTP authorization or custom-field/cache integration proof.
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    const internals = svc as unknown as {
      customFields: CustomFieldsService; customTags: CustomTagsService;
      suitesCache: SuitesCacheService; testcasesListCache: TestcasesListCacheService;
      enqueueTestcaseEmbedding: (...args: unknown[]) => void;
      notifyIssueLinked: (...args: unknown[]) => Promise<void>;
    };
    const fields = jest.fn().mockResolvedValue(undefined), tags = jest.fn().mockResolvedValue(undefined);
    internals.customFields.setValuesForTestCase = fields;
    internals.customTags.setTagsForTestCase = tags;
    internals.customFields.copyValues = jest.fn().mockResolvedValue(undefined);
    internals.customTags.copyTags = jest.fn().mockResolvedValue(undefined);
    internals.customFields.loadWriteContext = jest.fn().mockResolvedValue(null);
    jest.spyOn(internals.suitesCache, "get").mockResolvedValue(undefined);
    jest.spyOn(internals.suitesCache, "set").mockResolvedValue(undefined);
    const suitesInvalidation = jest.spyOn(internals.suitesCache, "invalidate").mockResolvedValue(undefined);
    const casesInvalidation = jest.spyOn(internals.testcasesListCache, "invalidate").mockResolvedValue(undefined);
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const embedding = jest.spyOn(internals, "enqueueTestcaseEmbedding").mockReturnValue(undefined);
    const notice = jest.spyOn(internals, "notifyIssueLinked").mockResolvedValue(undefined);
    const ctx: McpToolContext = { db, legacy: svc, projectId, actorId: owner, userId: owner, scopes: ["read", "write"] };
    const tool = (name: string, args: Record<string, unknown>) => {
      const selected = buildMcpTools().find((item) => item.name === name);
      if (!selected) throw new Error(`Missing tool ${name}`);
      return selected.handler(args, ctx);
    };
    return { svc, tool, fields, tags, activity, embedding, notice, suitesInvalidation, casesInvalidation };
  }
  function observedPool(hook: Hook) {
    const observed = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000 });
    observed.on("connect", (client) => {
      const raw = client.query.bind(client) as RawQuery;
      type Callback = (error: Error | null, result?: QueryResult) => void;
      client.query = ((sql: string, valuesOrCallback?: unknown[] | Callback, callback?: Callback) => {
        const values = Array.isArray(valuesOrCallback) ? valuesOrCallback : [];
        const done = typeof valuesOrCallback === "function" ? valuesOrCallback : callback;
        const pending = raw(sql, values).then(async (result) => { await hook(sql, result, raw); return result; });
        if (done) { void pending.then((result) => done(null, result), (error: Error) => done(error)); return; }
        return pending;
      }) as typeof client.query;
    });
    return observed;
  }
  async function waitForBlocker(pid: number) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await setup.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No repository writer waited behind PostgreSQL backend ${pid}`);
  }
  function unchangedOutsideCase(before: Awaited<ReturnType<typeof state>>, after: Awaited<ReturnType<typeof state>>) {
    expect(after.child).toEqual(before.child); expect(after.control).toEqual(before.control); expect(after.controlHistory).toEqual(before.controlHistory);
  }

  it("fences testcase embedding publication and terminal callbacks to the current admitted generation", async () => {
    const db = new DatabaseService(pool);
    const jobs: TestcaseEmbeddingJobPayload[] = [];
    const add = jest.fn(async (_name: string, payload: TestcaseEmbeddingJobPayload) => { jobs.push(payload); });
    const producer = new RagIngestionService({ add } as unknown as Queue, db);
    const worker = new RagEmbeddingProcessor(db, new RagChunkingService());
    const allocation: ragAiAllocation.EmbeddingKeyAllocation = {
      provider: "openai", api_key: "isolated-test-provider", base_url: null, auth_header_name: null, auth_scheme: null,
      model: "text-embedding-3-small", dimension: RAG_EMBEDDING_DIMENSION, sendDimensionParam: true
    };
    const resolve = jest.spyOn(ragAiAllocation, "resolveEmbeddingAllocation").mockResolvedValue({ allocation, reason: "Synthetic allocation." });
    const vector = Array.from({ length: RAG_EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
    const embed = jest.spyOn(ragAiAllocation, "embedTexts").mockResolvedValue([vector]);
    const input = { projectId, testcaseId, reason: "updated" as const };
    const job = (data: TestcaseEmbeddingJobPayload) => ({
      name: RAG_TESTCASE_EMBEDDING_JOB_NAME, data, attemptsMade: 3, opts: { attempts: 3 }
    }) as Job<TestcaseEmbeddingJobPayload>;
    const read = async () => (await setup.query(
      "SELECT embedding_status,embedding_content_hash,embedding_queued_at::text AS queued FROM testcases WHERE id=$1 AND project_id=$2",
      [testcaseId, projectId])).rows[0];
    const historyBefore = (await state()).versions;
    let release!: (value: number[][]) => void;
    let entered!: () => void;
    const enteredProvider = new Promise<void>(resolveEntered => { entered = resolveEntered; });
    const oldResponse = new Promise<number[][]>(resolveResponse => { release = resolveResponse; });
    let older: Promise<void> | undefined;
    try {
      await producer.enqueueTestcaseEmbedding({ ...input, projectId: otherProjectId });
      expect(add).not.toHaveBeenCalled();
      await producer.enqueueTestcaseEmbedding(input);
      expect(jobs).toHaveLength(1);
      embed.mockImplementationOnce(async () => { entered(); return oldResponse; });
      older = worker.process(job(jobs[0]));
      await Promise.race([enteredProvider, older.then(() => { throw new Error("Old attempt did not reach the provider"); })]);
      const processing = await read();
      expect(processing.embedding_status).toBe("processing");
      await producer.enqueueTestcaseEmbedding(input); // same source text, distinct native generation
      expect(jobs).toHaveLength(2);
      expect(jobs[1].generation).not.toBe(jobs[0].generation);
      expect((await read()).queued).not.toBe(processing.queued);
      await worker.onFailed(job(jobs[0]));
      expect((await read()).embedding_status).toBe("queued");
      await worker.process(job(jobs[1]));
      const ready = await read();
      expect(ready.embedding_status).toBe("ready");
      const indexBefore = (await setup.query("SELECT * FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, testcaseId])).rows;
      expect(indexBefore).toHaveLength(1);
      release([vector]);
      await older;
      await worker.onFailed(job(jobs[0]));
      await worker.onFailed(job(jobs[1]));
      expect(await read()).toEqual(ready);
      expect((await setup.query("SELECT * FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, testcaseId])).rows).toEqual(indexBefore);
      // A model change with identical testcase text must not skip the replacement.
      resolve.mockResolvedValue({ allocation: { ...allocation, provider: "mistral", model: "mistral-embed", sendDimensionParam: false }, reason: "Synthetic model switch." });
      await producer.enqueueTestcaseEmbedding(input);
      await worker.process(job(jobs[2]));
      expect(embed).toHaveBeenCalledTimes(3);
      expect((await setup.query("SELECT embedding_model FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, testcaseId])).rows[0].embedding_model).toBe("mistral-embed");
      expect((await read()).embedding_status).toBe("ready");
      expect((await state()).versions).toEqual(historyBefore);
    } finally {
      release([vector]);
      if (older) await older.catch(() => undefined);
      resolve.mockRestore();
      embed.mockRestore();
    }
  }, 15000);

  it("protects current queued work from a stale pending-backfill publication and failure", async () => {
    const db = new DatabaseService(pool);
    const add = jest.fn().mockResolvedValue(undefined);
    const producer = new RagIngestionService({ add } as unknown as Queue, db);
    const read = async () => (await setup.query<TestcaseEmbeddingBasis & { generation: string | null }>(
      `SELECT id,title,description,steps,embedding_content_hash,${TESTCASE_EMBEDDING_GENERATION_SQL} AS generation
       FROM testcases WHERE id=$1 AND project_id=$2`, [testcaseId, projectId])).rows[0];
    const source = await read();
    const pending: TestcaseEmbeddingClaim = { kind: "pending", generation: source.generation };
    const vector = Array.from({ length: RAG_EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
    const hash = "a".repeat(64);
    expect((await db.query(testcaseEmbeddingSourceSql(pending), [source.id, projectId, pending.generation])).rows).toHaveLength(1);
    // Positive control: a still-current pending row can publish; no external provider is used.
    expect(await publishTestcaseEmbedding(db, projectId, source, pending, hash, "text-embedding-3-small", vector)).toBe(true);
    const prior = (await setup.query("SELECT * FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, testcaseId])).rows;
    expect(prior).toHaveLength(1);
    await setup.query("UPDATE testcases SET embedding_status='pending' WHERE project_id=$1 AND id=$2", [projectId, testcaseId]);
    const backfillSource = await read();
    const backfillClaim: TestcaseEmbeddingClaim = { kind: "pending", generation: backfillSource.generation };
    await producer.enqueueTestcaseEmbedding({ projectId, testcaseId, reason: "updated" });
    expect(add).toHaveBeenCalledTimes(1);
    expect(await markTestcaseEmbeddingStatus(db, projectId, backfillSource, backfillClaim, "failed")).toBe(false);
    expect(await publishTestcaseEmbedding(db, projectId, backfillSource, backfillClaim, "b".repeat(64), "mistral-embed", vector)).toBe(false);
    expect((await setup.query("SELECT embedding_status FROM testcases WHERE id=$1", [testcaseId])).rows[0].embedding_status).toBe("queued");
    expect((await setup.query("SELECT * FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, testcaseId])).rows).toEqual(prior);
  });

  it("rejects a stale row revision without changing native content, history or postcommit effects", async () => {
    const f = service(), initial = await f.svc.getTestCase(testcaseId);
    expect(initial.editRevision).toMatch(/^[a-f0-9]{64}$/);
    expect((await f.svc.getTestCase(testcaseId)).editRevision).toBe(initial.editRevision);
    await f.svc.updateTestCase(testcaseId, owner, { expectedRevision: initial.editRevision, attachments: "First reviewer Notes" });
    const committed = await state(), latest = await f.svc.getTestCase(testcaseId);
    expect(latest.editRevision).not.toBe(initial.editRevision);
    for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) effect.mockClear();
    await expect(f.svc.updateTestCase(testcaseId, owner, {
      expectedRevision: initial.editRevision, title: "Must not replace", attachments: "Stale Notes", customTagIds: []
    })).rejects.toMatchObject({ status: 409, response: { code: "TESTCASE_EDIT_CONFLICT" } });
    expect(await state()).toEqual(committed);
    for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
    await f.svc.updateTestCase(testcaseId, owner, { expectedRevision: latest.editRevision, title: "Reviewed again" });
    const saved = await state();
    expect(saved.row).toMatchObject({ title: "Reviewed again", attachments: "First reviewer Notes", suite_id: root, owner_id: owner });
    expect(saved.versions).toHaveLength(committed.versions.length + 1);
    unchangedOutsideCase(committed, saved);
  });

  it("rechecks the revision after waiting behind an actual PostgreSQL row update", async () => {
    const f = service(), initial = await f.svc.getTestCase(testcaseId);
    const blocker = new Client({ connectionString: url }); await blocker.connect(); await blocker.query("BEGIN");
    await blocker.query("UPDATE testcases SET attachments=$2, updated_at=now() WHERE id=$1", [testcaseId, "Concurrent native Notes"]);
    const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const writing = f.svc.updateTestCase(testcaseId, owner, {
      expectedRevision: initial.editRevision, attachments: "Must not win"
    }).then(() => null, (error: unknown) => error);
    try {
      await waitForBlocker(pid);
      await blocker.query("COMMIT");
      expect(await writing).toMatchObject({ status: 409 });
      const after = await state();
      expect(after.row.attachments).toBe("Concurrent native Notes");
      expect(after.versions).toHaveLength(1);
      for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
    } finally { await blocker.query("ROLLBACK"); await writing; await blocker.end(); }
  }, 15_000);

  it("detects content edits below JavaScript timestamp precision and leaves a missing row untouched", async () => {
    const f = service();
    await setup.query("UPDATE testcases SET updated_at='2026-11-15T12:00:00.000001Z' WHERE id=$1", [testcaseId]);
    const initial = await f.svc.getTestCase(testcaseId);
    await setup.query("UPDATE testcases SET title='Concurrent precise edit', updated_at='2026-11-15T12:00:00.000002Z' WHERE id=$1", [testcaseId]);
    const updated = await f.svc.getTestCase(testcaseId);
    expect(updated.updatedAt).toEqual(initial.updatedAt);
    expect(updated.editRevision).not.toBe(initial.editRevision);
    const before = await state();
    await expect(f.svc.updateTestCase(testcaseId, owner, { expectedRevision: initial.editRevision, title: "Too stale" }))
      .rejects.toMatchObject({ status: 409 });
    expect(await state()).toEqual(before);
    await setup.query("UPDATE testcases SET deleted_at=now() WHERE id=$1", [testcaseId]);
    const deleted = await state();
    await expect(f.svc.updateTestCase(testcaseId, owner, { expectedRevision: updated.editRevision, title: "Must not restore" }))
      .rejects.toMatchObject({ status: 404 });
    expect(await state()).toEqual(deleted);
  });

  it("does not reject an unchanged authored row because of embedding bookkeeping or timestamp updates", async () => {
    const f = service(), initial = await f.svc.getTestCase(testcaseId);
    await setup.query("UPDATE testcases SET embedding_status='ready', embedding_content_hash='worker-only', embedding_queued_at=now(), updated_at=now() WHERE id=$1", [testcaseId]);
    expect((await f.svc.getTestCase(testcaseId)).editRevision).toBe(initial.editRevision);
    await f.svc.updateTestCase(testcaseId, owner, { expectedRevision: initial.editRevision, attachments: "Actual authored Notes" });
    expect((await state()).row).toMatchObject({ attachments: "Actual authored Notes", embedding_status: "ready", embedding_content_hash: "worker-only" });
  });
  it.each(["Archived", "Draft"])("preserves omitted suite/owner on a %s status-only edit and records the real prior snapshot", async (status) => {
    if (status === "Draft") await setup.query("UPDATE testcases SET status = 'Archived' WHERE id = $1", [testcaseId]);
    const f = service(), before = await state();
    await f.svc.updateTestCase(testcaseId, owner, { status });
    const after = await state();
    expect(after.row).toEqual({ ...before.row, status, updated_at: expect.any(Date) });
    expect(after.versions).toHaveLength(before.versions.length + 1);
    expect(after.versions.at(-1)).toMatchObject({ snapshot: expect.objectContaining({ suite_id: root, owner_id: owner, status: before.row.status }), changed_by: owner });
    unchangedOutsideCase(before, after);
  });

  it.each(["suite set", "owner set", "suite null", "owner null", "both null", "undefined"])("retains the explicit %s contract without touching the omitted relationship", async (kind) => {
    const body = kind === "suite set" ? { suiteId: nextRoot } : kind === "owner set" ? { ownerId: otherOwner } : kind === "suite null" ? { suiteId: null } : kind === "owner null" ? { ownerId: null } : kind === "both null" ? { suiteId: null, ownerId: null } : { suiteId: undefined, ownerId: undefined, title: "Renamed" };
    const before = await state(); await service().svc.updateTestCase(testcaseId, owner, body);
    const after = await state();
    expect(after.row).toMatchObject({ suite_id: kind === "suite set" ? nextRoot : kind === "suite null" || kind === "both null" ? null : root, owner_id: kind === "owner set" ? otherOwner : kind === "owner null" || kind === "both null" ? null : owner });
    expect(after.versions).toHaveLength(1); unchangedOutsideCase(before, after);
  });

  describe.each(["service", "MCP registry"])("%s live-write omission", (transport) => {
    it.each(["status", "title", "link", "unlink"])("does not overwrite a real concurrent suite/owner change during a %s edit", async (kind) => {
      const blocker = new Client({ connectionString: url }); await blocker.connect(); await blocker.query("BEGIN");
      await blocker.query("UPDATE testcases SET suite_id = $2, owner_id = $3 WHERE id = $1", [testcaseId, nextRoot, otherOwner]);
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const f = service(), before = await state();
      const body = kind === "status" ? { status: "Archived" } : kind === "title" ? { title: "Concurrent-safe title" } : kind === "link" ? { jiraIssueKey: "REPO-2", jiraUrl: "https://example.invalid/REPO-2" } : { jiraIssueKey: null, jiraUrl: null };
      const name = kind === "status" ? "archive_testcase" : kind === "link" ? "link_requirement_to_testcase" : kind === "unlink" ? "unlink_requirement_from_testcase" : "update_testcase";
      const writing = (transport === "service" ? f.svc.updateTestCase(testcaseId, owner, body) : f.tool(name, { testcaseId, ...body, ...(kind === "unlink" ? { provider: "jira" } : {}) })).then(() => null, (error: unknown) => error);
      try {
        if (transport === "MCP registry") {
          // Cached machine publishers are retired. They must refuse before acquiring the row
          // lock; the native service cases below still prove the permitted writer's race.
          expect(await writing).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
          expect(await state()).toEqual(before);
          for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
          // Compare the version with the same PostgreSQL JSONB representation used by the trigger.
          const beforeSnapshot = (await pool.query("SELECT to_jsonb(t) AS snapshot FROM testcases t WHERE id = $1", [testcaseId])).rows[0].snapshot;
          await blocker.query("COMMIT");
          const after = await state();
          expect(after.row).toEqual({ ...before.row, suite_id: nextRoot, owner_id: otherOwner,
            review_dependency_revision: String(BigInt(before.row.review_dependency_revision) + 1n) });
          expect(after.versions).toHaveLength(before.versions.length + 1);
          expect(after.versions.at(-1)?.snapshot).toEqual(beforeSnapshot);
          unchangedOutsideCase(before, after);
          return;
        }
        await waitForBlocker(pid);
        expect(await state()).toEqual(before); expect(f.activity).not.toHaveBeenCalled();
        await blocker.query("COMMIT"); expect(await writing).toBeNull();
        const after = await state();
        expect(after.row).toMatchObject({ suite_id: nextRoot, owner_id: otherOwner, ...Object.fromEntries(Object.entries(body).map(([key, value]) => [key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value])) });
        expect(after.versions.map((row) => row.version)).toEqual([1, 2]);
        expect(after.versions[1].snapshot).toMatchObject({ suite_id: nextRoot, owner_id: otherOwner });
        unchangedOutsideCase(before, after);
      } finally { await blocker.query("ROLLBACK"); await writing; await blocker.end(); }
    }, 15_000);

    it.each(["name", "description", "position"])("preserves a concurrently committed suite parent during a %s-only edit", async (field) => {
      const blocker = new Client({ connectionString: url }); await blocker.connect(); await blocker.query("BEGIN");
      await blocker.query("UPDATE suites SET parent_id = $2 WHERE id = $1", [child, nextRoot]);
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const f = service(), before = await state(), body = { [field]: field === "position" ? 8 : "Edited text" };
      const writing = (transport === "service" ? f.svc.updateSuite(owner, child, body, { kind: "human_session" }) : f.tool("update_suite", { suiteId: child, ...body })).then(() => null, (error: unknown) => error);
      try {
        if (transport === "MCP registry") {
          expect(await writing).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
          expect(await state()).toEqual(before);
          expect(f.suitesInvalidation).not.toHaveBeenCalled(); expect(f.casesInvalidation).not.toHaveBeenCalled();
          await blocker.query("COMMIT");
          const after = await state();
          expect(after.child).toEqual({ ...before.child, parent_id: nextRoot });
          expect(after.row).toEqual(before.row); expect(after.versions).toEqual(before.versions); expect(after.control).toEqual(before.control);
          return;
        }
        await waitForBlocker(pid); expect(await state()).toEqual(before);
        await blocker.query("COMMIT"); expect(await writing).toBeNull();
        const after = await state();
        expect(after.child).toEqual({ ...before.child, parent_id: nextRoot, ...body, updated_at: expect.any(Date) });
        expect(after.row).toEqual(before.row); expect(after.versions).toEqual(before.versions); expect(after.control).toEqual(before.control);
      } finally { await blocker.query("ROLLBACK"); await writing; await blocker.end(); }
    }, 15_000);
  });

  it("MCP refuses retired direct testcase publishers without touching rows", async () => {
    // Preserve the broader cached-tool regression while the competing-transaction cases
    // above also prove that a refusal never waits for or acquires a testcase write lock.
    const f = service(), before = await state();
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["update_testcase", { testcaseId, title: "Machine edit" }],
      ["archive_testcase", { testcaseId }],
      ["restore_testcase", { testcaseId }],
      ["duplicate_testcase", { testcaseId }],
      ["bulk_update_testcases", { testcaseIds: [testcaseId], priority: "P0" }],
      ["bulk_archive_testcases", { testcaseIds: [testcaseId] }],
      ["link_requirement_to_testcase", { testcaseId, jiraIssueKey: "REPO-3" }],
      ["unlink_requirement_from_testcase", { testcaseId, provider: "jira" }],
      ["create_suite", { name: "Machine suite" }], ["update_suite", { suiteId: child, name: "Machine rename", parentId: null }]
    ];
    for (const [name, args] of attempts) {
      await expect(f.tool(name, args)).rejects.toMatchObject({ data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
    }
    expect(await state()).toEqual(before);
    for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
  });

  it("retains explicit reparent/root and text-clearing behavior", async () => {
    const f = service();
    await f.svc.updateSuite(owner, child, { parentId: nextRoot, description: "", preconditions: null }, { kind: "human_session" });
    expect((await state()).child).toMatchObject({ parent_id: nextRoot, description: "", preconditions: "" });
    await expect(f.tool("update_suite", { suiteId: child, parentId: null })).rejects.toMatchObject({ data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
    expect((await state()).child).toMatchObject({ parent_id: nextRoot, description: "", preconditions: "" });
    await f.svc.updateSuite(owner, child, { parentId: null }, { kind: "human_session" });
    expect((await state()).child).toMatchObject({ parent_id: null, description: "", preconditions: "" });
  });

  it("rolls back the completed native testcase write AND trigger history on a late PostgreSQL fault, without effects", async () => {
    let failed = false;
    const observed = observedPool(async (sql, result, raw) => {
      if (!failed && /UPDATE testcases SET/.test(sql)) {
        failed = true; expect(result.rowCount).toBe(1); await raw("SELECT 1 / 0");
      }
    });
    const f = service(observed), before = await state();
    try {
      await expect(f.svc.updateTestCase(testcaseId, owner, { title: "Must roll back", suiteId: null, ownerId: null })).rejects.toMatchObject({ code: "22012" });
      expect(failed).toBe(true); expect(await state()).toEqual(before);
      for (const effect of [f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
      await f.svc.updateTestCase(testcaseId, owner, { title: "Recovered" });
      expect((await state()).row).toMatchObject({ title: "Recovered", suite_id: root, owner_id: owner });
      expect((await state()).versions).toHaveLength(1); expect(observed.idleCount).toBe(observed.totalCount);
    } finally { await observed.end(); }
  });

  it("rolls back the row and trigger snapshot when the explicit custom-tag collaborator fails late", async () => {
    const f = service(), before = await state();
    const initial = await f.svc.getTestCase(testcaseId);
    f.tags.mockRejectedValueOnce(new Error("Controlled custom-tag collaborator failure"));
    await expect(f.svc.updateTestCase(testcaseId, owner, { expectedRevision: initial.editRevision, status: "Archived", customTagIds: [] })).rejects.toThrow("Controlled custom-tag");
    expect(f.fields).toHaveBeenCalledTimes(1); expect(f.tags).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(before); expect(f.activity).not.toHaveBeenCalled(); expect(f.embedding).not.toHaveBeenCalled();
    expect((await f.svc.getTestCase(testcaseId)).editRevision).toBe(initial.editRevision);
  });

  describe.each(["update", "delete"])("bulk %s SQL project scope", (kind) => {
    const bulkState = async () => ({
      cases: (await setup.query("SELECT * FROM testcases WHERE project_id=ANY($1::uuid[]) ORDER BY id", [[projectId, otherProjectId]])).rows,
      versions: (await setup.query("SELECT v.* FROM testcase_versions v JOIN testcases t ON t.id=v.testcase_id WHERE t.project_id=ANY($1::uuid[]) ORDER BY v.testcase_id,v.version", [[projectId, otherProjectId]])).rows,
    });
    async function foreignCase() {
      return (await setup.query("INSERT INTO testcases (project_id,external_id,title) VALUES ($1,$2,'Foreign bulk control') RETURNING id", [otherProjectId, `FOREIGN-${++sequence}`])).rows[0].id as string;
    }
    const invoke = (f: ReturnType<typeof service>, ids: string[]) => kind === "update"
      ? f.svc.bulkUpdateTestCases(projectId, owner, { testcaseIds: ids, priority: "P0", severity: "High" })
      : f.svc.bulkDeleteTestCases(projectId, owner, ids);

    it("only changes active project-owned rows in a mixed, duplicated selection; history and activity use actual affected IDs", async () => {
      const foreign = await foreignCase(), deleted = await seedCase("Previously deleted control");
      await setup.query("UPDATE testcases SET deleted_at=now() WHERE id=$1", [deleted]);
      const before = await bulkState(), f = service();
      await invoke(f, [testcaseId, foreign, deleted, randomUUID(), testcaseId]);
      const after = await bulkState();
      for (const row of before.cases) {
        const actual = after.cases.find((item) => item.id === row.id);
        if (row.id !== testcaseId) expect(actual).toEqual(row);
        // V155 treats both content edits and deletion as a new semantic revision. Preserve the
        // strict whole-row comparison and assert its exact increment only for the affected case.
        else expect(actual).toEqual({ ...row, ...(kind === "update" ? { priority: "P0", severity: "High" } : { deleted_at: expect.any(Date), deleted_by: owner }),
          review_dependency_revision: String(BigInt(row.review_dependency_revision) + 1n), updated_by: owner, updated_at: expect.any(Date) });
        const oldHistory = before.versions.filter((version) => version.testcase_id === row.id);
        const newHistory = after.versions.filter((version) => version.testcase_id === row.id);
        expect(newHistory.slice(0, oldHistory.length)).toEqual(oldHistory);
        expect(newHistory).toHaveLength(oldHistory.length + (row.id === testcaseId ? 1 : 0));
        if (row.id === testcaseId) expect(newHistory.at(-1)).toMatchObject({ changed_by: owner, snapshot: expect.objectContaining({ suite_id: root, owner_id: owner, title: row.title }) });
      }
      expect(f.activity.mock.calls[0][6]).toMatchObject({ testcaseIds: [testcaseId], requestedCount: 5 });
    });

    it.each(["foreign", "unknown", "deleted", "empty"])("keeps %s-only selections as non-disclosing no-ops", async (selection) => {
      const foreign = await foreignCase();
      if (selection === "deleted") await setup.query("UPDATE testcases SET deleted_at=now() WHERE id=$1", [testcaseId]);
      const ids = selection === "foreign" ? [foreign] : selection === "unknown" ? [randomUUID()] : selection === "deleted" ? [testcaseId] : [];
      const before = await bulkState(), f = service(); await invoke(f, ids);
      expect(await bulkState()).toEqual(before);
      if (!ids.length) expect(f.activity).not.toHaveBeenCalled();
      else expect(f.activity.mock.calls[0][6]).toMatchObject({ testcaseIds: [], requestedCount: 1 });
    });

    it("does not commit a prefix or produce activity when the existing UUID cast fails", async () => {
      const before = await bulkState(), f = service();
      await expect(invoke(f, [testcaseId, "not-a-uuid"])).rejects.toMatchObject({ code: "22P02" });
      expect(await bulkState()).toEqual(before); expect(f.activity).not.toHaveBeenCalled();
      expect(f.suitesInvalidation).not.toHaveBeenCalled(); expect(f.casesInvalidation).not.toHaveBeenCalled();
    });

    it("rolls back the completed SQL statement and its history when an AFTER-statement trigger fails", async () => {
      const name = `bulk_fault_${randomUUID().replace(/-/g, "")}`;
      const before = await bulkState(), f = service();
      // Disposable CI only. The AFTER STATEMENT trigger observes both row/history writes before
      // raising, so this is a late database fault, not a mock or a post-COMMIT exception.
      await setup.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM testcase_versions WHERE testcase_id='${testcaseId}'::uuid) THEN
            RAISE EXCEPTION 'bulk fault did not observe history';
          END IF;
          RAISE EXCEPTION 'controlled bulk statement fault';
        END $$`);
      await setup.query(`CREATE TRIGGER ${name} AFTER UPDATE ON testcases FOR EACH STATEMENT EXECUTE FUNCTION ${name}()`);
      try {
        await expect(invoke(f, [testcaseId, control])).rejects.toMatchObject({ code: "P0001", message: "controlled bulk statement fault" });
        expect(await bulkState()).toEqual(before); expect(f.activity).not.toHaveBeenCalled();
        expect(f.suitesInvalidation).not.toHaveBeenCalled(); expect(f.casesInvalidation).not.toHaveBeenCalled();
      } finally {
        await setup.query(`DROP TRIGGER ${name} ON testcases`); await setup.query(`DROP FUNCTION ${name}()`);
      }
    });
  });

  it("bulk update keeps blank-field omission and the existing explicit unassign sentinel", async () => {
    const f = service(), before = await state();
    await f.svc.bulkUpdateTestCases(projectId, owner, { testcaseIds: [testcaseId], suiteId: "none", priority: "", severity: "" });
    const after = await state();
    expect(after.row).toEqual({ ...before.row, suite_id: null,
      review_dependency_revision: String(BigInt(before.row.review_dependency_revision) + 1n), updated_by: owner, updated_at: expect.any(Date) });
    expect(after.versions).toHaveLength(before.versions.length + 1);
    unchangedOutsideCase(before, after);
  });

  it("authorized bulk-create retains two-row persistence, fields, attribution and unselected history", async () => {
    const f = service(), before = await state();
    const result = await f.svc.bulkCreateTestCases(projectId, owner, { testcases: [
      { title: "Native bulk first", externalId: `NB-${randomUUID().slice(0, 8)}`, suiteId: root, priority: "P0", customFieldValues: { retained: "value" } },
      { title: "Native bulk second", externalId: `NB-${randomUUID().slice(0, 8)}`, suiteId: nextRoot, priority: "P1" },
    ] });
    expect(result.createdCount).toBe(2); expect(result.created).toHaveLength(2);
    expect(result.created.map((row) => row.title).sort()).toEqual(["Native bulk first", "Native bulk second"]);
    const rows = (await setup.query("SELECT * FROM testcases WHERE id=ANY($1::uuid[]) ORDER BY title", [result.created.map((row) => row.id)])).rows;
    expect(rows.map((row) => [row.suite_id, row.priority, row.created_by, row.updated_by])).toEqual([[root, "P0", owner, owner], [nextRoot, "P1", owner, owner]]);
    expect(f.fields).toHaveBeenCalledTimes(1); expect(f.activity).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(before);
  });

  it("rolls back the completed native bulk INSERT if the later custom-field collaborator refuses", async () => {
    const f = service(), before = (await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows;
    f.fields.mockRejectedValueOnce(new Error("Controlled bulk-create field fault"));
    await expect(f.svc.bulkCreateTestCases(projectId, owner, { testcases: [
      { title: "Must roll back first", suiteId: root, customFieldValues: { late: true } }, { title: "Must roll back second" },
    ] })).rejects.toThrow("Controlled bulk-create field fault");
    expect(f.fields).toHaveBeenCalledTimes(1); expect(f.activity).not.toHaveBeenCalled();
    expect(f.suitesInvalidation).not.toHaveBeenCalled(); expect(f.casesInvalidation).not.toHaveBeenCalled();
    expect((await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows).toEqual(before);
  });

  it("authorized empty bulk-create remains a write/effect-free response", async () => {
    const f = service(), before = await state();
    expect(await f.svc.bulkCreateTestCases(projectId, owner, { testcases: [] })).toEqual({ created: [], createdCount: 0 });
    expect(await state()).toEqual(before); expect(f.activity).not.toHaveBeenCalled(); expect(f.fields).not.toHaveBeenCalled();
    expect(f.suitesInvalidation).not.toHaveBeenCalled(); expect(f.casesInvalidation).not.toHaveBeenCalled();
  });

  describe.each(["create", "update", "bulk-create", "bulk-update"])("%s suite reference boundary", (writer) => {
    it.each(["foreign", "deleted", "missing", "malformed"])("refuses a %s suite without changing records, history or effects", async (kind) => {
      const target = kind === "foreign"
        ? (await setup.query("INSERT INTO suites (project_id,name) VALUES ($1,'Private suite') RETURNING id", [otherProjectId])).rows[0].id
        : kind === "deleted"
          ? (await setup.query("INSERT INTO suites (project_id,name,deleted_at) VALUES ($1,'Deleted suite',now()) RETURNING id", [projectId])).rows[0].id
          : kind === "missing" ? randomUUID() : "not-a-suite-id";
      const snapshot = async () => ({
        cases: (await setup.query("SELECT * FROM testcases WHERE project_id=ANY($1::uuid[]) ORDER BY id", [[projectId, otherProjectId]])).rows,
        history: (await setup.query("SELECT v.* FROM testcase_versions v JOIN testcases t ON t.id=v.testcase_id WHERE t.project_id=ANY($1::uuid[]) ORDER BY v.testcase_id,v.version", [[projectId, otherProjectId]])).rows,
        suites: (await setup.query("SELECT * FROM suites WHERE project_id=ANY($1::uuid[]) ORDER BY id", [[projectId, otherProjectId]])).rows,
      });
      const before = await snapshot(), f = service();
      const body = { suiteId: target, title: "Must not write an invalid suite" };
      const writing = writer === "create" ? f.svc.createTestCase(projectId, owner, body)
        : writer === "update" ? f.svc.updateTestCase(testcaseId, owner, body)
          : writer === "bulk-create" ? f.svc.bulkCreateTestCases(projectId, owner, { testcases: [{ title: "Valid prefix", suiteId: root }, body] })
            : f.svc.bulkUpdateTestCases(projectId, owner, { testcaseIds: [testcaseId, control], suiteId: target, priority: "P0" });
      await expect(writing).rejects.toMatchObject({ response: { error: "suiteId must reference an active suite in this project" }, status: 400 });
      expect(await snapshot()).toEqual(before);
      for (const effect of [f.fields, f.tags, f.activity, f.embedding, f.notice, f.suitesInvalidation, f.casesInvalidation]) expect(effect).not.toHaveBeenCalled();
    });
  });

  it.each(["foreign", "deleted"])("does not duplicate an existing %s suite association into a new case", async (kind) => {
    const target = (await setup.query("INSERT INTO suites (project_id,name,deleted_at) VALUES ($1,'Legacy invalid association',CASE WHEN $2 THEN now() ELSE NULL END) RETURNING id", [kind === "foreign" ? otherProjectId : projectId, kind === "deleted"])).rows[0].id;
    await setup.query("UPDATE testcases SET suite_id=$2 WHERE id=$1", [testcaseId, target]);
    const before = (await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows, previous = await state(), f = service();
    await expect(f.svc.duplicateTestCase(testcaseId, owner)).rejects.toMatchObject({ status: 400 });
    expect((await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows).toEqual(before);
    expect(await state()).toEqual(previous); expect(f.activity).not.toHaveBeenCalled();
  });

  it("duplicates a valid local case without altering its source or historical snapshots", async () => {
    const before = await state(), f = service(), copied = await f.svc.duplicateTestCase(testcaseId, owner);
    expect(copied).toMatchObject({ suiteId: root, title: "Original case (copy)", createdBy: owner, updatedBy: owner });
    expect(copied.id).not.toBe(testcaseId); expect(copied.externalId).not.toBe(before.row.external_id);
    expect(await state()).toEqual(before);
  });

  it.each(["foreign", "deleted"])("preserves an omitted legacy %s Suite relationship rather than silently repairing history", async (kind) => {
    const target = (await setup.query("INSERT INTO suites (project_id,name,deleted_at) VALUES ($1,'Legacy unchanged Suite',CASE WHEN $2 THEN now() ELSE NULL END) RETURNING id", [kind === "foreign" ? otherProjectId : projectId, kind === "deleted"])).rows[0].id;
    await setup.query("UPDATE testcases SET suite_id=$2 WHERE id=$1", [testcaseId, target]);
    const before = await state(); await service().svc.updateTestCase(testcaseId, owner, { priority: "P0" });
    const after = await state(); expect(after.row).toMatchObject({ suite_id: target, priority: "P0" });
    expect(after.versions.at(-1)).toMatchObject({ snapshot: expect.objectContaining({ suite_id: target, priority: before.row.priority }) });
    unchangedOutsideCase(before, after);
  });

  it("deduplicates case-insensitive Suite IDs in a valid bulk-create without changing the stored relation", async () => {
    const result = await service().svc.bulkCreateTestCases(projectId, owner, { testcases: [{ title: "Lowercase Suite", suiteId: root }, { title: "Uppercase Suite", suiteId: root.toUpperCase() }] });
    expect(result.createdCount).toBe(2); for (const row of result.created) expect(row.suiteId).toBe(root);
  });

  const raceWriters = ["create", "update", "bulk-create", "bulk-update", "duplicate"] as const;
  function writeToSuite(writer: typeof raceWriters[number], f: ReturnType<typeof service>, target: string) {
    if (writer === "create") return f.svc.createTestCase(projectId, owner, { title: "Race create", suiteId: target });
    if (writer === "update") return f.svc.updateTestCase(testcaseId, owner, { suiteId: target, title: "Race update" });
    if (writer === "bulk-create") return f.svc.bulkCreateTestCases(projectId, owner, { testcases: [{ title: "Race bulk create", suiteId: target }] });
    if (writer === "bulk-update") return f.svc.bulkUpdateTestCases(projectId, owner, { testcaseIds: [testcaseId], suiteId: target });
    return f.svc.duplicateTestCase(testcaseId, owner);
  }

  describe.each(raceWriters)("%s Suite deletion ordering", (writer) => {
    it("waits for an in-flight deletion and revalidates before any assignment", async () => {
      const target = await suite("Deletion wins");
      if (writer === "duplicate") await setup.query("UPDATE testcases SET suite_id=$2 WHERE id=$1", [testcaseId, target]);
      let entered!: () => void, release!: () => void;
      const locked = new Promise<void>((resolve) => { entered = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
      let pid = 0;
      const observed = observedPool(async (sql, _result, raw) => {
        if (/pg_advisory_xact_lock/.test(sql) && !pid) { pid = Number((await raw("SELECT pg_backend_pid() AS pid")).rows[0].pid); entered(); await gate; }
      });
      const deleting = service(observed).svc.deleteSuite(owner, target, "moveToDefault").then(() => null, (error: unknown) => error);
      let writing: Promise<unknown> | undefined;
      try {
        await locked;
        const f = service(); writing = writeToSuite(writer, f, target).then((value) => ({ value }), (error: unknown) => ({ error }));
        await waitForBlocker(pid); release(); expect(await deleting).toBeNull();
        const result = await writing as { error?: { status: number }; value?: unknown };
        // A duplicate rereads its still-active source after deletion has unassigned it. Other
        // callers explicitly requested the now-deleted target and must refuse it.
        if (writer === "duplicate") expect(result.value).toMatchObject({ suiteId: null });
        else { expect(result.error).toMatchObject({ status: 400 }); expect(f.activity).not.toHaveBeenCalled(); }
        expect((await setup.query("SELECT id FROM testcases WHERE project_id=$1 AND suite_id=$2 AND deleted_at IS NULL", [projectId, target])).rows).toEqual([]);
      } finally { release(); await deleting; await writing; await observed.end(); }
    }, 15_000);

    it.each(["moveToDefault", "deleteTestcases"])("a later %s deletion sees the completed assignment, without a row/advisory-lock inversion", async (mode) => {
      const target = await suite("Assignment wins");
      if (writer === "duplicate") await setup.query("UPDATE testcases SET suite_id=$2 WHERE id=$1", [testcaseId, target]);
      let entered!: () => void, release!: () => void;
      const assigned = new Promise<void>((resolve) => { entered = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
      let pid = 0;
      const observed = observedPool(async (sql, _result, raw) => {
        if (!pid && (/INSERT INTO testcases/.test(sql) || /UPDATE testcases SET/.test(sql))) {
          pid = Number((await raw("SELECT pg_backend_pid() AS pid")).rows[0].pid); entered(); await gate;
        }
      });
      const writing = writeToSuite(writer, service(observed), target).then(() => null, (error: unknown) => error);
      let deleting: Promise<unknown> | undefined;
      try {
        await assigned; deleting = service().svc.deleteSuite(owner, target, mode).then(() => null, (error: unknown) => error);
        await waitForBlocker(pid); release(); expect(await writing).toBeNull(); expect(await deleting).toBeNull();
        expect((await setup.query("SELECT id FROM testcases WHERE project_id=$1 AND suite_id=$2 AND deleted_at IS NULL", [projectId, target])).rows).toEqual([]);
      } finally { release(); await writing; await deleting; await observed.end(); }
    }, 15_000);
  });

  it.each(["default", "named"])("import revalidates its stale %s suite snapshot while retaining per-row reporting", async (kind) => {
    const target = await suite(`Import ${kind}`); let removed = false;
    const observed = observedPool(async (sql) => {
      if (!removed && sql === "SELECT id, parent_id, name FROM suites WHERE project_id = $1 AND deleted_at IS NULL") {
        removed = true; await service().svc.deleteSuite(owner, target, "moveToDefault");
      }
    });
    const f = service(observed);
    try {
      const result = await f.svc.importTestCases(owner, projectId, {
        ...(kind === "default" ? { defaultSuiteId: target } : {}),
        rows: [{ title: `Import revalidation ${kind}`, ...(kind === "named" ? { suite: `Import ${kind}` } : {}) }],
      });
      expect(removed).toBe(true);
      if (kind === "default") expect(result).toMatchObject({ imported: 0, total: 1, errors: [{ row: 1, message: expect.any(String) }] });
      else {
        expect(result).toMatchObject({ imported: 1, errors: [] });
        const row = (await setup.query("SELECT t.suite_id,s.deleted_at FROM testcases t JOIN suites s ON s.id=t.suite_id WHERE t.project_id=$1 AND t.title=$2", [projectId, `Import revalidation ${kind}`])).rows[0];
        expect(row).toMatchObject({ deleted_at: null }); expect(row.suite_id).not.toBe(target);
      }
      expect((await setup.query("SELECT id FROM testcases WHERE project_id=$1 AND suite_id=$2 AND deleted_at IS NULL", [projectId, target])).rows).toEqual([]);
    } finally { await observed.end(); }
  });

  // These drive the real bounded native Save transaction under either legacy batching setting.
  // Custom fields/tags, queues and activity are declared collaborators, not HTTP authorization proof.
  function zyraFixture(f: ReturnType<typeof service>, batched: boolean) {
    const internals = f.svc as unknown as {
      config: { zyraSetBasedSaveEnabled: boolean };
      zyraProjectCapabilities: (id: string) => Promise<{ testcaseStorage: boolean }>;
      zyraSaveAttempt: (project: string, actor: string, task: string, body: Record<string, unknown>, selected: number[]) => Promise<{ savedCount: number; suiteId: string | null; testcases: Array<{ id: string; suiteId: string | null }> }>;
    };
    internals.config.zyraSetBasedSaveEnabled = batched;
    jest.spyOn(internals, "zyraProjectCapabilities").mockResolvedValue({ testcaseStorage: true });
    return internals;
  }
  async function reviewTask(target: string) {
    return (await setup.query("INSERT INTO ai_generation_requests (project_id,requested_by,provider,user_story,generated_payload) VALUES ($1,$2,'ci','Native Suite save boundary',$3::jsonb) RETURNING id", [projectId, owner, JSON.stringify([{ draft: { title: "Native reviewed draft", suiteId: target } }])])).rows[0].id as string;
  }

  describe.each([false, true])("Zyra exact selected Save with legacy batching flag %s", (batched) => {
    it.each(["valid", "foreign", "deleted", "missing", "malformed"])("requires an exact valid %s Suite assignment or explicit human unassigned choice", async (kind) => {
      const target = kind === "valid" ? root : kind === "foreign"
        ? (await setup.query("INSERT INTO suites (project_id,name) VALUES ($1,'Private review Suite') RETURNING id", [otherProjectId])).rows[0].id
        : kind === "deleted" ? (await setup.query("INSERT INTO suites (project_id,name,deleted_at) VALUES ($1,'Deleted review Suite',now()) RETURNING id", [projectId])).rows[0].id
          : kind === "missing" ? randomUUID() : "not-a-suite-id";
      const task = await reviewTask(target), before = await state(), f = service();
      const reviewed = await f.svc.zyraTask(projectId,owner,task);
      const body = { expectedProposalRevision: reviewed.proposalRevision, suiteId: target };
      if (kind !== "valid") {
        await expect(zyraFixture(f, batched).zyraSaveAttempt(projectId,owner,task,body,[0])).rejects.toMatchObject({status:400});
        expect((await setup.query("SELECT saved_count,save_events FROM ai_generation_requests WHERE id=$1",[task])).rows[0]).toMatchObject({saved_count:0,save_events:[]});
      }
      const result = await zyraFixture(f, batched).zyraSaveAttempt(projectId, owner, task, { ...body, suiteId: kind === "valid" ? target : null }, [0]);
      expect(result).toMatchObject({ savedCount: 1, suiteId: kind === "valid" ? root : null });
      const row = (await setup.query("SELECT * FROM testcases WHERE id=$1", [result.testcases[0].id])).rows[0];
      expect(row).toMatchObject({ project_id: projectId, suite_id: kind === "valid" ? root : null, created_by: owner, updated_by: owner });
      expect((await setup.query("SELECT task_status,saved_count,save_events FROM ai_generation_requests WHERE id=$1", [task])).rows[0]).toMatchObject({ task_status: "done", saved_count: 1, save_events: [expect.objectContaining({ testcaseIds: [row.id] })] });
      expect(await state()).toEqual(before);
    });

    it("holds the deletion mutex from before review-row locks until the reviewed case commits", async () => {
      const target = await suite("Reviewed assignment wins"), task = await reviewTask(target);
      const reviewed = await service().svc.zyraTask(projectId,owner,task);
      let entered!: () => void, release!: () => void;
      const checked = new Promise<void>((resolve) => { entered = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
      let pid = 0;
      const statements: string[] = [];
      const observed = observedPool(async (sql, _result, raw) => {
        statements.push(sql);
        if (!pid && sql.startsWith("SELECT id FROM suites WHERE project_id = $1 AND id = ANY")) {
          pid = Number((await raw("SELECT pg_backend_pid() AS pid")).rows[0].pid); entered(); await gate;
        }
      });
      const writing = zyraFixture(service(observed), batched).zyraSaveAttempt(projectId, owner, task, { suiteId: target, expectedProposalRevision: reviewed.proposalRevision }, [0]).then(() => null, (error: unknown) => error);
      let deleting: Promise<unknown> | undefined;
      try {
        await checked; deleting = service().svc.deleteSuite(owner, target, "moveToDefault").then(() => null, (error: unknown) => error);
        await waitForBlocker(pid); release(); expect(await writing).toBeNull(); expect(await deleting).toBeNull();
        expect(statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBeLessThan(statements.findIndex((sql) => sql.includes("FROM ai_generation_requests") && sql.includes("FOR UPDATE")));
        expect((await setup.query("SELECT id FROM testcases WHERE project_id=$1 AND suite_id=$2 AND deleted_at IS NULL", [projectId, target])).rows).toEqual([]);
      } finally { release(); await writing; await deleting; await observed.end(); }
    }, 15_000);

    it("rolls back the case and review receipt on a late database fault", async () => {
      const task = await reviewTask(root), before = (await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows;
      const reviewed = await service().svc.zyraTask(projectId,owner,task);
      const reviewBefore = (await setup.query("SELECT * FROM ai_generation_requests WHERE id=$1", [task])).rows;
      let failed = false;
      const observed = observedPool(async (sql, result, raw) => {
        if (!failed && /UPDATE ai_generation_requests/.test(sql)) { failed = true; expect(result.rowCount).toBe(1); await raw("SELECT 1 / 0"); }
      });
      try {
        await expect(zyraFixture(service(observed), batched).zyraSaveAttempt(projectId, owner, task, { suiteId: root, expectedProposalRevision: reviewed.proposalRevision }, [0])).rejects.toMatchObject({ code: "22012" });
        expect(failed).toBe(true);
        expect((await setup.query("SELECT * FROM testcases WHERE project_id=$1 ORDER BY id", [projectId])).rows).toEqual(before);
        expect((await setup.query("SELECT * FROM ai_generation_requests WHERE id=$1", [task])).rows).toEqual(reviewBefore);
      } finally { await observed.end(); }
    });
  });

  it.each([false, true])("Zyra staged move preserves official state and revalidates the destination at human Save: %s", async (deleted) => {
    const target = await suite("Direct chat move"), before = await state(); let resolved = false;
    const session = (await setup.query("INSERT INTO zyra_chat_sessions(project_id,user_id,title) VALUES ($1,$2,'Native staged movement') RETURNING id",[projectId,owner])).rows[0].id;
    const observed = observedPool(async (sql) => {
      if (!resolved && sql.startsWith("SELECT id, name FROM suites WHERE project_id = $1 AND id = $2::uuid")) {
        resolved = true; if (deleted) await service().svc.deleteSuite(owner, target, "moveToDefault");
      }
    });
    const f = service(observed);
    const internals = f.svc as unknown as {
      resolveZyraActor: (id: string) => Promise<string>;
      zyraProjectCapabilities: (id: string) => Promise<{ suiteOperations: boolean }>;
      applyZyraChatOperations: (...args: unknown[]) => Promise<{ reviewRequestId: string; proposedCount: number; activity: Array<{ title: string }>; moveBreakdown: Array<{ suiteId: string; count: number }> }>;
    };
    jest.spyOn(internals, "resolveZyraActor").mockResolvedValue(owner);
    jest.spyOn(internals, "zyraProjectCapabilities").mockResolvedValue({ suiteOperations: true });
    try {
      const result = await internals.applyZyraChatOperations(projectId, owner, session, [{ type: "move_to_suite", suiteId: target, testcaseIds: [testcaseId] }]);
      expect(resolved).toBe(true);
      expect(await state()).toEqual(before);
      expect(result.moveBreakdown).toEqual([]);
      expect(result.proposedCount).toBe(1);
      expect(f.activity).not.toHaveBeenCalled();
      const reviewed = await f.svc.zyraTask(projectId,owner,result.reviewRequestId);
      const applying = zyraFixture(f,false).zyraSaveAttempt(projectId,owner,result.reviewRequestId,{expectedProposalRevision:reviewed.proposalRevision},[0]);
      if (deleted) {
        await expect(applying).rejects.toMatchObject({status:400});
        expect(await state()).toEqual(before);
      } else {
        expect(await applying).toMatchObject({savedCount:1});
        expect((await state()).row).toMatchObject({ suite_id: target });
      }
    } finally { await observed.end(); }
  });
});
