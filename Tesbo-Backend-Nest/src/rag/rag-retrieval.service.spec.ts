/*
 * Unit coverage for RagRetrievalService — previously none existed for this file at all (grepped
 * before writing: only rag-ai-allocation.spec.ts covers this module). Written alongside the
 * relevance-floor / confidence-signal work (RAG_MIN_SIMILARITY / RAG_CONFIDENT_SIMILARITY,
 * rag.constants.ts): budgetToItems previously took the top RAG_MAX_SOURCES fused results
 * unconditionally, with no minimum similarity — a weak-match pool filled the context budget exactly
 * like a strong one, which the docs traced back to as a real contributor to generic-sounding
 * answers that technically cite a source.
 *
 * `./rag-ai-allocation` is mocked (resolveEmbeddingAllocation / embedTexts) rather than driving a
 * real embeddings call — this tests RagRetrievalService's OWN filtering/fusion/scoring logic given
 * a controlled set of raw cosine-similarity scores, not the embeddings provider integration.
 */

const resolveEmbeddingAllocationMock = jest.fn();
const embedTextsMock = jest.fn();
jest.mock("./rag-ai-allocation", () => ({
  resolveEmbeddingAllocation: (...args: unknown[]) => resolveEmbeddingAllocationMock(...args),
  embedTexts: (...args: unknown[]) => embedTextsMock(...args)
}));

// Transparent by default (calls fn() and returns its result) — matches tracedEmbeddingCall's real
// pass-through contract when tracing is off, which is always true in this unit-test environment.
// Mocked so a handful of tests below can assert the trace context this service forwards, without
// re-testing tracedEmbeddingCall's own behaviour (that's embedding-trace.spec.ts's job).
interface TracedEmbeddingCtx {
  traceId?: string | null;
  traceSeed?: string | null;
  name: string;
  projectId: string;
  provider: string;
  model: string;
  inputCount: number;
}
const tracedEmbeddingCallMock = jest.fn<Promise<number[][]>, [TracedEmbeddingCtx, () => Promise<number[][]>]>((_ctx, fn) => fn());
jest.mock("../observability/embedding-trace", () => ({
  tracedEmbeddingCall: (ctx: TracedEmbeddingCtx, fn: () => Promise<number[][]>) => tracedEmbeddingCallMock(ctx, fn)
}));

import { RagRetrievalService } from "./rag-retrieval.service";
import { Logger } from "@nestjs/common";
import type { DatabaseService } from "../database/database.service";
import { RAG_CONFIDENT_SIMILARITY, RAG_GENERATION_CHAR_BUDGET, RAG_MAX_SOURCES, RAG_MIN_SIMILARITY, RAG_PASSAGE_CHARS, TESTCASE_SIMILARITY_THRESHOLD } from "./rag.constants";

type AnnRow = { source_version_id?: string | null; source_type: string; source_id: string; heading_path: string | null; content: string; title: string; cosine_similarity: number };
type FtsRow = { source_version_id?: string | null; id: string; title: string; content: string; rank: number };

// Stand-in for Postgres's 'english' lexing (keywordQuery's tsvector_to_array call): lowercased words,
// no stemming. Good enough for these specs, which exercise the service's own logic rather than
// Postgres's stemmer — the e2e suite runs the real one.
const STOPWORDS = new Set(["for", "the", "a", "an", "of", "to", "and", "is", "are", "with", "after", "on", "in", "from"]);
function lexemes(text: string): string[] {
  return Array.from(new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1 && !STOPWORDS.has(word))));
}

// Passage ranking stand-in: a chunk's rank is how many of the query's lexemes it contains.
function rankRows(params: unknown[]): Array<{ s: number; c: number; rank: number }> {
  const [sourceIdx, chunkIdx, bodies, tsquery] = params as [number[], number[], string[], string];
  const terms = String(tsquery).split("|").map((part) => part.trim().replace(/^'|'$/g, ""));
  return bodies.map((body, i) => ({ s: sourceIdx[i], c: chunkIdx[i], rank: terms.filter((term) => lexemes(body).includes(term)).length }));
}

