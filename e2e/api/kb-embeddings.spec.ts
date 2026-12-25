import { expect, test, type APIRequestContext } from "@playwright/test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { column, exec, literal, scalar } from "../utils/psql";
import { env } from "../utils/env";
import { loginAs, provisionRbacTenant, rbacSuiteSkipReason, type RbacTenant } from "../utils/rbac-tenant";

/*
 * Semantic knowledge-base retrieval — which key produces the vectors, and what happens when none can.
 *
 * The regression this file exists for: knowledge_document_chunks was empty across the ENTIRE
 * production database — every project, every workspace, 1,237 documents and 43 files — and nothing
 * reported it. resolveEmbeddingAllocation() accepted only `openai`, every allocated key in the
 * product is Anthropic (which has no embeddings endpoint), so it returned a bare null; retrieval
 * treats null the same as "nothing relevant found", and rag-embedding.processor.ts recorded the
 * refusal as embedding_status='unsupported' — a TERMINAL status that resumeInterruptedEmbeddings()
 * never revisits. So the outage was silent *and* self-sealing: fixing the allocator alone would
 * have left every existing document permanently dark.
 *
 * Own tenant (not knowledge-base.spec.ts's) because these tests attach and detach workspace AI
 * keys, and api/zyra.spec.ts + api/ai-keys.spec.ts assert on the key set of the tenants they own.
 *
 * The embeddings provider is a local stub rather than a real vendor: a real key would make the
 * suite depend on a paid third party, and the assertions here are about which key gets chosen and
 * what width the vectors are, not about embedding quality. The stub is reached at
 * host.docker.internal for the local container backend, or loopback in hosted CI
 * where the disposable backend runs directly on the same runner.
 */

const EMBEDDING_DIMENSION = 1024;
const STUB_MAX_BODY_BYTES = 1024 * 1024;
// The actual document embedding owner batches 96 items. Keep a bounded positive neighbor above that.
const STUB_MAX_INPUTS = 128;

/**
 * Deterministic stand-in for an embeddings API.
 *
 * Vectors are built so that meaning-related texts point the same way without sharing words: any
 * text mentioning a wishlist concept gets weight on axis 0, cart on axis 1. That is the whole
 * property under test — a paraphrase with no shared keywords still retrieves the document, which
 * is exactly what keyword search cannot do and what the vector half exists to add.
 */
function embeddingFor(text: string): number[] {
  const lower = text.toLowerCase();
  const vector = new Array(EMBEDDING_DIMENSION).fill(0);
  const wishlist = /wishlist|save .*later|bookmark|favourite|favorite/.test(lower);
  const cart = /cart|basket|checkout/.test(lower);
  vector[0] = wishlist ? 1 : 0;
  vector[1] = cart ? 1 : 0;
  // Never return a zero vector: cosine distance against one is undefined and pgvector would
  // rank it arbitrarily, which would make a failure here look like a ranking bug.
  if (!wishlist && !cart) vector[2] = 1;
  return vector;
}

interface StubState {
  server: Server;
  baseUrl: string;
  apiKey: string;
  /** Valid request bodies, with scalar input normalized to an array, for model/dimension assertions. */
  requests: Array<{ model: string; input: string[]; dimensions?: number }>;
  /** Set to a status code to make the next call fail, exercising the degradation path. */
  failWith: number | null;
  beforeReply: ((inputs: string[]) => Promise<void>) | null;
}

