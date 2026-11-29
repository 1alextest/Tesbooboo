import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger } from "@nestjs/common";
import { Queue } from "bullmq";
import { DatabaseService } from "../database/database.service";
import { RAG_EMBEDDING_JOB_NAME, RAG_EMBEDDING_QUEUE, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "./rag.constants";
import { EmbeddingJobPayload, TestcaseEmbeddingJobPayload, TESTCASE_EMBEDDING_GENERATION_SQL, isTestcaseEmbeddingGeneration, EMBEDDING_GENERATION_SQL, isEmbeddingGeneration } from "./rag.types";

// Producer side of the embedding pipeline. Enqueue calls are meant to be fired
// fire-and-forget (`void this.ragIngestion.enqueueEmbedding(...).catch(() => undefined)`)
// from the same write sites that already insert/update knowledge_documents/knowledge_files.
@Injectable()
export class RagIngestionService {
  private readonly logger = new Logger(RagIngestionService.name);

  constructor(
    @InjectQueue(RAG_EMBEDDING_QUEUE) private readonly queue: Queue<EmbeddingJobPayload | TestcaseEmbeddingJobPayload>,
    private readonly db: DatabaseService
  ) {}

  async enqueueEmbedding(payload: EmbeddingJobPayload): Promise<void> {
    if (payload.sourceType !== "document" && payload.sourceType !== "file") return;
    const table = payload.sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    const eligibility = payload.sourceType === "document" ? "AND document_type NOT IN ('user_manual','policy')" : "";
    const queued = await this.db.query<{ generation: string }>(
      `UPDATE ${table} SET embedding_status = 'queued',
         embedding_queued_at = GREATEST(clock_timestamp(), embedding_queued_at + interval '1 microsecond')
       WHERE id = $1 AND project_id = $2 AND organization_id = $3 AND is_deleted = false
         ${eligibility}
       RETURNING ${EMBEDDING_GENERATION_SQL} AS generation`,
      [payload.sourceId, payload.projectId, payload.organizationId]
    ).catch(() => {
      this.logger.warn("Knowledge embedding admission unavailable.");
      return undefined;
    });
    const generation = queued?.rows[0]?.generation;
    if (!isEmbeddingGeneration(generation)) return;
    const admitted: EmbeddingJobPayload = { ...payload, generation };
    await this.queue.add(RAG_EMBEDDING_JOB_NAME, admitted, {
      jobId: `${payload.sourceType}-${payload.sourceId}-g${generation}`,
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 }
    }).catch(async () => {
      this.logger.warn("Knowledge embedding enqueue unavailable.");
      await this.db.query(
        `UPDATE ${table} SET embedding_status = 'pending'
         WHERE id = $1 AND project_id = $2 AND organization_id = $3 AND is_deleted = false
           AND ${EMBEDDING_GENERATION_SQL} = $4 AND embedding_status = 'queued' ${eligibility}`,
        [payload.sourceId, payload.projectId, payload.organizationId, generation]
      ).catch(() => this.logger.warn("Knowledge embedding enqueue recovery unavailable."));
    });
  }

  // Test-case counterpart of enqueueEmbedding, on the same queue/worker/retry config — see
  // RAG_TESTCASE_EMBEDDING_JOB_NAME's comment for why this doesn't get its own queue. Meant to be
  // called fire-and-forget from LegacyService's testcase write paths (createTestCase/
  // updateTestCase/patchTestCaseFromZyra — see legacy.service.ts's enqueueTestcaseEmbedding
  // wrapper), the same way enqueueEmbedding already is for knowledge_documents/knowledge_files.
  //
  // Deliberately NOT called from bulkCreateTestCases (CSV/API import) or
  // zyraBatchInsertTestCases (staged Zyra drafts, which write to ai_generation_requests, not
  // testcases, until a save is confirmed) — out of scope for this pass. Those paths leave newly
  // created rows at embedding_status='pending' (the column default) until either widened into
  // this hook or covered by a future backfill decision.
  async enqueueTestcaseEmbedding(payload: TestcaseEmbeddingJobPayload): Promise<void> {
    const queued = await this.db.query<{ generation: string }>(
      `UPDATE testcases SET embedding_status = 'queued',
         embedding_queued_at = GREATEST(clock_timestamp(), embedding_queued_at + interval '1 microsecond')
       WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
       RETURNING ${TESTCASE_EMBEDDING_GENERATION_SQL} AS generation`,
      [payload.testcaseId, payload.projectId]
    ).catch(() => {
      this.logger.warn("Testcase embedding admission unavailable.");
      return undefined;
    });
    const generation = queued?.rows[0]?.generation;
    // A Redis job ID alone cannot grant work against a missing or unverified native row.
    if (!isTestcaseEmbeddingGeneration(generation)) return;
    const admitted: TestcaseEmbeddingJobPayload = { ...payload, generation };
    await this.queue.add(RAG_TESTCASE_EMBEDDING_JOB_NAME, admitted, {
      jobId: `testcase-${payload.testcaseId}-g${generation}`,
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 }
    }).catch(async () => {
      this.logger.warn("Testcase embedding enqueue unavailable.");
      // An ambiguous Redis acknowledgement may have queued the job. Leaving this generation
      // pending makes a delayed job harmless; only an explicit later enqueue can claim it.
      await this.db.query(
        `UPDATE testcases SET embedding_status = 'pending'
         WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
           AND ${TESTCASE_EMBEDDING_GENERATION_SQL} = $3 AND embedding_status = 'queued'`,
        [payload.testcaseId, payload.projectId, generation]
      ).catch(() => this.logger.warn("Testcase embedding enqueue recovery unavailable."));
    });
  }

  // Re-enqueues anything left in an in-progress status after a restart/crash — same
  // self-healing idiom as resumeInterruptedZyraChatPlans (legacy.service.ts). Safe to call
  // repeatedly from the standpoint of publication: each new admission supersedes earlier
  // work, and stale jobs cannot publish. This is not a deduplicated distributed recovery sweep.
  async resumeInterruptedEmbeddings(): Promise<void> {
    const docs = await this.db
      .query<{ id: string; project_id: string; organization_id: string }>(
        // Governed manuals/policies are under an exposure hold: they are never embedded until a
        // human owner accepts a distribution policy for them, so a restart must not requeue them.
        "SELECT id, project_id, organization_id FROM knowledge_documents WHERE embedding_status IN ('pending','queued','processing') AND is_deleted = false AND document_type NOT IN ('user_manual','policy')"
      )
      .catch(() => ({ rows: [] as Array<{ id: string; project_id: string; organization_id: string }> }));
    const files = await this.db
      .query<{ id: string; project_id: string; organization_id: string }>(
        `SELECT id, project_id, organization_id FROM knowledge_files
         WHERE embedding_status IN ('pending','queued','processing') AND is_deleted = false
           AND (extraction_status IN ('ready','unsupported') OR extraction_status IS NULL)`
      )
      .catch(() => ({ rows: [] as Array<{ id: string; project_id: string; organization_id: string }> }));

    for (const row of docs.rows) {
      await this.enqueueEmbedding({ organizationId: row.organization_id, projectId: row.project_id, sourceType: "document", sourceId: row.id, reason: "reindex" });
    }
    for (const row of files.rows) {
      await this.enqueueEmbedding({ organizationId: row.organization_id, projectId: row.project_id, sourceType: "file", sourceId: row.id, reason: "reindex" });
    }
  }
}
