import { createHash } from "node:crypto";
import { AutomationService } from "./automation.service";
import type { DatabaseService } from "../database/database.service";
import type { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import type { StorageService } from "../storage/storage.service";

describe("automation evidence storage compensation", () => {
  const user = "11a6df91-7f69-4aa1-b999-568091409401";
  const project = "96b4c52b-66cb-4c41-bf57-86c1e5550888";
  const run = "b528478c-c26a-4a4c-af3b-13cb10e4f1f0";
  const execution = "0c4de6af-61f3-453c-8a4b-6173eb7658cd";
  const file = (name: string) => ({
    originalname: name, buffer: Buffer.from("test-image"), mimetype: "image/png", size: 10
  });

  function setup(failAt: number, cleanupFails = false, transactionFault?: {
    at: number; error: Error;
  }) {
    const staged: string[] = [];
    const deleted: string[] = [];
    let attachmentInserts = 0;
    let writes = 0;
    const query = jest.fn(async (sql: string, _params: unknown[] = []) => {
      if (sql.includes("FROM actors a")) return { rows: [{ id: user }] };
      if (sql.includes("FROM cycles WHERE id = $1 AND project_id"))
        return { rows: [{ id: run, name: "CI", closed_at: null }] };
      if (sql.includes("SELECT e.id, ci.id AS cycle_item_id")) {
        return { rows: [{ id: execution, cycle_item_id: "cycle-item", testcase_id: "testcase" }] };
      }
      if (sql.includes("SELECT e.id FROM executions e")) return { rows: [{ id: execution }] };
      if (sql.includes("INSERT INTO attachments")) {
        attachmentInserts++;
        return { rows: [{ id: execution }] };
      }
      return { rows: [] };
    });
    let transactions = 0;
    const transaction = jest.fn(async <T>(fn: (client: { query: typeof query }) => Promise<T>) => {
      const ordinal = ++transactions;
      const result = await fn({ query });
      if (transactionFault?.at === ordinal) throw transactionFault.error;
      return result;
    });
    const legacy = {
      requireProjectAccess: jest.fn().mockResolvedValue({ organization_id: project }),
      requireCurrentProjectAuthority: jest.fn().mockResolvedValue({ organization_id: project })
    };
    const limits = { checkStorageAvailable: jest.fn().mockResolvedValue({ allowed: true }) };
    const uploadError = new Error("storage confirmation failed after bytes were written");
    const cleanupError = new Error("storage cleanup unavailable");
    const storage = {
      put: jest.fn(async (key: string) => {
        // Deliberately simulate a storage operation that creates the object,
        // then throws before responding to the caller.
        staged.push(key);
        writes++;
        if (writes === failAt) throw uploadError;
      }),
      assertStoredBytes: jest.fn(async (_key: string, _expected: Buffer) => undefined),
      delete: jest.fn(async (key: string) => {
        deleted.push(key);
        if (cleanupFails) throw cleanupError;
      })
    };
    const svc = new AutomationService(
      { query, transaction } as unknown as DatabaseService,
      legacy as unknown as LegacyService,
      limits as unknown as PlanLimitsService,
      storage as unknown as StorageService
    );
    return { svc, staged, deleted, storage, uploadError, query, attachmentInserts: () => attachmentInserts };
  }

  it("records server-derived custody only at the native attachment insert", async () => {
    const {svc,query}=setup(0);
    const input=file("proof.png");
    await svc.uploadEvidence(user,{kind:"human_session"},project,run,"CI-TC-1","screenshot",[input]);
    const inserts=query.mock.calls.filter(([sql])=>sql.includes("INSERT INTO attachments"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0][0]).toContain("automation_admission_sha256");
    expect(inserts[0][1]?.slice(8)).toEqual([
      createHash("sha256").update(input.buffer).digest("hex"),"human_session",user,null,null,null
    ]);
  });

  it("cleans an object whose put wrote bytes then threw before confirmation", async () => {
    const { svc, staged, deleted, storage, uploadError, attachmentInserts } = setup(1);
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot", [file("proof.png")]))
      .rejects.toBe(uploadError);
    expect(staged).toHaveLength(1);
    expect(deleted).toEqual(staged);
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(attachmentInserts()).toBe(0);
  });

  it("compensates earlier successful objects and the final partly written object", async () => {
    const { svc, staged, deleted, uploadError, attachmentInserts } = setup(2);
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot", [file("one.png"), file("two.png")]))
      .rejects.toBe(uploadError);
    expect(staged).toHaveLength(2);
    expect(deleted).toEqual(staged);
    expect(attachmentInserts()).toBe(0);
  });

  it("compensates all staged objects when actual-byte verification fails before metadata commit", async () => {
    const { svc, staged, deleted, storage, attachmentInserts } = setup(0);
    const error = new Error("Stored evidence byte verification failed");
    storage.assertStoredBytes.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot", [file("one.png"), file("two.png")])).rejects.toBe(error);
    expect(storage.assertStoredBytes).toHaveBeenNthCalledWith(1, staged[0], file("one.png").buffer);
    expect(storage.assertStoredBytes).toHaveBeenNthCalledWith(2, staged[1], file("two.png").buffer);
    expect(deleted).toEqual(staged);
    expect(attachmentInserts()).toBe(0);
  });

  it.each([
    { label: "metadata COMMIT acknowledgement lost", at: 3, uncertain: true, retain: true, inserts: 2 },
    { label: "metadata known rollback", at: 3, uncertain: false, retain: false, inserts: 2 },
    { label: "authority recheck COMMIT acknowledgement lost before metadata", at: 2, uncertain: true, retain: false, inserts: 0 },
  ])("accounts for staged objects on $label", async ({ at, uncertain, retain, inserts }) => {
    const error = Object.assign(new Error("injected transaction outcome"), { commitUncertain: uncertain });
    const { svc, staged, deleted, storage, attachmentInserts } = setup(0, false, { at, error });
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot",
      [file("one.png"), file("two.png")])).rejects.toBe(error);
    expect(staged).toHaveLength(at === 2 ? 1 : 2);
    expect(attachmentInserts()).toBe(inserts);
    expect(deleted).toEqual(retain ? [] : staged);
    expect(storage.delete).toHaveBeenCalledTimes(retain ? 0 : staged.length);
  });

  it("refuses inconsistent upload metadata before storage or attachment writes", async () => {
    const { svc, storage, attachmentInserts } = setup(0);
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot", [{ ...file("proof.png"), size: 9 }]))
      .rejects.toMatchObject({ status: 400 });
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.assertStoredBytes).not.toHaveBeenCalled();
    expect(attachmentInserts()).toBe(0);
  });

  it("preserves the original upload failure and attempts strict cleanup of every staged key even when cleanup fails", async () => {
    const { svc, staged, storage, uploadError, attachmentInserts } = setup(2, true);
    await expect(svc.uploadEvidence(user, { kind: "human_session" }, project, run, "CI-TC-1", "screenshot", [file("one.png"), file("two.png")]))
      .rejects.toBe(uploadError);
    expect(staged).toHaveLength(2);
    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(storage.delete).toHaveBeenNthCalledWith(1, staged[0], { throwOnFailure: true });
    expect(storage.delete).toHaveBeenNthCalledWith(2, staged[1], { throwOnFailure: true });
    expect(attachmentInserts()).toBe(0);
  });
});