async function startEmbeddingStub(audience: "runner" | "backend"): Promise<StubState> {
  const apiKey = randomBytes(32).toString("hex");
  const expectedAuthorization = Buffer.from(`Bearer ${apiKey}`);
  const state: Partial<StubState> = { apiKey, requests: [], failWith: null, beforeReply: null };
  const server = createServer((req, res) => {
    if (req.method !== "POST" || (req.url || "").split("?")[0] !== "/v1/embeddings") {
      res.writeHead(404).end();
      return;
    }
    // The local Docker backend needs a host-reachable listener. A fresh synthetic capability
    // prevents other peers from recording observations or invoking hooks through that listener.
    const suppliedAuthorization = Buffer.from(req.headers.authorization ?? "");
    if (suppliedAuthorization.length !== expectedAuthorization.length ||
        !timingSafeEqual(suppliedAuthorization, expectedAuthorization)) {
      res.writeHead(401).end();
      req.resume();
      return;
    }
    // Count actual wire bytes before decoding; HTTP chunks can bisect a UTF-8 code point.
    const decoder = new StringDecoder("utf8");
    let raw = "";
    let receivedBytes = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      receivedBytes += chunk.length;
      if (receivedBytes > STUB_MAX_BODY_BYTES) {
        rejected = true;
        raw = "";
        res.writeHead(413).end();
        return;
      }
      raw += decoder.write(chunk);
    });
    req.on("end", async () => {
      if (rejected) return;
      raw += decoder.end();
      let body: { model: string; input: string | string[]; dimensions?: number };
      try {
        body = JSON.parse(raw || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            typeof body.model !== "string" ||
            (typeof body.input !== "string" &&
              (!Array.isArray(body.input) || body.input.some(value => typeof value !== "string")))) {
          throw new Error("invalid embedding fields");
        }
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid embedding request" } }));
        return;
      }
      if (Array.isArray(body.input) && body.input.length > STUB_MAX_INPUTS) {
        res.writeHead(413).end();
        return;
      }
      if (state.failWith) {
        res.writeHead(state.failWith, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stubbed embeddings failure" } }));
        return;
      }
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      state.requests!.push({ ...body, input: inputs });
      await state.beforeReply?.(inputs);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: embeddingFor(text), object: "embedding" })),
          model: body.model
        })
      );
    });
  });
  server.requestTimeout = 10_000;
  // Direct runner controls never need network exposure beyond loopback. Hosted CI
  // also runs the backend on this runner; only the local Docker backend needs the bridge route.
  const runnerOnly = audience === "runner" || env.ci;
  const bindHost = runnerOnly ? "127.0.0.1" : "0.0.0.0";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP embedding stub address");
  const port = address.port;
  return Object.assign(state, { server, baseUrl: `http://${runnerOnly ? bindHost : "host.docker.internal"}:${port}/v1` }) as StubState;
}

