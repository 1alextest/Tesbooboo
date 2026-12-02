/*
 * Regression coverage for the enqueue generation in the job id.
 *
 * The bug this pins: BullMQ dedupes an add against EVERY job with the same jobId that still
 * exists, including completed ones retained by removeOnComplete. With a fixed `testcase-<id>`
 * id, editing a case after its create-job completed left the row at embedding_status='queued'
 * (the status UPDATE ran) while the add was silently dropped — no embedding refresh and no
 * return to 'pending'. The e2e fixture in e2e/utils/zyra-answer-feedback.ts exposed it in CI.
 *
 * These tests use a mocked queue so they assert our side of the contract: each write generation
 * carries its durable native generation. Distinct testcase admissions supersede rather than coalesce.
 */

import type { Queue } from "bullmq";
import type { DatabaseService } from "../database/database.service";
import { RagIngestionService } from "./rag-ingestion.service";
import { RAG_EMBEDDING_JOB_NAME, RAG_TESTCASE_EMBEDDING_JOB_NAME } from "./rag.constants";

function fixture(generations: string[]) {
  const query = jest.fn();
  for (const generation of generations) query.mockResolvedValueOnce({ rows: [{ generation }] });
  const add = jest.fn().mockResolvedValue(undefined);
  const service = new RagIngestionService(
    { add } as unknown as Queue,
    { query } as unknown as DatabaseService
  );
  return { service, query, add };
}

function jobIds(add: jest.Mock): string[] {
  return add.mock.calls.map(([, , options]) => (options as { jobId: string }).jobId);
}

describe("RagIngestionService — enqueue generations", () => {
  it("gives a later testcase edit a different job id from the create", async () => {
    const { service, add } = fixture(["1000", "2000"]);

    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "created" });
    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "updated" });

    expect(add.mock.calls.map(([name]) => name)).toEqual([RAG_TESTCASE_EMBEDDING_JOB_NAME, RAG_TESTCASE_EMBEDDING_JOB_NAME]);
    expect(jobIds(add)).toEqual(["testcase-t-g1000", "testcase-t-g2000"]);
    expect(add.mock.calls.map(([, data]) => data.generation)).toEqual(["1000", "2000"]);
  });

  it("does not accept a caller-supplied testcase generation in place of the native admission", async () => {
    const { service, add } = fixture(["1001"]);
    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "updated", generation: "999" });
    expect(jobIds(add)).toEqual(["testcase-t-g1001"]);
    expect(add.mock.calls[0][1].generation).toBe("1001");
  });

  it("records the durable enqueue signal in the same statement that mints the id", async () => {
    const { service, query } = fixture(["1000"]);

    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "created" });

    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("embedding_status = 'queued'");
    expect(sql).toContain("GREATEST(clock_timestamp(), embedding_queued_at + interval '1 microsecond')");
    expect(sql).toContain("RETURNING (extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text AS generation");
    expect(sql).toContain("project_id = $2 AND deleted_at IS NULL");
  });

  it("gives a later document edit a different job id from the first enqueue", async () => {
    const { service, add } = fixture(["1000", "2000"]);

    await service.enqueueEmbedding({ organizationId: "o", projectId: "p", sourceType: "document", sourceId: "d", reason: "created" });
    await service.enqueueEmbedding({ organizationId: "o", projectId: "p", sourceType: "document", sourceId: "d", reason: "updated" });

    expect(add.mock.calls.map(([name]) => name)).toEqual([RAG_EMBEDDING_JOB_NAME, RAG_EMBEDDING_JOB_NAME]);
    expect(jobIds(add)).toEqual(["document-d-g1000", "document-d-g2000"]);
    expect(add.mock.calls.map(([, data]) => data.generation)).toEqual(["1000", "2000"]);
  });

  it.each(["document", "file"] as const)("admits %s work only against the native scoped generation", async sourceType => {
    const { service, query, add } = fixture(["1001"]);
    await service.enqueueEmbedding({ organizationId: "o", projectId: "p", sourceType, sourceId: "d", reason: "updated", generation: "999" });
    const [sql, args] = query.mock.calls[0];
    expect(sql).toContain("GREATEST(clock_timestamp(), embedding_queued_at + interval '1 microsecond')");
    expect(sql).toContain("project_id = $2 AND organization_id = $3 AND is_deleted = false");
    expect(args).toEqual(["d", "p", "o"]);
    expect(add.mock.calls[0][1].generation).toBe("1001");
    if (sourceType === "document") expect(sql).toContain("document_type IN ('general','requirement_note','test_data_note','api_note','release_note','skill','ai_memory')");
  });

  it("does not queue a knowledge source when its native admission failed or found no row", async () => {
    const query = jest.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce({ rows: [] });
    const add = jest.fn();
    const service = new RagIngestionService({ add } as unknown as Queue, { query } as unknown as DatabaseService);
    for (const sourceType of ["document", "file"] as const) {
      await service.enqueueEmbedding({ organizationId: "o", projectId: "p", sourceType, sourceId: "d", reason: "updated" });
    }
    expect(add).not.toHaveBeenCalled();
  });

  it("recovers an ambiguous knowledge queue acknowledgement only for its still-queued generation", async () => {
    const { service, add, query } = fixture(["1001"]);
    add.mockRejectedValueOnce(new Error("queue unavailable"));
    query.mockResolvedValueOnce({ rows: [] });
    await service.enqueueEmbedding({ organizationId: "o", projectId: "p", sourceType: "file", sourceId: "f", reason: "updated" });
    expect(query.mock.calls[1][0]).toContain("embedding_status = 'pending'");
    expect(query.mock.calls[1][0]).toContain("embedding_status = 'queued'");
    expect(query.mock.calls[1][0]).toContain("(extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text = $4");
    expect(query.mock.calls[1][1]).toEqual(["f", "p", "o", "1001"]);
  });

  it("never re-enqueues governed manuals or policies from the boot-time sweep", async () => {
    const query = jest.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const add = jest.fn().mockResolvedValue(undefined);
    const service = new RagIngestionService(
      { add } as unknown as Queue,
      { query } as unknown as DatabaseService
    );

    await service.resumeInterruptedEmbeddings();

    const [documentsSql] = query.mock.calls[0] as [string, unknown[]];
    expect(documentsSql).toContain("document_type IN ('general','requirement_note','test_data_note','api_note','release_note','skill','ai_memory')");
    expect(add).not.toHaveBeenCalled();
  });

  it("refuses unbound testcase work when admission fails or finds no native row", async () => {
    const query = jest.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce({ rows: [] });
    const add = jest.fn().mockResolvedValue(undefined);
    const service = new RagIngestionService({ add } as unknown as Queue, { query } as unknown as DatabaseService);
    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "created" });
    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "updated" });
    expect(add).not.toHaveBeenCalled();
  });

  it("recovers a failed queue acknowledgement only for its still-queued generation", async () => {
    const { service, add, query } = fixture(["1000"]);
    add.mockRejectedValueOnce(new Error("queue unavailable"));
    query.mockResolvedValueOnce({ rows: [] });
    await service.enqueueTestcaseEmbedding({ projectId: "p", testcaseId: "t", reason: "created" });
    expect(query.mock.calls[1][0]).toContain("embedding_status = 'pending'");
    expect(query.mock.calls[1][0]).toContain("embedding_status = 'queued'");
    expect(query.mock.calls[1][0]).toContain("(extract(epoch FROM embedding_queued_at) * 1000000)::bigint::text = $3");
    expect(query.mock.calls[1][1]).toEqual(["t", "p", "1000"]);
  });
});
