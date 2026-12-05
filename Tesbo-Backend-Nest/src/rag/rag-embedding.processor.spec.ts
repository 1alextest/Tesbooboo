/*
 * Unit coverage for RagEmbeddingProcessor — previously none existed for this file at all (grepped
 * before writing: only rag-ai-allocation.spec.ts and rag-retrieval.service.spec.ts cover this
 * module). Added alongside wiring tracedEmbeddingCall into this file's two embedTexts() call
 * sites, per docs/superpowers/specs/2026-09-17-langfuse-embedding-instrumentation-design.md.
 *
 * `./rag-ai-allocation` and `../observability/embedding-trace` are both mocked — this tests the
 * processor's OWN batching/status/error-handling logic and confirms it wires tracedEmbeddingCall
 * correctly, not the real embeddings provider or Langfuse SDK (those are covered by
 * rag-ai-allocation.spec.ts and embedding-trace.spec.ts respectively).
 *
 * tracedEmbeddingCallMock defaults to a transparent pass-through (calls fn() and returns/throws
 * its result), matching the real wrapper's contract — the one property every test here that
 * touches the embeddings call implicitly relies on: tracing must never change what the processor
 * sees back from embedTexts().
 */

const resolveEmbeddingAllocationMock = jest.fn();
const embedTextsMock = jest.fn();
jest.mock("./rag-ai-allocation", () => ({
  resolveEmbeddingAllocation: (...args: unknown[]) => resolveEmbeddingAllocationMock(...args),
  embedTexts: (...args: unknown[]) => embedTextsMock(...args)
}));

interface TracedEmbeddingCtx {
  traceSeed?: string;
  traceId?: string;
  name: string;
  projectId: string;
  organizationId?: string;
  provider: string;
  model: string;
  inputCount: number;
}

const tracedEmbeddingCallMock = jest.fn<Promise<number[][]>, [TracedEmbeddingCtx, () => Promise<number[][]>]>((_ctx, fn) => fn());
jest.mock("../observability/embedding-trace", () => ({
  tracedEmbeddingCall: (ctx: TracedEmbeddingCtx, fn: () => Promise<number[][]>) => tracedEmbeddingCallMock(ctx, fn)
}));

import type { Job } from "bullmq";
import { RagEmbeddingProcessor } from "./rag-embedding.processor";
import { RagChunkingService } from "./rag-chunking.service";
import type { DatabaseService } from "../database/database.service";
import { RAG_EMBEDDING_BATCH_SIZE, RAG_EMBEDDING_DIMENSION, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "./rag.constants";
import { EmbeddingJobPayload, TestcaseEmbeddingJobPayload } from "./rag.types";

const FAKE_ALLOCATION = { provider: "openai", api_key: "sk-test", base_url: null, auth_header_name: null, auth_scheme: null, model: "text-embedding-3-small", dimension: RAG_EMBEDDING_DIMENSION, sendDimensionParam: true };

function vector(fill = 0.1): number[] {
  return new Array(RAG_EMBEDDING_DIMENSION).fill(fill);
}

interface FakeDbOpts {
  source?: Record<string, unknown> | null;
  // Only for the testcase generation controls; distinguish a later locked source from
  // the initial read, and represent a genuinely reusable stored vector.
  testcaseLockedSource?: Record<string, unknown> | null;
  lockedSource?: Record<string, unknown> | null;
  storedKnowledgeChunks?: Array<Record<string, unknown>>;
  existingTestcaseVector?: boolean;
  updates?: Array<{ sql: string; params: unknown[] }>;
  txQueries?: Array<{ sql: string; params: unknown[] }>;
}

function makeDb(opts: FakeDbOpts): DatabaseService {
  const updates = opts.updates ?? [];
  const txQueries = opts.txQueries ?? [];
  // Native document SELECTs always include document_type. Keep explicit null/unknown
  // fixtures intact; the older general-document fixtures omitted this selected column.
  const selectedRows = (sql: string, source: Record<string, unknown> | null | undefined) => !source ? [] : [
    sql.includes("FROM knowledge_documents") && !Object.prototype.hasOwnProperty.call(source, "document_type")
      ? { ...source, document_type: "general" } : source
  ];
  const client = { query: jest.fn((sql: string, params: unknown[] = []) => {
    txQueries.push({ sql, params });
    if (sql.includes("FROM testcases") && sql.includes("FOR UPDATE")) {
      const source = opts.testcaseLockedSource === undefined ? opts.source : opts.testcaseLockedSource;
      return Promise.resolve({ rows: source ? [source] : [] });
    }
    if ((sql.includes("FROM knowledge_documents") || sql.includes("FROM knowledge_files")) && sql.includes("FOR UPDATE")) {
      const locked = opts.lockedSource === undefined ? opts.source : opts.lockedSource;
      return Promise.resolve({ rows: selectedRows(sql, locked) });
    }
    if (sql.includes("SELECT chunk_index, heading_path, content, token_count FROM knowledge_document_chunks")) {
      return Promise.resolve({ rows: opts.storedKnowledgeChunks ?? [] });
    }
    if (sql.includes("SELECT testcase_id FROM testcase_embeddings")) {
      return Promise.resolve({ rows: opts.existingTestcaseVector ? [{ testcase_id: opts.source?.id }] : [] });
    }
    return Promise.resolve({ rows: [] });
  }) };
  return {
    query: jest.fn((sql: string, params: unknown[] = []) => {
      if (sql.trim().startsWith("SELECT") && (sql.includes("FROM knowledge_documents") || sql.includes("FROM knowledge_files") || sql.includes("FROM testcases"))) {
        return Promise.resolve({ rows: selectedRows(sql, opts.source) });
      }
      updates.push({ sql, params });
      return Promise.resolve({ rows: sql.includes("RETURNING id") && opts.source ? [{ id: opts.source.id }] : [] });
    }),
    transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(client))
  } as unknown as DatabaseService;
}

