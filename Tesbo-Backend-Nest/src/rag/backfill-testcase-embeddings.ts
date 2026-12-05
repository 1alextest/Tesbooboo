import { createHash } from "crypto";
import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { Pool, type QueryResult } from "pg";
import { DatabaseService } from "../database/database.service";
import { tracedEmbeddingCall } from "../observability/embedding-trace";
import { startLangfuse, stopLangfuse } from "../observability/langfuse";
import { embedTexts, resolveEmbeddingAllocation } from "./rag-ai-allocation";
import { RAG_EMBEDDING_DIMENSION } from "./rag.constants";
import { buildTestcaseEmbeddingText } from "./testcase-embedding-text";
import { TESTCASE_EMBEDDING_GENERATION_SQL } from "./rag.types";
import { markTestcaseEmbeddingStatus, publishTestcaseEmbedding, sameTestcaseEmbeddingBasis, testcaseEmbeddingSourceSql, type TestcaseEmbeddingBasis, type TestcaseEmbeddingClaim } from "./testcase-embedding-basis";

/*
 * One-off, explicitly-invoked backfill for test cases left at embedding_status='pending' by
 * V106_testcase_embeddings.sql (every test case that existed before that migration ran — the
 * migration itself does no backfill, on purpose, see its own comment). NOT run automatically:
 * unlike RagIngestionService.resumeInterruptedEmbeddings() (which sweeps knowledge_documents/
 * knowledge_files on every backend boot), this script is never called from onModuleInit or
 * anywhere else in the app — it only runs when a human invokes it.
 *
 * Reuses the exact on-write path: resolveEmbeddingAllocation/embedTexts (rag-ai-allocation.ts,
 * the same provider-resolution and HTTP call the live create/update hook uses) and
 * buildTestcaseEmbeddingText (the same text-construction rule rag-embedding.processor.ts uses),
 * so a backfilled row is embedded identically to a freshly-created one.
 *
 * Defaults to a dry run. Dry run still resolves each project's embedding allocation (a DB-only
 * read of workspace_ai_keys/project_ai_key_allocations — no network call to the provider), so its
 * report distinguishes "would embed now" from "would stay pending — no usable key" without
 * spending anything.
 *
 * Usage (from Tesbo-Backend-Nest/):
 *   npx ts-node src/rag/backfill-testcase-embeddings.ts                              # dry run, all projects
 *   npx ts-node src/rag/backfill-testcase-embeddings.ts --execute                    # real run, all projects
 *   npx ts-node src/rag/backfill-testcase-embeddings.ts --execute --project-id=<uuid> # scope to one project
 *   npx ts-node src/rag/backfill-testcase-embeddings.ts --execute --limit=500        # cap rows this invocation
 *   npx ts-node src/rag/backfill-testcase-embeddings.ts --execute --batch-size=25 --rate-limit-ms=2000
 *
 * package.json wires the same pair migrate/migrate:dev and backfill:encrypt-secrets/:dev already
 * use: `backfill:testcase-embeddings` (node dist/..., prod) and `backfill:testcase-embeddings:dev`
 * (ts-node, this file, dev/local).
 */

const BACKFILL_LOCK_KEY = 87261044;

// Conservative defaults, not tuned against a real provider's rate limits — this sweeps every
// project in the database in one run, unlike the on-write path (one project, one test case, one
// request) or even the document pipeline's per-source batch (RAG_EMBEDDING_BATCH_SIZE=96, but
// that is 96 chunks of ONE document under ONE key, not a cross-tenant sweep). A customer's own
// bring-your-own key may be on a much lower tier than this platform's own usage, so the safer
// starting point is fewer requests per second, not more — widen only after watching a real run's
// error rate.
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_RATE_LIMIT_MS = 2000;

interface Args {
  execute: boolean;
  projectId: string | null;
  limit: number | null;
  batchSize: number;
  rateLimitMs: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { execute: false, projectId: null, limit: null, batchSize: DEFAULT_BATCH_SIZE, rateLimitMs: DEFAULT_RATE_LIMIT_MS };
  for (const raw of argv) {
    if (raw === "--execute") args.execute = true;
    else if (raw.startsWith("--project-id=")) args.projectId = raw.slice("--project-id=".length);
    else if (raw.startsWith("--limit=")) args.limit = Number.parseInt(raw.slice("--limit=".length), 10);
    else if (raw.startsWith("--batch-size=")) args.batchSize = Number.parseInt(raw.slice("--batch-size=".length), 10);
    else if (raw.startsWith("--rate-limit-ms=")) args.rateLimitMs = Number.parseInt(raw.slice("--rate-limit-ms=".length), 10);
  }
  if (args.limit !== null && (!Number.isSafeInteger(args.limit) || args.limit < 1)) throw new Error("--limit must be a positive integer.");
  if (!Number.isFinite(args.batchSize) || args.batchSize < 1) args.batchSize = DEFAULT_BATCH_SIZE;
  if (!Number.isFinite(args.rateLimitMs) || args.rateLimitMs < 0) args.rateLimitMs = DEFAULT_RATE_LIMIT_MS;
  return args;
}