// Direct socket controls have no tenant or provider dependency.
test("KB-FIXTURE-01 invalid embedding requests preserve the listener and valid request observations", async () => {
  const stub = await startEmbeddingStub("runner");
  try {
    const address = stub.server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP embedding stub address");
    expect(address).toMatchObject({ address: "127.0.0.1", family: "IPv4" });
    const runner = new URL(stub.baseUrl);
    expect(runner.hostname).toBe(address.address);
    let hookCalls = 0;
    stub.beforeReply = async () => { hookCalls++; };
    const call = (body: string, suffix = "/embeddings") => fetch(runner.href + suffix, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${stub.apiKey}` }, body,
    });
    const valid = JSON.stringify({ model: "fixture", input: ["wishlist", "cart"] });
    for (const [body, suffix, status] of [
      ["{", "/embeddings", 400], ["null", "/embeddings", 400],
      ['{"model":"fixture","input":{}}', "/embeddings", 400],
      ['{"model":"fixture","input":[42]}', "/embeddings", 400],
      [valid, "/wrong", 404],
    ] as const) {
      const rejected = await call(body, suffix);
      expect(rejected.status).toBe(status);
      await rejected.text();
      expect(stub.requests).toHaveLength(0);
      expect(hookCalls).toBe(0);
    }
    const response = await call(valid);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data).toHaveLength(2);
    expect(payload.data[0].embedding).toEqual(embeddingFor("wishlist"));
    expect(payload.data[1].embedding).toEqual(embeddingFor("cart"));
    expect(stub.requests).toEqual([{ model: "fixture", input: ["wishlist", "cart"] }]);
    const scalar = await call(JSON.stringify({ model: "fixture", input: "cart" }));
    expect(scalar.status).toBe(200);
    expect((await scalar.json()).data[0].embedding).toEqual(embeddingFor("cart"));
    expect(stub.requests[1]).toEqual({ model: "fixture", input: ["cart"] });
    expect(hookCalls).toBe(2);

    // One-byte HTTP chunks force UTF-8 boundaries independently of TCP packetization.
    const texts = ["ASCII", "café", "中文", "🧪"];
    const bytes = Buffer.from(JSON.stringify({ model: "fixture", input: texts }), "utf8");
    const fragmented = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(runner.href + "/embeddings", {
        method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked", authorization: `Bearer ${stub.apiKey}` },
      }, response => {
        response.on("error", reject);
        response.on("end", () => resolve(response.statusCode ?? 0));
        response.resume();
      });
      request.on("error", reject);
      for (const byte of bytes) request.write(Buffer.from([byte]));
      request.end();
    });
    expect(fragmented).toBe(200);
    expect(stub.requests[2]).toEqual({ model: "fixture", input: texts });
    expect(stub.requests).toHaveLength(3);
    expect(hookCalls).toBe(3);
  } finally {
    await new Promise<void>((resolve, reject) => stub.server.close(err => err ? reject(err) : resolve()));
  }
});

test("KB-FIXTURE-02 fixture authority and resource bounds preserve valid embedding requests", async () => {
  // Exercise the actual local Docker binding branch without contacting a Docker backend or DB.
  const priorCi = env.ci;
  env.ci = false;
  try {
    for (const audience of ["runner", "backend"] as const) {
      const stub = await startEmbeddingStub(audience);
      const other = await startEmbeddingStub("runner");
      try {
        const address = stub.server.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP embedding stub address");
        expect(address).toMatchObject({ address: audience === "runner" ? "127.0.0.1" : "0.0.0.0", family: "IPv4" });
        // Connect to this actual listener directly; host.docker.internal belongs to the separate Docker topology.
        const endpoint = `http://127.0.0.1:${address.port}/v1/embeddings`;
        const valid = JSON.stringify({ model: "fixture", input: ["wishlist", "cart"] });
        let hookCalls = 0;
        stub.beforeReply = async () => { hookCalls++; };
        const call = (body: string, authorization?: string) => fetch(endpoint, {
          method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body,
        });
        for (const authorization of [undefined, "Bearer wrong", `Basic ${stub.apiKey}`, `Bearer ${other.apiKey}`]) {
          const response = await call(valid, authorization);
          expect(response.status, `${audience}: unauthorized fixture request must be refused`).toBe(401);
          await response.text();
          expect(stub.requests).toHaveLength(0);
          expect(hookCalls).toBe(0);
        }
        expect(stub.apiKey).toMatch(/^[0-9a-f]{64}$/);
        expect(stub.apiKey).not.toBe(other.apiKey);
        for (const body of ["{", "x".repeat(1024 * 1024 + 1)]) {
          const unauthorized = await call(body, "Bearer wrong");
          expect(unauthorized.status, "authentication must precede parsing and buffering").toBe(401);
          await unauthorized.text();
          expect(stub.requests).toHaveLength(0);
          expect(hookCalls).toBe(0);
        }
        const authorization = `Bearer ${stub.apiKey}`;
        for (const body of [
          JSON.stringify({ model: "fixture", input: "x".repeat(1024 * 1024) }),
          JSON.stringify({ model: "fixture", input: "🧪".repeat(300_000) }),
          JSON.stringify({ model: "fixture", input: Array(129).fill("") }),
        ]) {
          const rejected = await call(body, authorization);
          expect(rejected.status).toBe(413);
          await rejected.text();
          expect(stub.requests).toHaveLength(0);
          expect(hookCalls).toBe(0);
        }
        // A body of exactly 1 MiB remains valid; the limit counts wire bytes, including JSON framing.
        const framing = JSON.stringify({ model: "fixture", input: "" });
        const boundary = JSON.stringify({ model: "fixture", input: "x".repeat(1024 * 1024 - Buffer.byteLength(framing)) });
        expect(Buffer.byteLength(boundary)).toBe(1024 * 1024);
        const accepted = await call(boundary, authorization);
        expect(accepted.status).toBe(200);
        expect((await accepted.json()).data).toHaveLength(1);
        const batch = await call(JSON.stringify({ model: "fixture", input: Array(128).fill("cart") }), authorization);
        expect(batch.status).toBe(200);
        expect((await batch.json()).data).toHaveLength(128);
        const neighbor = await call(valid, authorization);
        expect(neighbor.status).toBe(200);
        expect((await neighbor.json()).data[0].embedding).toEqual(embeddingFor("wishlist"));
        expect(stub.requests).toHaveLength(3);
        expect(hookCalls).toBe(3);
      } finally {
        await Promise.all([stub, other].map(s => new Promise<void>((resolve, reject) => s.server.close(err => err ? reject(err) : resolve()))));
      }
    }
  } finally {
    env.ci = priorCi;
  }
});