function makeJob<T>(name: string, data: T): Job<T> {
  return { name, data } as Job<T>;
}

describe("RagEmbeddingProcessor malformed provider vectors", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(["knowledge", "testcase"] as const)("rejects a malformed %s embedding before vector writes and leaves retry policy to the job owner", async (kind) => {
    resolveEmbeddingAllocationMock.mockReset();
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    embedTextsMock.mockReset();
    embedTextsMock.mockImplementation(jest.requireActual<typeof import("./rag-ai-allocation")>("./rag-ai-allocation").embedTexts);
    tracedEmbeddingCallMock.mockReset();
    tracedEmbeddingCallMock.mockImplementation((_ctx, fn) => fn());
    const cells: unknown[] = vector();
    cells[0] = "private-vector-context-review-198";
    jest.spyOn(global, "fetch").mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: cells }] })));
    const db = makeDb({ source: kind === "knowledge"
      ? { id: "doc-1", organization_id: "org-1", content: "Enough content for one knowledge chunk to be embedded.", embedding_content_hash: null }
      : { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = kind === "knowledge"
      ? makeJob<EmbeddingJobPayload>("embed-source", { organizationId: "org-1", projectId: "project-1", sourceType: "document", sourceId: "doc-1", reason: "created", generation: "1000" })
      : makeJob<TestcaseEmbeddingJobPayload>(RAG_TESTCASE_EMBEDDING_JOB_NAME, { projectId: "project-1", testcaseId: "tc-1", reason: "created", generation: "1000" });
    await expect(processor.process(job)).rejects.toThrow("AI provider returned invalid embedding data.");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(db.transaction).not.toHaveBeenCalled();
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => /INSERT INTO|embedding_status = 'ready'/.test(String(sql)))).toBe(false);
  });
});