function loadEnv() {
  const envPath = path.join(process.cwd(), ".env");
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  } else {
    dotenv.config();
  }
}

function normalizeDatabaseUrl(raw: string): string {
  const value = raw.trim();
  if (value.startsWith("jdbc:postgresql://")) return value.slice("jdbc:".length);
  if (value.startsWith("jdbc:postgres://")) return value.slice("jdbc:".length);
  return value;
}

interface PendingRow extends TestcaseEmbeddingBasis {
  project_id: string;
  generation: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  const databaseUrl = normalizeDatabaseUrl(process.env.DATABASE_URL ?? "postgresql://localhost:5432/tesbo");
  // Keep one connection for the session advisory lock and a second for DatabaseService.
  // With max=1 the first pool.query waits for the client we are already holding.
  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 });
  const db = new DatabaseService(pool);

  const client = await pool.connect();
  try {
    if (args.execute) {
      // The standalone CLI does not run Nest's bootstrap lifecycle. Dry runs
      // must remain free of provider/observability requests.
      await startLangfuse();
      // Only the real-write path takes the lock — two dry runs reading the same rows is harmless,
      // but two EXECUTE runs racing over the same pending rows is not something to allow silently.
      await client.query("SELECT pg_advisory_lock($1)", [BACKFILL_LOCK_KEY]);
    }

    const projectFilter = args.projectId ? `AND project_id = $1` : "";
    const params = args.projectId ? [args.projectId] : [];
    const totalPendingRes = await db.query<{ count: string }>(
      `SELECT count(*) FROM testcases WHERE embedding_status = 'pending' AND deleted_at IS NULL ${projectFilter}`,
      params
    );
    const totalPending = Number(totalPendingRes.rows[0]?.count ?? 0);

    const projectsRes = await db.query<{ project_id: string; count: string }>(
      `SELECT project_id, count(*) FROM testcases WHERE embedding_status = 'pending' AND deleted_at IS NULL ${projectFilter}
       GROUP BY project_id ORDER BY count(*) DESC`,
      params
    );

    console.log(`${args.execute ? "EXECUTE" : "DRY RUN"} — ${totalPending} pending test case(s) across ${projectsRes.rows.length} project(s).`);
    if (args.projectId) console.log(`Scoped to project ${args.projectId}.`);
    if (args.limit) console.log(`Capped at ${args.limit} row(s) this invocation.`);
    console.log(`Batch size: ${args.batchSize} test case(s) per embeddings call. Rate limit: ${args.rateLimitMs}ms between calls.`);
    console.log("");

    let wouldEmbedProjects = 0;
    let wouldStayPendingProjects = 0;
    let wouldEmbedRows = 0;
    let wouldStayPendingRows = 0;

    let processed = 0;
    let embedded = 0;
    let failed = 0;
    let superseded = 0;
    let apiCalls = 0;

    for (const projectRow of projectsRes.rows) {
      const projectId = projectRow.project_id;
      const pendingInProject = Number(projectRow.count);
      const { allocation, reason } = await resolveEmbeddingAllocation(db, projectId);

      if (!allocation) {
        wouldStayPendingProjects++;
        wouldStayPendingRows += pendingInProject;
        console.log(`  project ${projectId}: ${pendingInProject} pending — NO USABLE KEY (${reason})`);
        continue;
      }
      wouldEmbedProjects++;
      wouldEmbedRows += pendingInProject;
      console.log(`  project ${projectId}: ${pendingInProject} pending — would embed via ${allocation.provider}/${allocation.model}`);

      if (!args.execute) continue;
      if (args.limit && processed >= args.limit) continue;

      // One ordered pass per project. A row superseded or returned to pending
      // by another producer must not be reselected indefinitely in this invocation.
      let cursor: string | null = null;
      while (true) {
        if (args.limit && processed >= args.limit) break;
        const batchLimit = args.limit ? Math.min(args.batchSize, args.limit - processed) : args.batchSize;
        const rowsRes: QueryResult<PendingRow> = await db.query<PendingRow>(
          `SELECT id, project_id, title, description, steps, embedding_content_hash, ${TESTCASE_EMBEDDING_GENERATION_SQL} AS generation FROM testcases
           WHERE embedding_status = 'pending' AND deleted_at IS NULL AND project_id = $1
             AND ($3::uuid IS NULL OR id > $3::uuid)
           ORDER BY id LIMIT $2`,
          [projectId, batchLimit, cursor]
        );
        if (!rowsRes.rows.length) break;
        cursor = rowsRes.rows[rowsRes.rows.length - 1].id;
        processed += rowsRes.rows.length;

        // Do not claim a permanent processing state for a standalone CLI; if it dies
        // before publication, pending rows remain eligible for an explicitly invoked retry.
        // Re-resolve the provider for this batch, then compare the native pending generation
        // and exact text immediately before constructing the provider input.
        const currentAllocation = (await resolveEmbeddingAllocation(db, projectId)).allocation;
        if (!currentAllocation) {
          console.warn(`  project ${projectId}: allocation unavailable during backfill; remaining rows stay pending.`);
          break;
        }
        const prepared: Array<{ row: PendingRow; claim: TestcaseEmbeddingClaim; text: string }> = [];
        for (const row of rowsRes.rows) {
          const claim: TestcaseEmbeddingClaim = { kind: "pending", generation: row.generation };
          const current = (await db.query<TestcaseEmbeddingBasis>(testcaseEmbeddingSourceSql(claim), [row.id, projectId, claim.generation])).rows[0];
          if (!sameTestcaseEmbeddingBasis(row, current)) {
            superseded++;
            continue;
          }
          const text = buildTestcaseEmbeddingText(row);
          if (!text) {
            if (!await markTestcaseEmbeddingStatus(db, projectId, row, claim, "unsupported")) superseded++;
            continue;
          }
          prepared.push({ row, claim, text });
        }
        if (prepared.length) {
          apiCalls++;
          const traceSeed = `embed-backfill-testcase:${projectId}:${prepared.map(item => item.row.id).join(",")}`;
          let vectors: number[][] | null = null;
          try {
            vectors = await tracedEmbeddingCall(
              {
                traceSeed,
                name: "testcase-embedding-backfill",
                projectId,
                provider: currentAllocation.provider,
                model: currentAllocation.model,
                inputCount: prepared.length,
                inputSample: prepared[0].text
              },
              () => embedTexts(currentAllocation, prepared.map(item => item.text))
            );
          } catch {
            console.warn(`    batch embeddings call unavailable for project ${projectId}.`);
          }
          // Use the same transaction-bound publication owner as the queued worker.
          // Each native row retains an independent outcome; a stale or malformed result
          // cannot delete a valid vector or demote a newer queued/ready generation.
          for (let k = 0; k < prepared.length; k++) {
            const { row, claim, text } = prepared[k];
            const vector = vectors?.length === prepared.length ? vectors[k] : undefined;
            if (!vector || vector.length !== RAG_EMBEDDING_DIMENSION || vector.some(cell => !Number.isFinite(cell))) {
              if (await markTestcaseEmbeddingStatus(db, projectId, row, claim, "failed")) failed++;
              else superseded++;
              continue;
            }
            const contentHash = createHash("sha256").update(text).digest("hex");
            const published = await publishTestcaseEmbedding(db, projectId, row, claim, contentHash, currentAllocation.model, vector);
            if (published) embedded++;
            else superseded++;
          }
        }
        if (args.rateLimitMs > 0) await sleep(args.rateLimitMs);
      }
    }

    console.log("");
    if (!args.execute) {
      console.log(
        `DRY RUN summary: ${wouldEmbedRows} row(s) across ${wouldEmbedProjects} project(s) would be embedded today; ` +
          `${wouldStayPendingRows} row(s) across ${wouldStayPendingProjects} project(s) would stay pending (no usable key). ` +
          "No provider calls were made and nothing was written."
      );
    } else {
      console.log(`EXECUTE summary: considered ${processed} row(s), embedded ${embedded}, failed ${failed}, superseded ${superseded}, ${apiCalls} embeddings API call(s) made.`);
    }
  } finally {
    if (args.execute) {
      await client.query("SELECT pg_advisory_unlock($1)", [BACKFILL_LOCK_KEY]).catch(() => undefined);
      await stopLangfuse();
    }
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
