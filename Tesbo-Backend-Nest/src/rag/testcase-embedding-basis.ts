import type { DatabaseService } from "../database/database.service";
import { TESTCASE_EMBEDDING_GENERATION_SQL } from "./rag.types";
import { RAG_EMBEDDING_DIMENSION } from "./rag.constants";

/** One native effect owner for the queued worker and explicitly invoked pending-case backfill. */
export interface TestcaseEmbeddingBasis {
  id: string;
  title: string | null;
  description: string | null;
  steps: unknown;
  embedding_content_hash: string | null;
}
export type TestcaseEmbeddingClaim =
  | { kind: "queued"; generation: string }
  | { kind: "pending"; generation: string | null };

function claimPredicate(claim: TestcaseEmbeddingClaim, index: number): string {
  return claim.kind === "queued"
    ? `${TESTCASE_EMBEDDING_GENERATION_SQL} = $${index} AND embedding_status IN ('queued','processing')`
    : `${TESTCASE_EMBEDDING_GENERATION_SQL} IS NOT DISTINCT FROM $${index}::text AND embedding_status = 'pending'`;
}

export function testcaseEmbeddingSourceSql(claim: TestcaseEmbeddingClaim): string {
  return `SELECT id, title, description, steps, embedding_content_hash FROM testcases
       WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
         AND ${claimPredicate(claim, 3)}`;
}

export function sameTestcaseEmbeddingBasis(expected: TestcaseEmbeddingBasis, current: TestcaseEmbeddingBasis | undefined): boolean {
  return !!current && current.id === expected.id && current.title === expected.title &&
    current.description === expected.description && JSON.stringify(current.steps) === JSON.stringify(expected.steps);
}

export async function markTestcaseEmbeddingStatus(db: DatabaseService, projectId: string, source: TestcaseEmbeddingBasis, claim: TestcaseEmbeddingClaim, status: "pending" | "processing" | "failed" | "unsupported"): Promise<boolean> {
  const result = await db.query(
    `UPDATE testcases SET embedding_status = $2
         WHERE id = $1 AND project_id = $3 AND deleted_at IS NULL
           AND ${claimPredicate(claim, 4)}
           AND title IS NOT DISTINCT FROM $5 AND description IS NOT DISTINCT FROM $6
           AND steps IS NOT DISTINCT FROM $7::jsonb RETURNING id`,
    [source.id, status, projectId, claim.generation, source.title, source.description, source.steps == null ? null : JSON.stringify(source.steps)]
  );
  return result.rows.length > 0;
}

/** No provider IO inside this transaction. A superseded or edited source cannot publish. */
export async function publishTestcaseEmbedding(db: DatabaseService, projectId: string, source: TestcaseEmbeddingBasis, claim: TestcaseEmbeddingClaim, contentHash: string, model: string, vector: number[]): Promise<boolean> {
  if (vector.length !== RAG_EMBEDDING_DIMENSION || vector.some(cell => !Number.isFinite(cell))) throw new Error("Invalid testcase embedding vector shape.");
  return db.transaction(async client => {
    const current = (await client.query<TestcaseEmbeddingBasis>(testcaseEmbeddingSourceSql(claim) + " FOR UPDATE", [source.id, projectId, claim.generation])).rows[0];
    if (!sameTestcaseEmbeddingBasis(source, current)) return false;
    await client.query(
      `INSERT INTO testcase_embeddings (project_id, testcase_id, content_hash, embedding_model, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)
       ON CONFLICT (project_id, testcase_id) DO UPDATE
         SET content_hash = EXCLUDED.content_hash, embedding_model = EXCLUDED.embedding_model,
             embedding = EXCLUDED.embedding, updated_at = now()`,
      [projectId, source.id, contentHash, model, `[${vector.join(",")}]`]
    );
    await client.query(
      "UPDATE testcases SET embedding_status = 'ready', embedding_content_hash = $2 WHERE id = $1 AND project_id = $3",
      [source.id, contentHash, projectId]
    );
    return true;
  });
}
