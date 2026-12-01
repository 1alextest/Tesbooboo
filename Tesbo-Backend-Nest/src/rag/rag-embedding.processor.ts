import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { createHash } from "crypto";
import type { Job } from "bullmq";
import { DatabaseService } from "../database/database.service";
import { isKnowledgeDocumentEmbeddingType, KNOWLEDGE_DOCUMENT_EMBEDDING_TYPE_SQL } from "../legacy/knowledge-document-revision";
import { notificationLinks, notificationMessages } from "../legacy/notification-events";
import { writeNotifications } from "../legacy/notification-writer";
import { tracedEmbeddingCall } from "../observability/embedding-trace";
import { embedTexts, resolveEmbeddingAllocation } from "./rag-ai-allocation";
import { RagChunkingService } from "./rag-chunking.service";
import { RAG_EMBEDDING_BATCH_SIZE, RAG_EMBEDDING_DIMENSION, RAG_EMBEDDING_QUEUE, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "./rag.constants";
import { EmbeddingJobPayload, TestcaseEmbeddingJobPayload, TESTCASE_EMBEDDING_GENERATION_SQL, isTestcaseEmbeddingGeneration, EMBEDDING_GENERATION_SQL, isEmbeddingGeneration } from "./rag.types";
import { buildTestcaseEmbeddingText } from "./testcase-embedding-text";
import { markTestcaseEmbeddingStatus, publishTestcaseEmbedding, sameTestcaseEmbeddingBasis, testcaseEmbeddingSourceSql, type TestcaseEmbeddingBasis, type TestcaseEmbeddingClaim } from "./testcase-embedding-basis";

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
    const { organizationId, projectId, sourceType, sourceId, generation } = job.data;
    if ((sourceType !== "document" && sourceType !== "file") || !isEmbeddingGeneration(generation)) {
      this.logger.warn("Ignoring unbound knowledge embedding job.");
      return;
    }
    const table = sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    const contentColumn = sourceType === "document" ? "content_text" : "extracted_text";
    // Only documents carry governed types. Selected so a job queued before an item became (or
    // was created as) a governed manual/policy can never put its text on the embedding wire.
    const typeColumn = sourceType === "document" ? ", document_type" : "";

    type KnowledgeSource = { id: string; organization_id: string; content: string | null; embedding_content_hash: string | null; document_type?: string | null };
    const sourceSql = `SELECT id, organization_id, ${contentColumn} AS content, embedding_content_hash${typeColumn}
      FROM ${table} WHERE id = $1 AND project_id = $2 AND organization_id = $3 AND is_deleted = false
        AND ${EMBEDDING_GENERATION_SQL} = $4 AND embedding_status IN ('queued','processing')`;
    const sourceParams = [sourceId, projectId, organizationId, generation];
    const sourceRes = await this.db.query<KnowledgeSource>(sourceSql, sourceParams);
    const source = sourceRes.rows[0];
    // Missing/deleted/foreign source: the queued identity cannot authorize a status write.
    if (!source || source.organization_id !== organizationId) return;

    // Compare the exact text and document type, rather than treating an old ready flag or
    // derivative hash as proof of current source identity. Whitespace-only changes can be
    // conservatively retried; no historical observation is changed.
    const sameBasis = (current: KnowledgeSource | undefined): boolean =>
      !!current && current.id === source.id && current.organization_id === organizationId &&
      current.content === source.content && current.document_type === source.document_type;
    const currentBasis = async (): Promise<boolean> =>
      sameBasis((await this.db.query<KnowledgeSource>(sourceSql, sourceParams)).rows[0]);
    const setCurrentStatus = async (status: string): Promise<boolean> => {
      const result = await this.db.query(
        `UPDATE ${table} SET embedding_status = $2 WHERE id = $1 AND project_id = $3
           AND organization_id = $4 AND is_deleted = false AND ${EMBEDDING_GENERATION_SQL} = $5
           AND embedding_status IN ('queued','processing') AND ${contentColumn} IS NOT DISTINCT FROM $6
           ${sourceType === "document" ? "AND document_type IS NOT DISTINCT FROM $7" : ""} RETURNING id`,
        [sourceId, status, projectId, organizationId, generation, source.content, ...(sourceType === "document" ? [source.document_type] : [])]
      );
      return result.rows.length > 0;
    };

    // A governed or otherwise unadmitted type must not reach an embedding provider,
    // even when an obsolete or manually queued job exists for the source.
    if (sourceType === "document" && !isKnowledgeDocumentEmbeddingType(source.document_type)) {
      await setCurrentStatus("unsupported");
      return;
    }

    const content = String(source.content || "").trim();
    if (!content) {
      await setCurrentStatus("unsupported");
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
      await setCurrentStatus("pending");
      return;
    }

    const contentHash = createHash("sha256").update(content).digest("hex");
    const chunks = this.chunking.chunk(content);
    if (!chunks.length) {
      await setCurrentStatus("unsupported");
      return;
    }

    if (contentHash === source.embedding_content_hash) {
      const reused = await this.db.transaction(async client => {
        const current = (await client.query<KnowledgeSource>(sourceSql + " FOR UPDATE", sourceParams)).rows[0];
        if (!sameBasis(current)) return false;
        // Hash equality alone does not prove all current chunks exist in the selected model.
        const stored = await client.query<{ chunk_index: number; heading_path: string | null; content: string; token_count: number }>(
          `SELECT chunk_index, heading_path, content, token_count FROM knowledge_document_chunks
           WHERE project_id=$1 AND organization_id=$2 AND source_type=$3 AND source_id=$4
             AND content_hash=$5 AND embedding_model=$6 AND embedding IS NOT NULL ORDER BY chunk_index`,
          [projectId, organizationId, sourceType, sourceId, contentHash, allocation.model]
        );
        if (stored.rows.length !== chunks.length || stored.rows.some((row, i) =>
          row.chunk_index !== chunks[i].chunkIndex || row.heading_path !== chunks[i].headingPath ||
          row.content !== chunks[i].content || row.token_count !== chunks[i].tokenCount)) return false;
        await client.query(`UPDATE ${table} SET embedding_status = 'ready' WHERE id=$1 AND project_id=$2 AND organization_id=$3`,
          [sourceId, projectId, organizationId]);
        return true;
      });
      if (reused) return;
    }
    if (!await setCurrentStatus("processing")) return;

    // Deterministic per-content-version trace id — recomputable from data already stored
    // (embedding_content_hash), the same "no trace_id column, no backfill" philosophy
    // startZyraTurn uses for chat messages. One batch = one Langfuse observation, all landing
    // under this same trace id, so a multi-batch document shows exactly which batch failed
    // rather than one opaque "job failed" line.
    const traceSeed = `embed-doc:${sourceType}:${sourceId}:${contentHash}`;
    const embeddings: number[][] = [];
    for (let i = 0; i < chunks.length; i += RAG_EMBEDDING_BATCH_SIZE) {
      const batch = chunks.slice(i, i + RAG_EMBEDDING_BATCH_SIZE);
      // Best-effort preflight before each batch. This is not an atomic provider-egress
      // authorization fence; a source can still change after the read and before transport.
      if (!await currentBasis()) return;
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

    // A partial/mis-sized replacement is not a ready index. Preserve the last stored
    // generation; a reader must separately verify its freshness against the parent.
    if (embeddings.length !== chunks.length || embeddings.some((vector) =>
      !vector || vector.length !== RAG_EMBEDDING_DIMENSION || vector.some((cell) => !Number.isFinite(cell)))) {
      this.logger.warn("Knowledge embedding generation has an invalid vector shape.");
      if (await setCurrentStatus("failed")) await this.notifyKnowledgeOutcome(projectId, organizationId, sourceType, sourceId, generation, "failed");
      return;
    }

    const published = await this.db.transaction(async (client) => {
      // Same transaction and parent lock for basis validation, replacement and ready status.
      // No network request is made while holding this lock. An old job cannot overwrite a
      // newer source's chunks or mark a changed/deleted/foreign parent ready.
      const current = (await client.query<KnowledgeSource>(sourceSql + " FOR UPDATE", sourceParams)).rows[0];
      if (!sameBasis(current)) return false;
      await client.query("DELETE FROM knowledge_document_chunks WHERE project_id = $1 AND source_type = $2 AND source_id = $3", [
        projectId,
        sourceType,
        sourceId
      ]);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const vector = embeddings[i];
        await client.query(
          `INSERT INTO knowledge_document_chunks
             (organization_id, project_id, source_type, source_id, chunk_index, heading_path, content, token_count, content_hash, embedding_model, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::vector)`,
          [
            organizationId,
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
      // Operational state is not an authored edit. Do not change updated_at.
      await client.query(`UPDATE ${table} SET embedding_status = 'ready', embedding_content_hash = $2
        WHERE id = $1 AND project_id = $3 AND organization_id = $4 AND is_deleted = false`,
        [sourceId, contentHash, projectId, organizationId]);
      return true;
    });
    if (!published) return;
    await this.notifyKnowledgeOutcome(projectId, organizationId, sourceType, sourceId, generation, "ready");
  }

  /**
   * "[Name] is ready to use with Zyra." / "We couldn't process [Name]." for whoever created or
   * uploaded the item. Only for items a person put there: documents mirrored from Jira / Linear /
   * Notion and Zyra's own memory document are indexed by the system, usually in bulk, and would
   * bury the bell. "Ready" is announced once per item, the first time it is indexed (the dedupe key
   * has no content hash), not on every later re-index after an edit. Never throws.
   * Uses writeNotifications, not LegacyService, for the circular-import reason at the top of the file.
   */
  private async notifyKnowledgeOutcome(projectId: string, organizationId: string, sourceType: "document" | "file", sourceId: string, generation: string, outcome: "ready" | "failed"): Promise<void> {
    try {
      const res =
        sourceType === "document"
          ? await this.db.query<{ name: string; owner: string | null; source_provider: string | null; document_type: string | null }>(
              `SELECT title AS name, created_by AS owner, source_provider, document_type FROM knowledge_documents
               WHERE id=$1 AND project_id=$2 AND organization_id=$3 AND is_deleted=false
                 AND ${EMBEDDING_GENERATION_SQL}=$4 AND embedding_status=$5 AND ${KNOWLEDGE_DOCUMENT_EMBEDDING_TYPE_SQL}`,
              [sourceId, projectId, organizationId, generation, outcome]
            )
          : await this.db.query<{ name: string; owner: string | null; source_provider: string | null; document_type: string | null }>(
              `SELECT original_file_name AS name, uploaded_by AS owner, NULL::text AS source_provider, NULL::text AS document_type FROM knowledge_files
               WHERE id=$1 AND project_id=$2 AND organization_id=$3 AND is_deleted=false
                 AND ${EMBEDDING_GENERATION_SQL}=$4 AND embedding_status=$5`,
              [sourceId, projectId, organizationId, generation, outcome]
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

    const claim: TestcaseEmbeddingClaim = { kind: "queued", generation };
    const params = [testcaseId, projectId, generation];
    const sourceSql = testcaseEmbeddingSourceSql(claim);
    const source = (await this.db.query<TestcaseEmbeddingBasis>(sourceSql, params)).rows[0];
    if (!source) return;
    const setCurrentStatus = (status: "pending" | "processing" | "failed" | "unsupported") =>
      markTestcaseEmbeddingStatus(this.db, projectId, source, claim, status);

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
        const current = (await client.query<TestcaseEmbeddingBasis>(sourceSql + " FOR UPDATE", params)).rows[0];
        if (!sameTestcaseEmbeddingBasis(source, current)) return false;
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

    await publishTestcaseEmbedding(this.db, projectId, source, claim, contentHash, allocation.model, vector);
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
    if ((data.sourceType !== "document" && data.sourceType !== "file") || !isEmbeddingGeneration(data.generation)) return;
    const table = data.sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    const eligibility = data.sourceType === "document" ? `AND ${KNOWLEDGE_DOCUMENT_EMBEDDING_TYPE_SQL}` : "";
    const result = await this.db.query(
      `UPDATE ${table} SET embedding_status = $2 WHERE id=$1 AND project_id=$3 AND organization_id=$4 AND is_deleted=false
         AND ${EMBEDDING_GENERATION_SQL}=$5 AND embedding_status IN ('queued','processing') ${eligibility} RETURNING id`,
      [data.sourceId, "failed", data.projectId, data.organizationId, data.generation]
    ).catch(() => undefined);
    if (!result?.rows.length) return;
    this.logger.warn(`Embedding job permanently failed for ${data.sourceType}:${data.sourceId}`);
    await this.notifyKnowledgeOutcome(data.projectId, data.organizationId, data.sourceType, data.sourceId, data.generation, "failed");
  }
}
