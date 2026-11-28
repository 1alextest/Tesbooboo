import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { createHash } from "crypto";
import type { Job } from "bullmq";
import { DatabaseService } from "../database/database.service";
import { notificationLinks, notificationMessages } from "../legacy/notification-events";
import { writeNotifications } from "../legacy/notification-writer";
import { tracedEmbeddingCall } from "../observability/embedding-trace";
import { embedTexts, resolveEmbeddingAllocation } from "./rag-ai-allocation";
import { RagChunkingService } from "./rag-chunking.service";
import { RAG_EMBEDDING_BATCH_SIZE, RAG_EMBEDDING_DIMENSION, RAG_EMBEDDING_QUEUE, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "./rag.constants";
import { EmbeddingJobPayload, TestcaseEmbeddingJobPayload, TESTCASE_EMBEDDING_GENERATION_SQL, isTestcaseEmbeddingGeneration } from "./rag.types";
import { buildTestcaseEmbeddingText } from "./testcase-embedding-text";

// Consumer side of the embedding pipeline. Deliberately resolves its own AI-key allocation
// (via rag-ai-allocation.ts) rather than importing LegacyService, to avoid a circular
// LegacyModule <-> RagModule dependency (LegacyModule needs RagIngestionService/
// RagRetrievalService; this module must not need anything back from LegacyModule).
@Processor(RAG_EMBEDDING_QUEUE)
export class RagEmbeddingProcessor extends WorkerHost {
  private readonly logger = new Logger(RagEmbeddingProcessor.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly chunking: RagChunkingService
  ) {
    super();
  }

  async process(job: Job<EmbeddingJobPayload | TestcaseEmbeddingJobPayload>): Promise<void> {
    if (job.name === RAG_TESTCASE_EMBEDDING_JOB_NAME) {
      return this.processTestcase(job as Job<TestcaseEmbeddingJobPayload>);
    }
    return this.processKnowledgeSource(job as Job<EmbeddingJobPayload>);
  }

  private async processKnowledgeSource(job: Job<EmbeddingJobPayload>): Promise<void> {
    const { projectId, sourceType, sourceId } = job.data;
    const table = sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    const contentColumn = sourceType === "document" ? "content_text" : "extracted_text";
    // Only documents carry governed types. Selected so a job queued before an item became (or
    // was created as) a governed manual/policy can never put its text on the embedding wire.
    const typeColumn = sourceType === "document" ? ", document_type" : "";

    const sourceRes = await this.db.query<{ id: string; organization_id: string; content: string | null; embedding_content_hash: string | null; document_type?: string | null }>(
      `SELECT id, organization_id, ${contentColumn} AS content, embedding_content_hash${typeColumn} FROM ${table} WHERE id = $1 AND project_id = $2 AND is_deleted = false`,
      [sourceId, projectId]
    );
    const source = sourceRes.rows[0];
    // Not found here means soft-deleted (is_deleted=true) or gone since the job was queued —
    // either way there's nothing to embed. Explicitly clear the status rather than leaving it
    // stuck at 'queued' forever (setStatus works fine against a soft-deleted row; it just
    // stays excluded from retrieval via the is_deleted filter regardless of this status).
    if (!source) {
      await this.setStatus(table, sourceId, "unsupported").catch(() => undefined);
      return;
    }

    // Exposure hold: governed manuals/policies are human-only until an owner accepts a
    // distribution policy, so even an explicitly queued job must not call the embedding provider.
    if (sourceType === "document" && (source.document_type === "user_manual" || source.document_type === "policy")) {
      await this.setStatus(table, sourceId, "unsupported");
      return;
    }

    const content = String(source.content || "").trim();
    if (!content) {
      await this.setStatus(table, sourceId, "unsupported");
      return;
    }

    const { allocation, reason } = await resolveEmbeddingAllocation(this.db, projectId);
    if (!allocation) {
      // Deliberately 'pending', not 'unsupported'. 'unsupported' means *this source* can never
      // be embedded (no extractable text); it is terminal, and resumeInterruptedEmbeddings()
      // never revisits it. A missing workspace key is not a property of the source at all — it
      // is a temporary state of the workspace that ends the moment someone adds a key. Marking
      // it terminal is what left 1,237 documents and 43 files permanently dark once the
      // OpenAI-only allocator started refusing every Anthropic project. Leaving it pending lets
      // the boot-time sweep pick it up for free as soon as a key exists.
      this.logger.warn(`Cannot embed ${sourceType}:${sourceId} — ${reason}`);
      await this.setStatus(table, sourceId, "pending");
      return;
    }

    const contentHash = createHash("sha256").update(content).digest("hex");
    if (contentHash === source.embedding_content_hash) return;

    await this.setStatus(table, sourceId, "processing");

    const chunks = this.chunking.chunk(content);
    if (!chunks.length) {
      await this.setStatus(table, sourceId, "unsupported");
      return;
    }

    // Deterministic per-content-version trace id — recomputable from data already stored
    // (embedding_content_hash), the same "no trace_id column, no backfill" philosophy
    // startZyraTurn uses for chat messages. One batch = one Langfuse observation, all landing
    // under this same trace id, so a multi-batch document shows exactly which batch failed
    // rather than one opaque "job failed" line.
    const traceSeed = `embed-doc:${sourceType}:${sourceId}:${contentHash}`;
    const embeddings: number[][] = [];
    for (let i = 0; i < chunks.length; i += RAG_EMBEDDING_BATCH_SIZE) {
      const batch = chunks.slice(i, i + RAG_EMBEDDING_BATCH_SIZE);
      const vectors = await tracedEmbeddingCall(
        {
          traceSeed,
          name: "kb-chunk-embedding-batch",
          projectId,
          organizationId: source.organization_id,
          provider: allocation.provider,
          model: allocation.model,
          inputCount: batch.length,
          inputSample: batch[0]?.content
        },
        () => embedTexts(allocation, batch.map((c) => c.content))
      );
      embeddings.push(...vectors);
    }

    await this.db.transaction(async (client) => {
      await client.query("DELETE FROM knowledge_document_chunks WHERE project_id = $1 AND source_type = $2 AND source_id = $3", [
        projectId,
        sourceType,
        sourceId
      ]);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const vector = embeddings[i];
        // Width is checked against the platform constant, which is what the column and its
        // HNSW index are declared at — not against whatever the provider happened to return.
        // A mismatch means the model or its `dimensions` handling is misconfigured; skipping
        // is the only safe response, because slicing a non-Matryoshka vector to fit would
        // store something that indexes cleanly and ranks nonsense.
        if (!vector || vector.length !== RAG_EMBEDDING_DIMENSION) {
          this.logger.warn(
            `Discarding chunk ${chunk.chunkIndex} of ${sourceType}:${sourceId} — ${allocation.provider}/${allocation.model} returned ${vector?.length ?? 0} dimensions, expected ${RAG_EMBEDDING_DIMENSION}.`
          );
          continue;
        }
        await client.query(
          `INSERT INTO knowledge_document_chunks
             (organization_id, project_id, source_type, source_id, chunk_index, heading_path, content, token_count, content_hash, embedding_model, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::vector)`,
          [
            source.organization_id,
            projectId,
            sourceType,
            sourceId,
            chunk.chunkIndex,
            chunk.headingPath,
            chunk.content,
            chunk.tokenCount,
            contentHash,
            allocation.model,
            `[${vector.join(",")}]`
          ]
        );
      }
    });

    // No `updated_at = now()`: indexing status is operational state, not an authored edit.
    // Touching updated_at here reordered "recently updated" documents and made a background
    // embedding attempt look like a user write (the document-writes smoke compares full rows).
    await this.db.query(`UPDATE ${table} SET embedding_status = 'ready', embedding_content_hash = $2 WHERE id = $1`, [
      sourceId,
      contentHash
    ]);
    await this.notifyKnowledgeOutcome(projectId, sourceType, sourceId, "ready");
  }

  /**
   * "[Name] is ready to use with Zyra." / "We couldn't process [Name]." for whoever created or
   * uploaded the item. Only for items a person put there: documents mirrored from Jira / Linear /
   * Notion and Zyra's own memory document are indexed by the system, usually in bulk, and would
   * bury the bell. "Ready" is announced once per item, the first time it is indexed (the dedupe key
   * has no content hash), not on every later re-index after an edit. Never throws.
   * Uses writeNotifications, not LegacyService, for the circular-import reason at the top of the file.
   */
  private async notifyKnowledgeOutcome(projectId: string, sourceType: "document" | "file", sourceId: string, outcome: "ready" | "failed"): Promise<void> {
    try {
      const res =
        sourceType === "document"
          ? await this.db.query<{ name: string; owner: string | null; source_provider: string | null; document_type: string | null }>(
              "SELECT title AS name, created_by AS owner, source_provider, document_type FROM knowledge_documents WHERE id = $1",
              [sourceId]
            )
          : await this.db.query<{ name: string; owner: string | null; source_provider: string | null; document_type: string | null }>(
              "SELECT original_file_name AS name, uploaded_by AS owner, NULL::text AS source_provider, NULL::text AS document_type FROM knowledge_files WHERE id = $1",
              [sourceId]
            );
      const item = res.rows[0];
      if (!item?.owner || item.source_provider || item.document_type === "ai_memory") return;
      const name = item.name || (sourceType === "document" ? "Document" : "File");
      await writeNotifications(this.db, [item.owner], {
        type: outcome === "ready" ? "kb_document_ready" : "kb_document_failed",
        title: outcome === "ready" ? notificationMessages.kbDocumentReady(name) : notificationMessages.kbDocumentFailed(name),
        link: sourceType === "document" ? notificationLinks.knowledgeDocument(projectId, sourceId) : notificationLinks.knowledgeBase(projectId),
        dedupeKey: outcome === "ready" ? `kb_ready:${sourceId}` : `kb_failed:${sourceId}:${new Date().toISOString().slice(0, 10)}`,
        memberOf: { projectId }
      }, this.logger);
    } catch (err) {
      this.logger.warn(`Knowledge notification failed for ${sourceType}:${sourceId} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Test-case counterpart of processKnowledgeSource above. One vector per test case (no
  // chunking — see V106_testcase_embeddings.sql's comment on why), written to
  // testcase_embeddings rather than knowledge_document_chunks. Shares resolveEmbeddingAllocation/
  // embedTexts (rag-ai-allocation.ts) with the document path — same provider, same platform
  // vector width, no second embedding call site.
  private async processTestcase(job: Job<TestcaseEmbeddingJobPayload>): Promise<void> {
    const { projectId, testcaseId, generation } = job.data;
    // Pre-upgrade jobs lack a durable generation claim. They must be drained before
    // rollout or explicitly re-admitted; never let an unbound retry mutate a current row.
    if (!isTestcaseEmbeddingGeneration(generation)) {
      this.logger.warn("Ignoring unbound testcase embedding job.");
      return;
    }

    type CaseSource = { id: string; title: string; description: string | null; steps: unknown; embedding_content_hash: string | null };
    const params = [testcaseId, projectId, generation];
    const sourceSql = `SELECT id, title, description, steps, embedding_content_hash FROM testcases
       WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
         AND ${TESTCASE_EMBEDDING_GENERATION_SQL} = $3
         AND embedding_status IN ('queued','processing')`;
    const source = (await this.db.query<CaseSource>(sourceSql, params)).rows[0];
    if (!source) return;
    const sameBasis = (current: CaseSource | undefined) => !!current &&
      current.id === source.id && current.title === source.title &&
      current.description === source.description && JSON.stringify(current.steps) === JSON.stringify(source.steps);
    const setCurrentStatus = async (status: string) => {
      const result = await this.db.query(
        `UPDATE testcases SET embedding_status = $2
         WHERE id = $1 AND project_id = $3 AND deleted_at IS NULL
           AND ${TESTCASE_EMBEDDING_GENERATION_SQL} = $4
           AND embedding_status IN ('queued','processing')
           AND title IS NOT DISTINCT FROM $5 AND description IS NOT DISTINCT FROM $6
           AND steps IS NOT DISTINCT FROM $7::jsonb RETURNING id`,
        [testcaseId, status, projectId, generation, source.title, source.description, source.steps == null ? null : JSON.stringify(source.steps)]
      );
      return result.rows.length > 0;
    };

    const text = buildTestcaseEmbeddingText(source);
    if (!text) {
      await setCurrentStatus("unsupported");
      return;
    }

    const { allocation, reason } = await resolveEmbeddingAllocation(this.db, projectId);
    if (!allocation) {
      this.logger.warn(`Cannot embed testcase:${testcaseId} — ${reason}`);
      await setCurrentStatus("pending");
      return;
    }

    const contentHash = createHash("sha256").update(text).digest("hex");
    // Reuse only an actual stored vector of the same model and content, under the
    // current native generation lock. A stale ready flag/hash alone is not proof.
    if (contentHash === source.embedding_content_hash) {
      const reused = await this.db.transaction(async client => {
        const current = (await client.query<CaseSource>(sourceSql + " FOR UPDATE", params)).rows[0];
        if (!sameBasis(current)) return false;
        const existing = await client.query(
          `SELECT testcase_id FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2
           AND content_hash=$3 AND embedding_model=$4 AND embedding IS NOT NULL`,
          [projectId, testcaseId, contentHash, allocation.model]
        );
        if (!existing.rows.length) return false;
        await client.query("UPDATE testcases SET embedding_status = 'ready' WHERE id=$1 AND project_id=$2", [testcaseId, projectId]);
        return true;
      });
      if (reused) return;
    }

    if (!await setCurrentStatus("processing")) return;
    // The write above rechecks generation and input immediately before the provider call.
    // It does not serialize external disclosure with a later revocation.
    const traceSeed = `embed-testcase:${testcaseId}:${contentHash}`;
    const [vector] = await tracedEmbeddingCall(
      {
        traceSeed,
        name: "testcase-embedding",
        projectId,
        provider: allocation.provider,
        model: allocation.model,
        inputCount: 1,
        inputSample: text
      },
      () => embedTexts(allocation, [text])
    );
    if (!vector || vector.length !== RAG_EMBEDDING_DIMENSION || vector.some(cell => !Number.isFinite(cell))) {
      this.logger.warn("Testcase embedding generation has an invalid vector shape.");
      await setCurrentStatus("failed");
      return;
    }

    await this.db.transaction(async client => {
      const current = (await client.query<CaseSource>(sourceSql + " FOR UPDATE", params)).rows[0];
      if (!sameBasis(current)) return;
      await client.query(
        `INSERT INTO testcase_embeddings (project_id, testcase_id, content_hash, embedding_model, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)
         ON CONFLICT (project_id, testcase_id) DO UPDATE
           SET content_hash = EXCLUDED.content_hash, embedding_model = EXCLUDED.embedding_model,
               embedding = EXCLUDED.embedding, updated_at = now()`,
        [projectId, testcaseId, contentHash, allocation.model, `[${vector.join(",")}]`]
      );
      await client.query(
        "UPDATE testcases SET embedding_status = 'ready', embedding_content_hash = $2 WHERE id = $1 AND project_id = $3",
        [testcaseId, contentHash, projectId]
      );
    });
  }

  @OnWorkerEvent("failed")
  async onFailed(job: Job<EmbeddingJobPayload | TestcaseEmbeddingJobPayload> | undefined): Promise<void> {
    if (!job || job.attemptsMade < (job.opts.attempts || 1)) return;
    if (job.name === RAG_TESTCASE_EMBEDDING_JOB_NAME) {
      const { testcaseId, projectId, generation } = job.data as TestcaseEmbeddingJobPayload;
      if (!isTestcaseEmbeddingGeneration(generation)) return;
      // A delayed terminal callback cannot demote a newer attempt or a ready result.
      const result = await this.db.query(
        `UPDATE testcases SET embedding_status = $2
         WHERE id = $1 AND project_id = $3 AND deleted_at IS NULL
           AND ${TESTCASE_EMBEDDING_GENERATION_SQL} = $4
           AND embedding_status IN ('queued','processing') RETURNING id`,
        [testcaseId, "failed", projectId, generation]
      ).catch(() => undefined);
      if (result?.rows.length) this.logger.warn(`Embedding job permanently failed for testcase:${testcaseId}`);
      return;
    }
    const data = job.data as EmbeddingJobPayload;
    const table = data.sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    await this.setStatus(table, data.sourceId, "failed").catch(() => undefined);
    this.logger.warn(`Embedding job permanently failed for ${data.sourceType}:${data.sourceId}`);
    await this.notifyKnowledgeOutcome(data.projectId, data.sourceType, data.sourceId, "failed");
  }

  private async setStatus(table: string, sourceId: string, status: string): Promise<void> {
    await this.db.query(`UPDATE ${table} SET embedding_status = $2 WHERE id = $1`, [sourceId, status]);
  }
}