function makeDb(annRows: AnnRow[], ftsDocRows: FtsRow[] = [], ftsFileRows: FtsRow[] = []): DatabaseService {
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes("tsvector_to_array")) return Promise.resolve({ rows: [{ terms: lexemes(String(params[0])), boilerplate: lexemes(String(params[1])) }] });
    if (sql.includes("AS x(s, c, body)")) return Promise.resolve({ rows: rankRows(params) });
    if (sql.includes("knowledge_document_chunks")) return Promise.resolve({ rows: annRows });
    if (sql.includes("FROM knowledge_documents")) return Promise.resolve({ rows: ftsDocRows });
    if (sql.includes("FROM knowledge_files")) return Promise.resolve({ rows: ftsFileRows });
    return Promise.resolve({ rows: [] });
  });
  return { query } as unknown as DatabaseService;
}

const FAKE_ALLOCATION = { provider: "openai", api_key: "sk-test", base_url: null, auth_header_name: null, auth_scheme: null, model: "text-embedding-3-small", dimension: 1024, sendDimensionParam: true };

describe("RagRetrievalService.retrieveWithDiagnostics", () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => {
    resolveEmbeddingAllocationMock.mockReset();
    embedTextsMock.mockReset();
    tracedEmbeddingCallMock.mockClear();
    tracedEmbeddingCallMock.mockImplementation((_ctx, fn) => fn());
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "Using the project's openai key for embeddings." });
    embedTextsMock.mockResolvedValue([[0.1, 0.2, 0.3]]);
  });

  it("binds ANN joins to their native project and current source text without widening governed context", async () => {
    const db = makeDb([]);
    const svc = new RagRetrievalService(db);
    await svc.retrieveWithDiagnostics("project-1", "synthetic login request");
    await svc.findSimilarTestcases("project-1", "synthetic login request");
    const sqls = (db.query as jest.Mock).mock.calls.map(([sql]) => String(sql));
    const kb = sqls.find(sql => sql.includes("FROM knowledge_document_chunks"))!;
    expect(kb).toContain("d.project_id = c.project_id AND d.organization_id = c.organization_id");
    expect(kb).toContain("f.project_id = c.project_id AND f.organization_id = c.organization_id");
    expect(kb).toContain("d.document_type IN ('general','requirement_note','test_data_note','api_note','release_note','skill')");
    expect(kb).toContain("d.document_type = 'ai_memory'");
    expect(kb).toContain("reviewed.snapshot_kind = 'approved'");
    expect(kb).toContain("c.content_hash = encode(sha256(convert_to(btrim(COALESCE(d.content_text");
    expect(kb).toContain("c.content_hash = encode(sha256(convert_to(btrim(COALESCE(f.extracted_text");
    expect(sqls.find(sql => sql.includes("FROM testcase_embeddings"))).toContain("t.project_id = e.project_id");
    const fts = sqls.find(sql => sql.includes("FROM knowledge_documents") && sql.includes("ts_rank"))!;
    expect(fts).toContain("knowledge_documents.document_type IN ('general','requirement_note','test_data_note','api_note','release_note','skill')");
    expect(fts).toContain("knowledge_documents.document_type = 'ai_memory'");
    expect(fts).toContain("reviewed.snapshot_kind = 'approved'");
    expect(fts).not.toContain("c.content_hash");
  });

  it("retains the version of the passages returned when parallel keyword and semantic reads saw different versions", async () => {
    const db = makeDb(
      [{ ...annRow("shared", 0.98), source_version_id: "semantic-version" }],
      [
        { id: "shared", title: "Shared", content: "later keyword passage", rank: 1, source_version_id: "later-version" },
        { id: "keyword", title: "Keyword only", content: "session timeout", rank: 0.8, source_version_id: "keyword-version" },
        { id: "ordinary", title: "Unversioned", content: "session rule", rank: 0.5 }
      ]
    );
    const { items } = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "session timeout");
    expect(items.map(item => item.citation.sourceId).sort()).toEqual(["keyword", "ordinary", "shared"]);
    expect(items.find(item => item.citation.sourceId === "shared")).toMatchObject({
      content: "content for shared", citation: { versionId: "semantic-version" }
    });
    expect(items.find(item => item.citation.sourceId === "keyword")?.citation.versionId).toBe("keyword-version");
    expect(items.find(item => item.citation.sourceId === "ordinary")?.citation).not.toHaveProperty("versionId");
  });

  it.each([
    { semanticVersion: "v1", keywordVersion: "v1", winner: "shared" },
    { semanticVersion: "v1", keywordVersion: "v2", winner: "semantic-leader" },
    { semanticVersion: "v1", keywordVersion: null, winner: "semantic-leader" },
    { semanticVersion: null, keywordVersion: "v2", winner: "semantic-leader" },
    { semanticVersion: null, keywordVersion: null, winner: "shared" }
  ])("selects $winner for one slot with semantic revision $semanticVersion and keyword revision $keywordVersion", async ({
    semanticVersion, keywordVersion, winner
  }) => {
    const db = makeDb(
      [annRow("semantic-leader", 0.99), { ...annRow("shared", 0.98), source_version_id: semanticVersion }],
      [{ id: "shared", title: "Shared", content: "keyword passage", rank: 1, source_version_id: keywordVersion }]
    );
    const { items } = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "session timeout", { maxSources: 1 });
    expect(items.map(item => item.citation.sourceId)).toEqual([winner]);
    expect(items[0].content).toBe(`content for ${winner}`);
  });

  it("binds both ANN searches to the selected embedding model without restricting FTS", async () => {
    const db = makeDb([]);
    const svc = new RagRetrievalService(db);
    await svc.retrieveWithDiagnostics("project-1", "synthetic login request");
    await svc.findSimilarTestcases("project-1", "synthetic login request");
    await svc.findSimilarTestcases("project-1", "synthetic login request", { excludeTestcaseId: "case-1" });
    const calls = (db.query as jest.Mock).mock.calls;
    const kb = calls.find(([sql]) => String(sql).includes("FROM knowledge_document_chunks"))!;
    expect(kb[0]).toContain("c.embedding_model = $3");
    expect(kb[1]).toEqual(["project-1", expect.any(String), FAKE_ALLOCATION.model]);
    const cases = calls.filter(([sql]) => String(sql).includes("FROM testcase_embeddings"));
    expect(cases).toHaveLength(2);
    expect(cases[0][0]).toContain("e.embedding_model = $3");
    expect(cases[0][1]).toEqual(["project-1", expect.any(String), FAKE_ALLOCATION.model]);
    expect(cases[1][0]).toContain("e.testcase_id != $4");
    expect(cases[1][1]).toEqual(["project-1", expect.any(String), FAKE_ALLOCATION.model, "case-1"]);
    for (const [sql] of calls.filter(([sql]) => String(sql).includes("ts_rank") && String(sql).includes("search_vector"))) {
      expect(sql).not.toContain("embedding_model");
    }
  });

  it("an actual embedding failure stays private and does not claim a completed semantic search", async () => {
    const privateDetail = "synthetic-private-rag-provider-context";
    const actual = jest.requireActual<typeof import("./rag-ai-allocation")>("./rag-ai-allocation");
    embedTextsMock.mockImplementation(actual.embedTexts);
    jest.spyOn(global, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: { message: privateDetail } }), { status: 500 }));
    const warning = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const db = makeDb([]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "synthetic login request", { traceSeed: "turn-1" });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ items: [], semanticSearchRan: false, topScore: null, confidence: "none" });
    expect(result.reason).toBe("Using the project's openai key for embeddings. Semantic search unavailable.");
    expect(JSON.stringify({ result, warnings: warning.mock.calls })).not.toContain(privateDetail);
    expect(warning).toHaveBeenCalledWith("Semantic search unavailable.");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("knowledge_document_chunks"))).toBe(false);
    expect(tracedEmbeddingCallMock).toHaveBeenCalledWith(expect.objectContaining({ name: "kb-query-embedding", traceSeed: "turn-1" }), expect.any(Function));
  });

  it("rejects malformed provider vectors before either ANN consumer issues a vector query", async () => {
    const privateDetail = "private-vector-context-review-198";
    const actual = jest.requireActual<typeof import("./rag-ai-allocation")>("./rag-ai-allocation");
    embedTextsMock.mockImplementation(actual.embedTexts);
    jest.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [privateDetail] }] })));
    const warning = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const db = makeDb([]);
    const svc = new RagRetrievalService(db);
    const knowledge = await svc.retrieveWithDiagnostics("project-1", "synthetic login request", { traceSeed: "turn-1" });
    const testcases = await svc.findSimilarTestcases("project-1", "synthetic login request", { traceSeed: "turn-2" });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(knowledge).toMatchObject({ items: [], semanticSearchRan: false, topScore: null, confidence: "none" });
    expect(testcases).toMatchObject({ matches: [], semanticSearchRan: false });
    expect(knowledge.reason).toBe("Using the project's openai key for embeddings. Semantic search unavailable.");
    expect(testcases.reason).toBe("Using the project's openai key for embeddings.");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("$2::vector"))).toBe(false);
    expect(JSON.stringify({ knowledge, testcases, queries: (db.query as jest.Mock).mock.calls, warnings: warning.mock.calls })).not.toContain(privateDetail);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls[0][0]).toBe("Semantic search unavailable.");
    expect(warning.mock.calls[1][0]).toContain("AI provider returned invalid embedding data.");
    expect(tracedEmbeddingCallMock).toHaveBeenCalledWith(expect.objectContaining({ name: "kb-query-embedding", traceSeed: "turn-1" }), expect.any(Function));
    expect(tracedEmbeddingCallMock).toHaveBeenCalledWith(expect.objectContaining({ name: "testcase-query-embedding", traceSeed: "turn-2" }), expect.any(Function));
  });

  function annRow(id: string, score: number): AnnRow {
    return { source_type: "document", source_id: id, heading_path: null, content: `content for ${id}`, title: `Doc ${id}`, cosine_similarity: score };
  }

  it("excludes a semantic match below RAG_MIN_SIMILARITY, even though it would otherwise rank within RAG_MAX_SOURCES", async () => {
    const svc = new RagRetrievalService(makeDb([annRow("strong", 0.9), annRow("weak", RAG_MIN_SIMILARITY - 0.05)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "how does login work");
    const ids = result.items.map((item) => item.citation.sourceId);
    expect(ids).toContain("strong");
    expect(ids).not.toContain("weak");
  });

  it("keeps a match that clears the floor even if it is not a confident one", async () => {
    const belowConfident = RAG_MIN_SIMILARITY + (RAG_CONFIDENT_SIMILARITY - RAG_MIN_SIMILARITY) / 2;
    const svc = new RagRetrievalService(makeDb([annRow("plausible", belowConfident)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "how does login work");
    expect(result.items.map((item) => item.citation.sourceId)).toContain("plausible");
    expect(result.confidence).toBe("weak");
  });

  it("reports topScore and 'none' confidence honestly when every candidate is filtered out — distinct from nothing having been searched at all", async () => {
    const svc = new RagRetrievalService(makeDb([annRow("too-weak", 0.12)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "unrelated query");
    expect(result.items).toEqual([]);
    // The real, honest score is still reported — "we searched and the best match scored 0.12" is
    // meaningfully different from "no candidates existed", even though both end up confidence "none".
    expect(result.topScore).toBeCloseTo(0.12);
    expect(result.confidence).toBe("none");
    expect(result.semanticSearchRan).toBe(true);
  });

  it("reports 'strong' confidence and the real topScore for a genuinely well-matched query — the regression case", async () => {
    const svc = new RagRetrievalService(makeDb([annRow("a", 0.92), annRow("b", 0.4)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "a specific, well-covered feature");
    expect(result.confidence).toBe("strong");
    expect(result.topScore).toBeCloseTo(0.92);
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["a"]);
    expect(result.items[0].content).toContain("content for a");
  });

  // One long ticket owning most of the ANN candidates used to fill the whole budget by itself, so the
  // drafting call saw that one ticket — every generated case cited it, however many were relevant.
  it("a source with many matching chunks does not crowd every other relevant source out of the context", async () => {
    const chunk = (id: string, score: number, n: number): AnnRow => ({ source_type: "document", source_id: id, heading_path: null, content: `${id} passage ${n} `.padEnd(1500, "x"), title: `Ticket ${id}`, cosine_similarity: score });
    const big = Array.from({ length: 10 }, (_, n) => chunk("big", 0.8 - n * 0.001, n));
    const svc = new RagRetrievalService(makeDb([...big, chunk("second", 0.7, 0), chunk("third", 0.69, 0)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "employee api endpoints", { charBudget: RAG_GENERATION_CHAR_BUDGET });
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["big", "second", "third"]);
    for (const item of result.items) expect(item.content.length).toBeLessThanOrEqual(RAG_PASSAGE_CHARS + 3);
  });

  it("ranks a source once, by its best chunk — having more matching chunks does not outrank a better match", async () => {
    const row = (id: string, score: number, n: number): AnnRow => ({ source_type: "document", source_id: id, heading_path: null, content: `${id} ${n}`, title: id, cosine_similarity: score });
    const many = Array.from({ length: 5 }, (_, n) => row("many", 0.8 - n * 0.01, n));
    const svc = new RagRetrievalService(makeDb([row("best", 0.9, 0), ...many]));
    const result = await svc.retrieveWithDiagnostics("project-1", "employee api endpoints");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["best", "many"]);
  });

  it("with the generation budget, every one of RAG_MAX_SOURCES full-passage sources reaches the context", async () => {
    const rows = Array.from({ length: RAG_MAX_SOURCES }, (_, i): AnnRow => ({ source_type: "document", source_id: `t${i}`, heading_path: null, content: `t${i} `.padEnd(RAG_PASSAGE_CHARS, "y"), title: `t${i}`, cosine_similarity: 0.9 - i * 0.01 }));
    const svc = new RagRetrievalService(makeDb(rows));
    const result = await svc.retrieveWithDiagnostics("project-1", "employee api endpoints", { charBudget: RAG_GENERATION_CHAR_BUDGET });
    expect(result.items).toHaveLength(RAG_MAX_SOURCES);
    expect(result.items.every((item) => !item.content.endsWith("..."))).toBe(true);
  });

  it("keeps valid keyword results and reports an unavailable semantic search when the embedding provider fails", async () => {
    const privateDetail = "private-provider-context";
    embedTextsMock.mockRejectedValue(new Error(privateDetail));
    const warning = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const db = makeDb([], [{ id: "kw-doc", title: "Keyword match", content: "matched by text", rank: 0.5 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["kw-doc"]);
    expect(result).toMatchObject({ confidence: "weak", semanticSearchRan: false, topScore: null });
    expect(result.reason).toContain("Semantic search unavailable.");
    expect(JSON.stringify({ result, warnings: warning.mock.calls })).not.toContain(privateDetail);
  });

  function rejectQueries(db: DatabaseService, ...patterns: string[]): void {
    const query = db.query as jest.Mock;
    const original = query.getMockImplementation()!;
    query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (patterns.some((pattern) => sql.includes(pattern))) return Promise.reject(new Error("private-database-context"));
      return original(sql, params);
    });
  }

  it("keeps ANN and file matches if the document keyword path fails", async () => {
    const db = makeDb([annRow("ann-doc", 0.93)], [], [{ id: "kw-file", title: "File", content: "matching file", rank: 0.7 }]);
    rejectQueries(db, "FROM knowledge_documents");
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(expect.arrayContaining(["ann-doc", "kw-file"]));
    expect(result).toMatchObject({ confidence: "strong", semanticSearchRan: true, topScore: 0.93 });
    expect(result.reason).toContain("Document keyword search unavailable.");
    expect(result.reason).not.toContain("File keyword search unavailable.");
    expect(result.reason).not.toContain("private-database-context");
  });

  it("keeps valid documents when the file keyword path fails", async () => {
    const db = makeDb([], [{ id: "kw-doc", title: "Keyword match", content: "matched by text", rank: 0.5 }]);
    rejectQueries(db, "FROM knowledge_files");
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["kw-doc"]);
    expect(result).toMatchObject({ semanticSearchRan: true, confidence: "weak" });
    expect(result.reason).toContain("File keyword search unavailable.");
  });

  it("keeps keyword results when the allocation lookup itself fails", async () => {
    resolveEmbeddingAllocationMock.mockRejectedValue(new Error("private-allocation-context"));
    const db = makeDb([], [{ id: "kw-doc", title: "Keyword match", content: "matched by text", rank: 0.5 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["kw-doc"]);
    expect(result).toMatchObject({ semanticSearchRan: false, confidence: "weak", topScore: null, reason: "Embedding allocation unavailable." });
    expect(embedTextsMock).not.toHaveBeenCalled();
  });

  it("keeps ANN results when keyword preparation fails rather than claiming no terms", async () => {
    const db = makeDb([annRow("ann-doc", 0.93)]);
    rejectQueries(db, "tsvector_to_array");
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["ann-doc"]);
    expect(result.semanticSearchRan).toBe(true);
    expect(result.reason).toContain("Keyword query preparation unavailable.");
    expect(result.reason).not.toContain("no content terms");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("FROM knowledge_documents"))).toBe(false);
  });

  it("distinguishes both failed paths from a completed empty bounded search", async () => {
    const failed = makeDb([]);
    rejectQueries(failed, "knowledge_document_chunks", "FROM knowledge_documents", "FROM knowledge_files");
    const failure = await new RagRetrievalService(failed).retrieveWithDiagnostics("project-1", "some query");
    const empty = await new RagRetrievalService(makeDb([])).retrieveWithDiagnostics("project-1", "some query");
    expect(failure.items).toEqual([]);
    expect(failure).toMatchObject({ semanticSearchRan: false, confidence: "none", topScore: null });
    expect(failure.reason).toContain("Semantic search unavailable.");
    expect(failure.reason).toContain("Document keyword search unavailable.");
    expect(failure.reason).toContain("File keyword search unavailable.");
    expect(empty).toMatchObject({ items: [], semanticSearchRan: true, confidence: "none", topScore: null });
    expect(empty.reason).not.toContain("unavailable");
  });

  it("does not claim ANN ran if the embedding call returns no vector", async () => {
    embedTextsMock.mockResolvedValue([]);
    const db = makeDb([], [{ id: "kw-doc", title: "Keyword match", content: "matched by text", rank: 0.5 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toEqual(["kw-doc"]);
    expect(result.semanticSearchRan).toBe(false);
    expect(result.reason).toContain("Semantic search unavailable.");
    expect((db.query as jest.Mock).mock.calls.some(([sql]) => String(sql).includes("knowledge_document_chunks"))).toBe(false);
  });

  // Previously asserted "none" here. Changed deliberately with the exact-value grounding fix: a
  // keyword hit must now cover a real share of the request's content terms (ftsSearch), so it IS a
  // loose match — and "none" made the drafting prompt write from general practice even when the
  // matched document stated the requirement outright. No embeddings key is every workspace today,
  // so this was the common path, not an edge case.
  it("reports confidence 'weak' (a keyword match, not 'nothing found') when there is no embeddings key at all — FTS-only degradation", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: null, reason: "No embeddings-capable key." });
    const db = makeDb([], [{ id: "kw-doc", title: "Keyword match", content: "matched by text", rank: 0.5 }]);
    const svc = new RagRetrievalService(db);
    const result = await svc.retrieveWithDiagnostics("project-1", "some query");
    expect(result.items.map((item) => item.citation.sourceId)).toContain("kw-doc");
    expect(result.semanticSearchRan).toBe(false);
    expect(result.confidence).toBe("weak");
    expect(result.topScore).toBeNull();
    expect(embedTextsMock).not.toHaveBeenCalled();
  });

  it("never throws for an empty query", async () => {
    const svc = new RagRetrievalService(makeDb([]));
    const result = await svc.retrieveWithDiagnostics("project-1", "   ");
    expect(result).toEqual({ items: [], semanticSearchRan: false, reason: "Empty query.", topScore: null, confidence: "none" });
  });

  it("forwards a supplied traceSeed/traceId to the query-embedding call unchanged, without affecting the result", async () => {
    const svc = new RagRetrievalService(makeDb([annRow("a", 0.9)]));
    const result = await svc.retrieveWithDiagnostics("project-1", "query", { traceSeed: "seed-123", traceId: undefined });
    expect(result.items.map((i) => i.citation.sourceId)).toEqual(["a"]);
    expect(tracedEmbeddingCallMock).toHaveBeenCalledTimes(1);
    const [ctx] = tracedEmbeddingCallMock.mock.calls[0];
    expect(ctx).toMatchObject({ name: "kb-query-embedding", projectId: "project-1", traceSeed: "seed-123", provider: "openai", model: "text-embedding-3-small" });
  });

  it("produces an identical result whether or not a trace anchor is supplied — tracing is purely additive", async () => {
    const svcNoTrace = new RagRetrievalService(makeDb([annRow("a", 0.9)]));
    const withoutTrace = await svcNoTrace.retrieveWithDiagnostics("project-1", "query");
    const svcWithTrace = new RagRetrievalService(makeDb([annRow("a", 0.9)]));
    const withTrace = await svcWithTrace.retrieveWithDiagnostics("project-1", "query", { traceId: "turn-trace-1" });
    expect(withTrace).toEqual(withoutTrace);
  });
});

/*
 * Keyword retrieval and passage selection — the half that runs in every workspace without an
 * embeddings key (which, at the time of writing, is every workspace). Two defects lived here, both
 * behind "[Zyra] Knowledge Base exact-value/requirement grounding": plainto_tsquery ANDed every word
 * of the request ("generate", "test", "cases" …) so realistic requests matched nothing, and a
 * matched document contributed only its first 1500 characters, so a requirement stated later
 * never reached the model.
 */
describe("RagRetrievalService keyword retrieval and passage selection", () => {
  beforeEach(() => {
    resolveEmbeddingAllocationMock.mockReset();
    embedTextsMock.mockReset();
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: null, reason: "No embeddings-capable key." });
  });

  // Several distinct sections so the chunker splits it; the requirement sits well past char 1500.
  const filler = (label: string) => `${label} ${"general onboarding narrative with nothing specific in it ".repeat(30)}`;
  const LONG_DOC = [
    "# Overview",
    filler("Introduction."),
    "# Billing",
    filler("Invoices."),
    "# Session policy",
    "An authenticated session expires after 20 minutes of inactivity and the user is returned to the sign-in page.",
    "# Appendix",
    filler("History.")
  ].join("\n\n");

  function ftsSqlCalls(db: DatabaseService) {
    return (db.query as jest.Mock).mock.calls.filter(([sql]) => String(sql).includes("FROM knowledge_documents"));
  }

  it("searches on the request's content terms with OR semantics, dropping request boilerplate", async () => {
    const db = makeDb([], []);
    await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "Generate test cases for session timeout");
    const [[sql, params]] = ftsSqlCalls(db);
    expect(sql).not.toContain("plainto_tsquery");
    // "generate", "test", "cases" describe the request, not the product — they must not be required
    // (AND) nor match on their own (OR).
    expect(params[1]).toBe("'session' | 'timeout'");
    expect(params[2]).toEqual(["'session'", "'timeout'"]);
  });

  it("requires half the content terms to match, capped so a long pasted story can still match", async () => {
    const db = makeDb([], []);
    const svc = new RagRetrievalService(db);
    await svc.retrieveWithDiagnostics("project-1", "session timeout");
    await svc.retrieveWithDiagnostics("project-1", "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima");
    const [[, twoTerms], [, manyTerms]] = ftsSqlCalls(db);
    expect(twoTerms[3]).toBe(1);
    expect(manyTerms[3]).toBe(3);
  });

  it("skips keyword search entirely when the request is nothing but boilerplate", async () => {
    const db = makeDb([], [{ id: "kw-doc", title: "Anything", content: "anything", rank: 0.5 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "generate test cases");
    expect(ftsSqlCalls(db)).toHaveLength(0);
    expect(result.items).toEqual([]);
    expect(result.confidence).toBe("none");
  });

  it("sends the passage that states the requirement, not the document's opening, for a long keyword-matched document", async () => {
    expect(LONG_DOC.indexOf("20 minutes")).toBeGreaterThan(1500);
    const db = makeDb([], [{ id: "policy", title: "Portal handbook", content: LONG_DOC, rank: 0.4 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "write test cases for session expiry after inactivity");
    expect(result.items).toHaveLength(1);
    expect(result.items[0].content).toContain("expires after 20 minutes of inactivity");
    expect(result.items[0].content).not.toContain("Introduction.");
    expect(result.items[0].citation.headingPath).toBe("Session policy");
    expect(result.items[0].content.length).toBeLessThanOrEqual(RAG_PASSAGE_CHARS);
  });

  it("passes a short keyword-matched document through whole", async () => {
    const content = "Passwords must be 8 to 64 characters and may not reuse the last 5 passwords.";
    const db = makeDb([], [{ id: "pw", title: "Password rules", content, rank: 0.4 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "password validation");
    expect(result.items[0].content).toBe(content);
  });

  it("falls back to the opening when no passage matches (e.g. the hit was on the title only)", async () => {
    const db = makeDb([], [{ id: "policy", title: "Session policy", content: LONG_DOC, rank: 0.4 }]);
    const result = await new RagRetrievalService(db).retrieveWithDiagnostics("project-1", "zzqx");
    expect(result.items[0].content).toBe(LONG_DOC.slice(0, RAG_PASSAGE_CHARS));
  });

  it("focusOnQuery narrows explicitly chosen documents to the relevant passage, and keeps the opening with no query", async () => {
    const svc = new RagRetrievalService(makeDb([]));
    const [focused] = await svc.focusOnQuery([LONG_DOC], "session inactivity");
    expect(focused).toContain("20 minutes of inactivity");
    const [unfocused] = await svc.focusOnQuery([LONG_DOC], "");
    expect(unfocused).toBe(LONG_DOC.slice(0, RAG_PASSAGE_CHARS));
    const [short] = await svc.focusOnQuery(["Uploads over 5 MB are rejected with UPL-413."], "upload");
    expect(short).toBe("Uploads over 5 MB are rejected with UPL-413.");
  });
});

/*
 * findSimilarTestcases — the ANN half aimed at testcase_embeddings instead of
 * knowledge_document_chunks, and the threshold that gates it (TESTCASE_SIMILARITY_THRESHOLD,
 * 0.86) — deliberately its own, higher-than-RAG_MIN_SIMILARITY constant, so a false-positive match
 * here costs a wrongly-suppressed Add rather than a slightly-off KB citation. Wired into
 * generateZyraChatTestcasesWithAi (legacy.service.ts) as a signal fed back into the drafting
 * call's own `feedback`, never a deterministic Create->Update conversion — that wiring is covered
 * separately in legacy/zyra-similarity-feedback.spec.ts. This file only tests the threshold/ANN
 * mechanics themselves, matching this file's existing scope (RagRetrievalService's own
 * filtering/fusion/scoring logic).
 */
type TestcaseAnnRow = { testcase_id: string; cosine_similarity: number };

function makeTestcaseDb(rows: TestcaseAnnRow[]): DatabaseService {
  const query = jest.fn((sql: string) => {
    if (sql.includes("testcase_embeddings")) return Promise.resolve({ rows });
    return Promise.resolve({ rows: [] });
  });
  return { query } as unknown as DatabaseService;
}

describe("RagRetrievalService.findSimilarTestcases", () => {
  beforeEach(() => {
    resolveEmbeddingAllocationMock.mockReset();
    embedTextsMock.mockReset();
    tracedEmbeddingCallMock.mockClear();
    tracedEmbeddingCallMock.mockImplementation((_ctx, fn) => fn());
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: FAKE_ALLOCATION, reason: "Using the project's openai key for embeddings." });
    embedTextsMock.mockResolvedValue([[0.1, 0.2, 0.3]]);
  });

  it("returns a match whose cosine similarity is above the threshold", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-1", cosine_similarity: 0.93 }]));
    const result = await svc.findSimilarTestcases("project-1", "user can log in with valid credentials");
    expect(result.matches).toEqual([{ testcaseId: "tc-1", cosineSimilarity: 0.93 }]);
    expect(result.semanticSearchRan).toBe(true);
  });

  it("returns no matches when nothing in testcase_embeddings comes back at all", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([]));
    const result = await svc.findSimilarTestcases("project-1", "a genuinely novel scenario");
    expect(result.matches).toEqual([]);
  });

  it("excludes a candidate scored just below the threshold", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-below", cosine_similarity: TESTCASE_SIMILARITY_THRESHOLD - 0.001 }]));
    const result = await svc.findSimilarTestcases("project-1", "query");
    expect(result.matches).toEqual([]);
  });

  it("includes a candidate scored exactly at the threshold (>=, not >)", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-exact", cosine_similarity: TESTCASE_SIMILARITY_THRESHOLD }]));
    const result = await svc.findSimilarTestcases("project-1", "query");
    expect(result.matches).toEqual([{ testcaseId: "tc-exact", cosineSimilarity: TESTCASE_SIMILARITY_THRESHOLD }]);
  });

  it("includes a candidate scored just above the threshold", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-above", cosine_similarity: TESTCASE_SIMILARITY_THRESHOLD + 0.001 }]));
    const result = await svc.findSimilarTestcases("project-1", "query");
    expect(result.matches.map((m) => m.testcaseId)).toEqual(["tc-above"]);
  });

  it("resolves to no matches (never throws) when there is no embeddings-capable key", async () => {
    resolveEmbeddingAllocationMock.mockResolvedValue({ allocation: null, reason: "No embeddings-capable key." });
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-1", cosine_similarity: 0.99 }]));
    const result = await svc.findSimilarTestcases("project-1", "query");
    expect(result.matches).toEqual([]);
    expect(result.semanticSearchRan).toBe(false);
    expect(embedTextsMock).not.toHaveBeenCalled();
  });

  it("never throws for an empty query", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([]));
    const result = await svc.findSimilarTestcases("project-1", "   ");
    expect(result.matches).toEqual([]);
  });

  it("forwards a supplied traceId to the query-embedding call unchanged, without affecting the result", async () => {
    const svc = new RagRetrievalService(makeTestcaseDb([{ testcase_id: "tc-1", cosine_similarity: 0.93 }]));
    const result = await svc.findSimilarTestcases("project-1", "query", { traceId: "turn-trace-9" });
    expect(result.matches).toEqual([{ testcaseId: "tc-1", cosineSimilarity: 0.93 }]);
    const [ctx] = tracedEmbeddingCallMock.mock.calls[0];
    expect(ctx).toMatchObject({ name: "testcase-query-embedding", projectId: "project-1", traceId: "turn-trace-9" });
  });
});