test.describe("knowledge base — embeddings allocation and semantic retrieval", () => {
  let tenant: RbacTenant | null = null;
  let asOwner: APIRequestContext;
  let stub: StubState;
  const createdKeyIds: string[] = [];

  test.beforeAll(async () => {
    tenant = await provisionRbacTenant("kb-embeddings");
    if (env.ci && !tenant) throw new Error("CI knowledge-embedding tenant was not provisioned.");
    if (!tenant) return;
    asOwner = await loginAs(tenant.owner);
    stub = await startEmbeddingStub("backend");
    if (env.ci) {
      // Check the actual socket, not merely the loopback URL advertised to the client.
      expect(stub.server.address()).toMatchObject({ address: "127.0.0.1", family: "IPv4" });
    }
  });

  test.afterAll(async () => {
    if (stub?.server) await new Promise<void>((resolve) => stub.server.close(() => resolve()));
    if (!tenant) return;
    for (const keyId of createdKeyIds) {
      await asOwner.delete(`/api/workspace/ai-keys/${keyId}`, { failOnStatusCode: false });
    }
    exec(`DELETE FROM knowledge_document_chunks WHERE project_id = ${literal(tenant.mainProjectId)}`);
  });

  test.beforeEach(() => {
    const reason = rbacSuiteSkipReason(tenant);
    test.skip(Boolean(reason), reason ?? "");
    if (stub) {
      stub.requests.length = 0;
      stub.failWith = null;
      stub.beforeReply = null;
    }
  });

  /** Creates a workspace AI key through the API so its secret is encrypted the way the app expects. */
  async function addKey(name: string, provider: string, baseUrl?: string): Promise<string> {
    const res = await asOwner.post("/api/workspace/ai-keys", {
      data: { name: `${name} ${Date.now()}`, provider, apiKey: baseUrl === stub.baseUrl ? stub.apiKey : `stub-${provider}-key`, ...(baseUrl ? { baseUrl } : {}) }
    });
    expect(res.ok(), `creating a ${provider} key should succeed: ${await res.text()}`).toBeTruthy();
    const id = String((await res.json()).id ?? "");
    expect(id).not.toBe("");
    createdKeyIds.push(id);
    return id;
  }

  async function allocate(keyId: string): Promise<void> {
    const res = await asOwner.post("/api/workspace/ai-keys/allocations", {
      data: { projectId: tenant!.mainProjectId, workspaceAiKeyId: keyId }
    });
    expect(res.ok(), `allocating the key should succeed: ${await res.text()}`).toBeTruthy();
  }

  async function createDocument(title: string, body: string): Promise<string> {
    const tree = await asOwner.get(`/api/projects/${tenant!.mainProjectId}/knowledge-base/folders/tree`);
    expect(tree.ok(), await tree.text()).toBeTruthy();
    const folderId = (await tree.json()).id;
    expect(folderId).toBeTruthy();
    const res = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/knowledge-base/documents`, {
      data: { folderId, title, contentText: body, contentHtml: `<p>${body}</p>`, documentType: "general" }
    });
    expect(res.ok(), `creating the document should succeed: ${await res.text()}`).toBeTruthy();
    return String((await res.json()).id);
  }

  /** Embedding runs on a BullMQ worker, so the terminal status arrives asynchronously. */
  async function waitForStatus(documentId: string, wanted: string[], timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let status = "";
    while (Date.now() < deadline) {
      status = scalar(`SELECT embedding_status FROM knowledge_documents WHERE id = ${literal(documentId)}`).trim();
      if (wanted.includes(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return status;
  }

  function chunkCount(documentId: string): number {
    return Number(
      scalar(
        `SELECT count(*) FROM knowledge_document_chunks WHERE project_id = ${literal(tenant!.mainProjectId)} AND source_id = ${literal(documentId)}`
      ).trim()
    );
  }

  test("a workspace with no embeddings-capable key leaves documents retryable, not permanently unsupported", { tag: '@tesbo.testId("TES-TC-1172")' }, async () => {
    // The self-sealing half of the outage. Anthropic cannot embed, so nothing is indexed — that
    // part is expected. What must NOT happen is the source being marked 'unsupported', which is
    // terminal and would keep it dark forever even after a capable key is added.
    const anthropic = await addKey("Claude chat", "anthropic");
    await allocate(anthropic);

    const docId = await createDocument(`E2E anthropic-only ${Date.now()}`, "Users can add plants to a wishlist and review them later.");
    const status = await waitForStatus(docId, ["pending", "unsupported", "ready", "failed"]);

    expect(status, "a missing workspace key is a property of the workspace, not of the document — it must stay retryable").toBe("pending");
    expect(chunkCount(docId)).toBe(0);
    expect(stub.requests, "no embeddings endpoint should have been called at all").toHaveLength(0);

    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });

  test("an Anthropic project borrows an embeddings-capable key from the workspace and indexes at the platform width", { tag: '@tesbo.testId("TES-TC-1173")' }, async () => {
    // The core fix. Chat stays on Claude; a second workspace key supplies the vectors. Before the
    // fix this produced zero chunks, because the allocator only ever looked at the project's own
    // allocated key and only ever accepted 'openai'.
    const openai = await addKey("Embeddings", "openai", stub.baseUrl);

    const docId = await createDocument(`E2E tier2 ${Date.now()}`, "Shoppers may add plants to a wishlist and move them to the cart when ready.");
    const status = await waitForStatus(docId, ["ready", "failed", "unsupported"]);
    expect(status, "the workspace OpenAI key should have supplied embeddings for an Anthropic-chat project").toBe("ready");

    expect(chunkCount(docId)).toBeGreaterThan(0);
    expect(stub.requests.length, "the embeddings endpoint should have been called").toBeGreaterThan(0);
    expect(stub.requests[0].model).toBe("text-embedding-3-small");
    expect(stub.requests[0].dimensions, "a natively-1536 model must be asked for the platform width, not truncated afterwards").toBe(
      EMBEDDING_DIMENSION
    );

    const widths = column(
      `SELECT DISTINCT vector_dims(embedding) FROM knowledge_document_chunks WHERE source_id = ${literal(docId)} AND project_id = ${literal(tenant!.mainProjectId)}`
    ).map((v) => Number(v.trim()));
    expect(widths, "every stored vector must match the column and its HNSW index").toEqual([EMBEDDING_DIMENSION]);

    const models = column(
      `SELECT DISTINCT embedding_model FROM knowledge_document_chunks WHERE source_id = ${literal(docId)} AND project_id = ${literal(tenant!.mainProjectId)}`
    ).map((v) => v.trim());
    expect(models, "the embedding model is recorded per chunk so a later model change can be detected").toEqual(["text-embedding-3-small"]);

    exec(`DELETE FROM knowledge_document_chunks WHERE source_id = ${literal(docId)}`);
    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });

  test("a paraphrase with no shared keywords retrieves the document — the thing keyword search cannot do", { tag: '@tesbo.testId("TES-TC-1174")' }, async () => {
    await addKey("Embeddings paraphrase", "openai", stub.baseUrl);

    const docId = await createDocument(`E2E paraphrase ${Date.now()}`, "Customers may add plants to a wishlist for future purchase.");
    expect(await waitForStatus(docId, ["ready", "failed", "unsupported"])).toBe("ready");

    const query = "how do people save items for later";
    // Keyword search first, to establish that this query genuinely has nothing to match on. If
    // this ever starts finding the document the test below stops proving anything.
    const keywordHits = Number(
      scalar(
        `SELECT count(*) FROM knowledge_documents WHERE id = ${literal(docId)} AND search_vector @@ plainto_tsquery('english', ${literal(query)})`
      ).trim()
    );
    expect(keywordHits, "the query deliberately shares no words with the document").toBe(0);

    // Now the vector half, using the same query embedding the retriever would compute.
    const queryVector = `[${embeddingFor(query).join(",")}]`;
    const nearest = scalar(
      `SELECT source_id FROM knowledge_document_chunks
       WHERE project_id = ${literal(tenant!.mainProjectId)}
       ORDER BY embedding <=> ${literal(queryVector)}::vector
       LIMIT 1`
    ).trim();
    expect(nearest, "semantic retrieval should reach the document that keyword search missed").toBe(docId);

    exec(`DELETE FROM knowledge_document_chunks WHERE source_id = ${literal(docId)}`);
    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });

  test("a document with no extractable text is genuinely unsupported and costs no API call", { tag: '@tesbo.testId("TES-TC-1175")' }, async () => {
    await addKey("Embeddings empty", "openai", stub.baseUrl);

    const docId = await createDocument(`E2E empty ${Date.now()}`, "   ");
    const status = await waitForStatus(docId, ["unsupported", "ready", "failed"]);
    expect(status, "'unsupported' is the honest terminal status for content that cannot be embedded").toBe("unsupported");
    expect(stub.requests, "an empty document must not reach the embeddings API").toHaveLength(0);

    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });

  test("an embeddings API failure marks the source failed and never throws into the caller", { tag: '@tesbo.testId("TES-TC-1176")' }, async () => {
    await addKey("Embeddings failing", "openai", stub.baseUrl);
    stub.failWith = 401;

    const docId = await createDocument(`E2E apifail ${Date.now()}`, "Wishlist behaviour for the failure path.");
    const status = await waitForStatus(docId, ["failed", "ready", "unsupported"], 45_000);
    expect(status, "a rejected key is a real failure, distinct from 'nothing to embed'").toBe("failed");
    expect(chunkCount(docId)).toBe(0);

    // Verify the actual native document read while the embedding provider is failing.
    const listing = await asOwner.get(`/api/projects/${tenant!.mainProjectId}/knowledge-base/documents`);
    expect(listing.status(), `the knowledge base must stay usable when embeddings are down (HTTP ${listing.status()})`).toBe(200);
    // The document listing exposes document lifecycle status, not embedding_status.
    expect((await listing.json()).list).toEqual(expect.arrayContaining([expect.objectContaining({
      id: docId, projectId: tenant!.mainProjectId, contentText: "Wishlist behaviour for the failure path."
    })]));
    expect(await waitForStatus(docId, ["failed", "ready", "unsupported"])).toBe("failed");
    expect(chunkCount(docId)).toBe(0);

    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });

  test("an in-flight older document embedding cannot publish after the source is edited", async () => {
    const keyId = await addKey("Embeddings revision fence", "openai", stub.baseUrl);
    await allocate(keyId);
    const oldText = "The old version of the wishlist rule permits exactly eleven entries.";
    const newText = "The current version of the wishlist rule permits exactly twenty-three entries.";
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const newGate = new Promise<void>(resolve => { releaseNew = resolve; });
    stub.beforeReply = async inputs => {
      if (inputs.some(input => input.includes(oldText))) await oldGate;
      if (inputs.some(input => input.includes(newText))) await newGate;
    };
    let docId = "";
    try {
      docId = await createDocument("E2E revision fence", oldText);
      await expect.poll(() => stub.requests.some(r => r.input.some(input => input.includes(oldText))),
        { timeout: 15000 }).toBe(true);
      const response = await asOwner.patch(`/api/projects/${tenant!.mainProjectId}/knowledge-base/documents/${docId}`, {
        data: { contentText: newText, contentHtml: `<p>${newText}</p>` }, failOnStatusCode: false
      });
      expect(response.ok(), await response.text()).toBeTruthy();
      releaseOld();
      // The new generation is also held, so it cannot hide a stale old publication.
      await expect.poll(() => stub.requests.some(r => r.input.some(input => input.includes(newText))),
        { timeout: 15000 }).toBe(true);
      expect(chunkCount(docId)).toBe(0);
      expect(scalar(`SELECT embedding_status FROM knowledge_documents WHERE id = ${literal(docId)}`).trim()).not.toBe("ready");
      releaseNew();
      expect(await waitForStatus(docId, ["ready", "failed", "unsupported"])).toBe("ready");
      const stored = column(`SELECT content FROM knowledge_document_chunks WHERE project_id = ${literal(tenant!.mainProjectId)} AND source_id = ${literal(docId)}`);
      expect(stored.join(" ")).toContain(newText);
      expect(stored.join(" ")).not.toContain(oldText);
    } finally {
      releaseOld();
      releaseNew();
      stub.beforeReply = null;
      if (docId) {
        await waitForStatus(docId, ["ready", "failed", "unsupported"], 10000);
        exec(`DELETE FROM knowledge_document_chunks WHERE project_id = ${literal(tenant!.mainProjectId)} AND source_id = ${literal(docId)}`);
        exec(`DELETE FROM knowledge_documents WHERE project_id = ${literal(tenant!.mainProjectId)} AND id = ${literal(docId)}`);
      }
    }
  });

  test("chunks never leak across projects", { tag: '@tesbo.testId("TES-TC-1177")' }, async () => {
    await addKey("Embeddings tenancy", "openai", stub.baseUrl);

    const docId = await createDocument(`E2E tenancy ${Date.now()}`, "Wishlist content scoped to the main project only.");
    expect(await waitForStatus(docId, ["ready", "failed", "unsupported"])).toBe("ready");

    const strayCount = Number(
      scalar(
        `SELECT count(*) FROM knowledge_document_chunks WHERE source_id = ${literal(docId)} AND project_id <> ${literal(tenant!.mainProjectId)}`
      ).trim()
    );
    expect(strayCount, "a chunk must exist only under the project that owns its source").toBe(0);

    const secondProjectChunks = Number(
      scalar(`SELECT count(*) FROM knowledge_document_chunks WHERE project_id = ${literal(tenant!.secondProjectId)}`).trim()
    );
    expect(secondProjectChunks, "the sibling project shares a workspace but must share no vectors").toBe(0);

    exec(`DELETE FROM knowledge_document_chunks WHERE source_id = ${literal(docId)}`);
    exec(`DELETE FROM knowledge_documents WHERE id = ${literal(docId)}`);
  });
});
