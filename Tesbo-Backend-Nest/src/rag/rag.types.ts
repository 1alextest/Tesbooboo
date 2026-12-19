export type RagSourceType = "document" | "file";

export interface EmbeddingJobPayload {
  organizationId: string;
  projectId: string;
  sourceType: RagSourceType;
  sourceId: string;
  reason: "created" | "updated" | "transcribed" | "reindex";
  /** Server-issued native admission. Absent on pre-upgrade payloads. */
  generation?: string;
}

// No organizationId — unlike knowledge_documents/knowledge_files, testcases has no
// organization_id column at all (only project_id), and testcase_embeddings mirrors that.
export interface TestcaseEmbeddingJobPayload {
  projectId: string;
  testcaseId: string;
  reason: "created" | "updated" | "reindex";
  /** Server-issued durable enqueue generation. Absent only on pre-upgrade queue payloads. */
  generation?: string;
}

// Use the existing native operational timestamp at PostgreSQL microsecond precision.
// Never round through JavaScript Date or a JSON number.
export const EMBEDDING_GENERATION_SQL = "(extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text";
export const TESTCASE_EMBEDDING_GENERATION_SQL = EMBEDDING_GENERATION_SQL;
export function isEmbeddingGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,19}$/.test(value);
}
export const isTestcaseEmbeddingGeneration = isEmbeddingGeneration;

// Returned by RagRetrievalService.findSimilarTestcases — not consumed anywhere yet.
export interface SimilarTestcaseMatch {
  testcaseId: string;
  cosineSimilarity: number;
}

export interface RagChunk {
  chunkIndex: number;
  headingPath: string | null;
  content: string;
  tokenCount: number;
}

export interface RetrievedKnowledgeItem {
  title: string;
  content: string;
  citation: { sourceType: RagSourceType; sourceId: string; versionId?: string; headingPath: string | null };
  score: number;
}

// "none": no semantic score to judge by (ANN never ran, or nothing cleared RAG_MIN_SIMILARITY) —
// any items present came from keyword (FTS) matching alone.
// "weak": the top semantic match cleared RAG_MIN_SIMILARITY but not RAG_CONFIDENT_SIMILARITY.
// "strong": the top semantic match cleared RAG_CONFIDENT_SIMILARITY.
export type RagRetrievalConfidence = "none" | "weak" | "strong";