describe("RagEmbeddingProcessor.process — knowledge source (document/file)", () => {
  let chunking: RagChunkingService;

  beforeEach(() => {
    resolveEmbeddingAllocationMock.mockReset();
    embedTextsMock.mockReset();
    tracedEmbeddingCallMock.mockReset();
    tracedEmbeddingCallMock.mockImplementation((_ctx: unknown, fn: () => Promise<number[][]>) => fn());
    chunking = new RagChunkingService();
  });

  const payload: EmbeddingJobPayload = { organizationId: "org-1", projectId: "project-1", sourceType: "document", sourceId: "doc-1", reason: "created", generation: "1000" };

  it("does not mutate a source absent from the queued project and organization", async () => {
    const db = makeDb({ source: null });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));
    expect(embedTextsMock).not.toHaveBeenCalled();
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("UPDATE"))).toBe(false);
  });

  it.each(["user_manual", "policy", "architecture", "security_control", "unknown_future_type", null])("keeps a queued %s document under the exposure hold and never calls the embeddings API", async (documentType) => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "Confidential governed content, long enough to chunk.", embedding_content_hash: null, document_type: documentType } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));
    expect(embedTextsMock).not.toHaveBeenCalled();
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    const statusUpdate = (db.query as jest.Mock).mock.calls.find((c) => String(c[0]).includes("embedding_status = $2"));
    expect(statusUpdate?.[1]).toEqual(["doc-1", "unsupported", "project-1", "org-1", "1000", "Confidential governed content, long enough to chunk.", documentType]);
  });

  it("marks the source unsupported and never calls the embeddings API when there is no extractable text", async () => {
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "   ", embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
  });

  it("marks the source pending (not unsupported) and never calls the embeddings API when there is no usable key", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: null, reason: "No embeddings-capable key." });
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "Some real content here.", embedding_content_hash: null } });
    const updateSpy = (db.query as jest.Mock);
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    const statusUpdate = updateSpy.mock.calls.find((c) => String(c[0]).includes("embedding_status = $2"));
    expect(statusUpdate?.[1]).toEqual(["doc-1", "pending", "project-1", "org-1", "1000", "Some real content here.", "general"]);
    // Operational indexing state must not look like an authored edit: full-row document
    // assertions compare updated_at, and a background attempt used to bump it by milliseconds.
    expect(String(statusUpdate?.[0])).not.toContain("updated_at");
  });

  it("refuses an unbound legacy knowledge job", async () => {
    const db = makeDb({});
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", { ...payload, generation: undefined }));
    expect(db.query).not.toHaveBeenCalled();
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
  });

  it("reuses a complete compatible stored chunk set and restores ready without calling the provider", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const content = "Unchanged knowledge text with enough characters for a valid chunk.";
    const hash = jest.requireActual("crypto").createHash("sha256").update(content).digest("hex");
    const storedKnowledgeChunks = chunking.chunk(content).map(c => ({ chunk_index: c.chunkIndex, heading_path: c.headingPath, content: c.content, token_count: c.tokenCount }));
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content, embedding_content_hash: hash }, storedKnowledgeChunks, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    expect(txQueries[1].params).toEqual(["project-1", "org-1", "document", "doc-1", hash, FAKE_ALLOCATION.model]);
    expect(txQueries[2].sql).toContain("embedding_status = 'ready'");
  });

  it("re-embeds unchanged text when the compatible chunk set is missing or incomplete", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const content = "Unchanged knowledge text with enough characters for a valid chunk.";
    const hash = jest.requireActual("crypto").createHash("sha256").update(content).digest("hex");
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content, embedding_content_hash: hash }, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    expect(txQueries.some(q => q.sql.includes("INSERT INTO knowledge_document_chunks"))).toBe(true);
  });

  it("marks the source unsupported when chunking produces zero chunks", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    // Below RAG_CHUNK_MIN_CHARS, so RagChunkingService.chunk() returns [].
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "hi", embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
  });

  it("wraps the embeddings call with tracedEmbeddingCall, passing a deterministic seed derived from source identity + content hash", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    embedTextsMock.mockResolvedValue([vector()]);
    const content = "A real paragraph of content, long enough to survive chunking easily.";
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content, embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));

    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    const [ctx] = tracedEmbeddingCallMock.mock.calls[0];
    expect(ctx).toMatchObject({ name: "kb-chunk-embedding-batch", projectId: "project-1", organizationId: "org-1", provider: "openai", model: "text-embedding-3-small" });
    expect(String(ctx.traceSeed)).toBe(
      `embed-doc:document:doc-1:${jest.requireActual("crypto").createHash("sha256").update(content).digest("hex")}`
    );
  });

  it("issues one tracedEmbeddingCall per batch when a source chunks into more than RAG_EMBEDDING_BATCH_SIZE pieces, all sharing the same trace seed", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    embedTextsMock.mockImplementation((_alloc: unknown, inputs: string[]) => Promise.resolve(inputs.map(() => vector())));
    const manyChunks = Array.from({ length: RAG_EMBEDDING_BATCH_SIZE + 5 }, (_, i) => ({ chunkIndex: i, headingPath: null, content: `chunk ${i}`, tokenCount: 3 }));
    jest.spyOn(chunking, "chunk").mockReturnValue(manyChunks);
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "irrelevant, chunk() is mocked", embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob("embed-source", payload));

    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(2); // 101 chunks / 96 batch size = 2 batches
    const seeds = tracedEmbeddingCallMock.mock.calls.map((c) => c[0].traceSeed);
    expect(seeds[0]).toBe(seeds[1]); // same job, same trace
  });

  it("propagates a batch embeddings failure unchanged out of the processor — BullMQ's retry/backoff depends on this", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const original = new Error("embeddings provider unreachable");
    tracedEmbeddingCallMock.mockRejectedValue(original);
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "Enough content to chunk normally here.", embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await expect(processor.process(makeJob("embed-source", payload))).rejects.toBe(original);
  });

  it("preserves the prior index and marks a malformed replacement failed, never ready", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector().slice(0, 10)]);
    const db = makeDb({ source: { id: "doc-1", organization_id: "org-1", content: "Enough content to chunk normally here.", embedding_content_hash: "prior-hash" } });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(db.transaction).not.toHaveBeenCalled();
    expect((db.query as jest.Mock).mock.calls.some(([sql, params]) =>
      String(sql).includes("embedding_status = $2") && params[1] === "failed")).toBe(true);
  });

  const basis = { id: "doc-1", organization_id: "org-1", content: "Enough content to chunk normally here.", embedding_content_hash: null, document_type: "general" };

  it.each([
    { ...basis, content: "A changed source, not the submitted provider input." },
    { ...basis, document_type: "policy" },
    { ...basis, organization_id: "foreign-org" },
    null
  ])("refuses to publish when the locked native source no longer matches the provider input (%j)", async (lockedSource) => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: basis, lockedSource, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    expect(txQueries).toHaveLength(1);
    expect(txQueries[0].sql).toContain("FOR UPDATE");
    expect(txQueries[0].params).toEqual(["doc-1", "project-1", "org-1", "1000"]);
    expect(txQueries[0].sql).toContain("embedding_status IN ('queued','processing')");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("embedding_status = 'ready'"))).toBe(false);
  });

  it("replaces chunks and marks the current source ready in the same locked transaction", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: basis, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(txQueries.map(q => q.sql.trim().split(/\s+/)[0])).toEqual(["SELECT", "DELETE", "INSERT", "UPDATE"]);
    expect(txQueries[0].sql).toContain("FOR UPDATE");
    expect(txQueries[3].sql).toContain("embedding_status = 'ready'");
    expect(txQueries[3].params).toEqual(["doc-1", expect.any(String), "project-1", "org-1"]);
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("embedding_status = 'ready'"))).toBe(false);
  });

  it("stops later batches after the native source changes while a prior request is in flight", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const opts: FakeDbOpts = { source: { ...basis } };
    const db = makeDb(opts);
    const chunks = Array.from({ length: RAG_EMBEDDING_BATCH_SIZE + 1 }, (_, i) => ({ chunkIndex: i, headingPath: null, content: "chunk " + i, tokenCount: 3 }));
    jest.spyOn(chunking, "chunk").mockReturnValue(chunks);
    tracedEmbeddingCallMock.mockImplementation(async () => {
      opts.source = { ...basis, content: "Changed during the first batch." };
      return Array.from({ length: RAG_EMBEDDING_BATCH_SIZE }, () => vector());
    });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob("embed-source", payload));
    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe("RagEmbeddingProcessor.process — testcase", () => {
  let chunking: RagChunkingService;
  const payload: TestcaseEmbeddingJobPayload = { projectId: "project-1", testcaseId: "tc-1", reason: "created", generation: "1000" };

  beforeEach(() => {
    resolveEmbeddingAllocationMock.mockReset();
    embedTextsMock.mockReset();
    tracedEmbeddingCallMock.mockReset();
    tracedEmbeddingCallMock.mockImplementation((_ctx: unknown, fn: () => Promise<number[][]>) => fn());
    chunking = new RagChunkingService();
  });

  it("refuses a missing or superseded testcase generation without mutating the row", async () => {
    const db = makeDb({ source: null });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    expect((db.query as jest.Mock).mock.calls).toHaveLength(1);
    expect((db.query as jest.Mock).mock.calls[0][1]).toEqual(["tc-1", "project-1", "1000"]);
    expect((db.query as jest.Mock).mock.calls[0][0]).toContain("embedding_status IN ('queued','processing')");
  });

  it("refuses legacy jobs without a server-issued generation", async () => {
    const db = makeDb({});
    await new RagEmbeddingProcessor(db, chunking).process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, { ...payload, generation: undefined }));
    expect(db.query).not.toHaveBeenCalled();
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
  });

  it("marks the testcase pending (not unsupported) and never calls the embeddings API when there is no usable key", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: null, reason: "No embeddings-capable key." });
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    const statusUpdate = (db.query as jest.Mock).mock.calls.find((c) => String(c[0]).includes("embedding_status = $2"));
    expect(statusUpdate?.[1]).toEqual(["tc-1", "pending", "project-1", "1000", "Login works", "desc", "[]"]);
  });

  it("records embedding progress without touching the authored updated_at", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));

    const statusWrites = (db.query as jest.Mock).mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => sql.includes("embedding_status"));
    expect(statusWrites.length).toBeGreaterThan(0);
    for (const sql of statusWrites) expect(sql).not.toContain("updated_at");
  });

  it("reuses only a current stored vector with matching content and model and restores ready", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const { createHash } = jest.requireActual("crypto");
    const hash = createHash("sha256").update(["Login works", "desc", "[]"].join("\n")).digest("hex");
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: hash }, existingTestcaseVector: true, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
    expect(tracedEmbeddingCallMock).not.toHaveBeenCalled();
    expect(txQueries[0].sql).toContain("FOR UPDATE");
    expect(txQueries[1].params).toEqual(["project-1", "tc-1", hash, FAKE_ALLOCATION.model]);
    expect(txQueries[2].sql).toContain("embedding_status = 'ready'");
  });

  it("re-embeds unchanged text when no compatible stored vector exists", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const hash = jest.requireActual("crypto").createHash("sha256").update(["Login works", "desc", "[]"].join("\n")).digest("hex");
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: hash }, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    expect(txQueries.some(q => q.sql.includes("INSERT INTO testcase_embeddings") && q.params[3] === FAKE_ALLOCATION.model)).toBe(true);
  });

  it.each([null, { id: "tc-1", title: "Changed case", description: "desc", steps: [], embedding_content_hash: null }])(
    "refuses vector publication when the current locked generation or content no longer matches", async locked => {
      resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
      tracedEmbeddingCallMock.mockResolvedValue([vector()]);
      const txQueries: Array<{ sql: string; params: unknown[] }> = [];
      const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null }, testcaseLockedSource: locked, txQueries });
      await new RagEmbeddingProcessor(db, chunking).process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
      expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
      expect(txQueries).toHaveLength(1);
      expect(txQueries[0].sql).toContain("FOR UPDATE");
      expect(txQueries[0].params).toEqual(["tc-1", "project-1", "1000"]);
    }
  );

  it("publishes the vector and ready state atomically under the generation lock", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null }, txQueries });
    await new RagEmbeddingProcessor(db, chunking).process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));
    expect(txQueries.map(q => q.sql.trim().split(/\s+/)[0])).toEqual(["SELECT", "INSERT", "UPDATE"]);
    expect(txQueries[0].sql).toContain("FOR UPDATE");
    expect(txQueries[2].sql).toContain("embedding_status = 'ready'");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("INSERT INTO testcase_embeddings"))).toBe(false);
  });

  it("wraps the single embeddings call with tracedEmbeddingCall, seeded from testcaseId + content hash", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector()]);
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload));

    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    const [ctx] = tracedEmbeddingCallMock.mock.calls[0];
    expect(ctx).toMatchObject({ name: "testcase-embedding", projectId: "project-1", provider: "openai", model: "text-embedding-3-small", inputCount: 1 });
    expect(String(ctx.traceSeed)).toMatch(/^embed-testcase:tc-1:/);
  });

  it("marks the testcase failed (not thrown) when the returned vector has the wrong dimension", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    tracedEmbeddingCallMock.mockResolvedValue([vector().slice(0, 10)]);
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await expect(processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload))).resolves.toBeUndefined();
    const statusUpdate = (db.query as jest.Mock).mock.calls.find((c) => String(c[0]).includes("embedding_status = $2") && (c[1] as unknown[]).includes("failed"));
    expect(statusUpdate).toBeTruthy();
  });

  it("propagates an embeddings failure unchanged out of the processor — BullMQ's retry/backoff depends on this", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "ok" });
    const original = new Error("embeddings provider unreachable");
    tracedEmbeddingCallMock.mockRejectedValue(original);
    const db = makeDb({ source: { id: "tc-1", title: "Login works", description: "desc", steps: [], embedding_content_hash: null } });
    const processor = new RagEmbeddingProcessor(db, chunking);
    await expect(processor.process(makeJob(RAG_TESTCASE_EMBEDDING_JOB_NAME, payload))).rejects.toBe(original);
  });
});

describe("RagEmbeddingProcessor.onFailed", () => {
  beforeEach(() => {
    tracedEmbeddingCallMock.mockReset();
  });

  it("marks only the current nonterminal knowledge generation failed once retries are exhausted", async () => {
    const db = makeDb({});
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = { data: { organizationId: "org-1", projectId: "project-1", sourceType: "document", sourceId: "doc-1", reason: "created", generation: "1000" }, attemptsMade: 3, opts: { attempts: 3 }, name: "embed-source" } as unknown as Job<EmbeddingJobPayload>;
    await processor.onFailed(job);
    const statusUpdate = (db.query as jest.Mock).mock.calls.find((c) => (c[1] as unknown[])?.includes?.("failed"));
    expect(statusUpdate).toBeTruthy();
    expect(statusUpdate?.[0]).toContain("organization_id=$4 AND is_deleted=false");
    expect(statusUpdate?.[0]).toContain("document_type IN ('general','requirement_note','test_data_note','api_note','release_note','skill','ai_memory')");
    expect(statusUpdate?.[0]).toContain("(extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text=$5");
    expect(statusUpdate?.[0]).toContain("embedding_status IN ('queued','processing')");
    expect(statusUpdate?.[1]).toEqual(["doc-1", "failed", "project-1", "org-1", "1000"]);
  });

  it("ignores legacy knowledge terminal callbacks", async () => {
    const db = makeDb({});
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = { data: { organizationId: "org-1", projectId: "project-1", sourceType: "document", sourceId: "doc-1", reason: "created" }, attemptsMade: 3, opts: { attempts: 3 }, name: "embed-source" } as unknown as Job<EmbeddingJobPayload>;
    await processor.onFailed(job);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("does nothing while retry attempts remain", async () => {
    const db = makeDb({});
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = { data: { organizationId: "org-1", projectId: "project-1", sourceType: "document", sourceId: "doc-1", reason: "created", generation: "1000" }, attemptsMade: 1, opts: { attempts: 3 }, name: "embed-source" } as unknown as Job<EmbeddingJobPayload>;
    await processor.onFailed(job);
    expect((db.query as jest.Mock)).not.toHaveBeenCalled();
  });

  it("marks a testcase failed once retry attempts are exhausted", async () => {
    const db = makeDb({});
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = { data: { projectId: "project-1", testcaseId: "tc-1", reason: "created", generation: "1000" }, attemptsMade: 3, opts: { attempts: 3 }, name: RAG_TESTCASE_EMBEDDING_JOB_NAME } as unknown as Job<TestcaseEmbeddingJobPayload>;
    await processor.onFailed(job);
    const statusUpdate = (db.query as jest.Mock).mock.calls.find((c) => (c[1] as unknown[])?.includes?.("failed"));
    expect(statusUpdate).toBeTruthy();
    expect(statusUpdate?.[0]).toContain("project_id = $3 AND deleted_at IS NULL");
    expect(statusUpdate?.[0]).toContain("(extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text = $4");
    expect(statusUpdate?.[0]).toContain("embedding_status IN ('queued','processing')");
    expect(statusUpdate?.[1]).toEqual(["tc-1", "failed", "project-1", "1000"]);
  });

  it("ignores unbound legacy terminal callbacks", async () => {
    const db = makeDb({});
    const processor = new RagEmbeddingProcessor(db, new RagChunkingService());
    const job = { data: { projectId: "project-1", testcaseId: "tc-1", reason: "created" }, attemptsMade: 3, opts: { attempts: 3 }, name: RAG_TESTCASE_EMBEDDING_JOB_NAME } as unknown as Job<TestcaseEmbeddingJobPayload>;
    await processor.onFailed(job);
    expect(db.query).not.toHaveBeenCalled();
  });
});
