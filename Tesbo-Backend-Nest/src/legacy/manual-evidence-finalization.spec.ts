import { ConflictException, ForbiddenException } from "@nestjs/common";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";
import { DatabaseService } from "../database/database.service";
import type { Pool } from "pg";

describe("manual execution evidence — automation finalization boundary", () => {
  const user = "11a6df91-7f69-4aa1-b999-568091409401";
  const project = "96b4c52b-66cb-4c41-bf57-86c1e5550888";
  const runId = "b528478c-c26a-4a4c-af3b-13cb10e4f1f0";
  const executionId = "f899e70f-58c6-4c11-819b-c76590126ae1";
  const file = { buffer: Buffer.from("png"), originalname: "proof.png", mimetype: "image/png", size: 3 };

  type RevocationPhase = "quota" | "first_put" | "run_lock" | "target_read";
  function setup(options: { closed?: boolean; closeDuringUpload?: boolean; source?: string; revokeAt?: RevocationPhase } = {}) {
    let closed = options.closed ?? false;
    let currentAuthority = true;
    const stored: string[] = [];
    const removed: string[] = [];
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("FROM executions e") && sql.includes("JOIN projects p"))
        return { rows: [{ id: executionId, project_id: project, organization_id: project }] };
      if (sql.includes("FROM cycles WHERE id = $1") && sql.includes("FOR UPDATE")) {
        if (options.revokeAt === "run_lock") currentAuthority = false;
        return { rows: [{ id: runId, source: options.source ?? "automation", closed_at: closed ? new Date() : null }] };
      }
      if (sql.includes("SELECT e.id FROM executions e JOIN cycle_items ci")) {
        if (options.revokeAt === "target_read") currentAuthority = false;
        return { rows: [{ id: executionId }] };
      }
      if (sql.includes("INSERT INTO attachments"))
        return { rows: [{ id: "evidence-1", file_name: file.originalname }] };
      return { rows: [] };
    });
    const db = {
      query,
      transaction: async <T>(fn: (client: { query: typeof query }) => Promise<T>) => fn({ query })
    } as unknown as DatabaseService;
    const svc = makeLegacy(db);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    const authority = jest.spyOn(svc, "requireCurrentProjectAuthority").mockImplementation(async () => {
      if (!currentAuthority) throw new ForbiddenException({ error: "Current membership required" });
      return {} as never;
    });
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    Object.assign(svc, {
      planLimits: { assertStorageAvailable: async () => { if (options.revokeAt === "quota") currentAuthority = false; } },
      storage: {
        put: async (key: string) => {
          stored.push(key);
          if (options.closeDuringUpload) closed = true;
          if (options.revokeAt === "first_put" && stored.length === 1) currentAuthority = false;
        },
        delete: async (key: string) => { removed.push(key); }
      }
    });
    return { svc, stored, removed, query, authority, activity, isAuthorized: () => currentAuthority };
  }

  it("rejects evidence for finalized automated runs and compensates staged storage", async () => {
    const { svc, stored, removed, query } = setup({ closed: true });
    await expect(svc.uploadExecutionAttachments(runId, user, executionId, [file]))
      .rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual(stored);
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO attachments"))).toBe(false);
  });

  it("rejects upload racing a run close and removes the uploaded object", async () => {
    const { svc, stored, removed, query } = setup({ closeDuringUpload: true });
    await expect(svc.uploadExecutionAttachments(runId, user, executionId, [file]))
      .rejects.toBeInstanceOf(ConflictException);
    expect(stored).toHaveLength(1);
    expect(removed).toEqual(stored);
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO attachments"))).toBe(false);
  });

  it("preserves evidence uploads for manual runs, even when completed", async () => {
    const { svc, stored, removed, query } = setup({ source: "manual", closed: true });
    const result = await svc.uploadExecutionAttachments(runId, user, executionId, [file]);
    expect(result.total).toBe(1);
    expect(stored).toHaveLength(1);
    expect(removed).toHaveLength(0);
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO attachments"))).toBe(true);
  });

  it.each([
    { revokeAt: "quota", staged: 0 },
    { revokeAt: "first_put", staged: 1 },
    { revokeAt: "run_lock", staged: 2 },
    { revokeAt: "target_read", staged: 2 }
  ] as const)("rechecks membership at $revokeAt before any further evidence effect", async ({ revokeAt, staged }) => {
    const t = setup({ source: "manual", revokeAt });
    await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, [file, { ...file, originalname: "other.png" }]))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(t.isAuthorized()).toBe(false);
    expect(t.stored).toHaveLength(staged);
    expect(t.removed).toEqual(t.stored);
    expect(t.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO attachments"))).toBe(false);
    expect(t.activity).not.toHaveBeenCalled();
    expect(t.authority).toHaveBeenCalled();
  });

  it("preserves an authorized two-file upload with distinct storage keys", async () => {
    const t = setup({ source: "manual" });
    const result = await t.svc.uploadExecutionAttachments(runId, user, executionId, [file, { ...file, originalname: "other.png" }]);
    expect(result.total).toBe(2);
    expect(new Set(t.stored).size).toBe(2);
    expect(t.removed).toEqual([]);
    expect(t.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO attachments"))).toHaveLength(2);
    expect(t.activity).toHaveBeenCalledTimes(1);
    expect(t.authority).toHaveBeenCalledTimes(3);
  });

  describe("manual evidence — uncertain metadata commit", () => {
    // Use the production transaction wrapper and a controlled pg client, not
    // a fabricated committed outcome from the upload method itself.
    // No network connection or real database/storage writes in this suite.
    function transactionSetup(mode: "success" | "insert_failure" | "committed_ack_lost" | "uncommitted_ack_lost", failPreflightCommitAt?: number) {
      const staged = new Set<string>();
      let pending: string[] = [];
      let committed: string[] = [];
      let metadataStarted = false;
      let metadataCommitAttempts = 0;
      let preflightCommitAttempts = 0;
      const removed: string[] = [];
      const activity = jest.fn(async () => undefined);
      const query = jest.fn(async (sql: string, values: unknown[] = []) => {
        if (sql === "BEGIN") { pending = []; metadataStarted = false; return { rows: [] }; }
        if (sql === "COMMIT") {
          // The fault targets the metadata COMMIT, not a read-only authority preflight.
          if (!metadataStarted) {
            preflightCommitAttempts++;
            if (preflightCommitAttempts === failPreflightCommitAt) throw new Error("Connection terminated unexpectedly");
            return { rows: [] };
          }
          metadataCommitAttempts++;
          if (mode !== "uncommitted_ack_lost") committed = [...pending];
          if (mode.endsWith("ack_lost")) throw new Error("Connection terminated unexpectedly");
          return { rows: [] };
        }
        if (sql === "ROLLBACK") { pending = []; return { rows: [] }; }
        if (sql.includes("FROM executions e") && sql.includes("JOIN projects p"))
          return { rows: [{ id: executionId, project_id: project, organization_id: project }] };
        if (sql.includes("FROM cycles WHERE id = $1") && sql.includes("FOR UPDATE"))
          return { rows: [{ id: runId, source: "manual", closed_at: null }] };
        if (sql.includes("SELECT e.id FROM executions e JOIN cycle_items ci"))
          return { rows: [{ id: executionId }] };
        if (sql.includes("INSERT INTO attachments")) {
          metadataStarted = true;
          if (mode === "insert_failure") throw new Error("metadata insert refused");
          const key = String(values[5]);
          pending.push(key);
          return { rows: [{ id: "evidence-1", file_name: file.originalname, storage_path: key }] };
        }
        throw new Error("Unexpected SQL in transaction fixture");
      });
      const release = jest.fn();
      const db = new DatabaseService({
        query, connect: async () => ({ query, release }), totalCount: 1, idleCount: 0, waitingCount: 0
      } as unknown as Pool);
      const svc = makeLegacy(db);
      jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
      jest.spyOn(svc, "requireCurrentProjectAuthority").mockResolvedValue({} as never);
      jest.spyOn(svc, "logProjectActivity").mockImplementation(activity);
      Object.assign(svc, {
        planLimits: { assertStorageAvailable: async () => undefined },
        storage: {
          put: async (key: string) => { staged.add(key); },
          delete: async (key: string) => { removed.push(key); staged.delete(key); }
        }
      });
      return { svc, staged, removed, query, release, activity, committed: () => committed, metadataCommitAttempts: () => metadataCommitAttempts };
    }

    it.each([
      { batch: 1, fault: 1 }, { batch: 2, fault: 1 }, { batch: 2, fault: 2 },
      { batch: 3, fault: 1 }, { batch: 3, fault: 2 }, { batch: 3, fault: 3 }
    ])("compensates only previously staged bytes after uncertain authority preflight $fault/$batch", async ({ batch, fault }) => {
      const t = transactionSetup("success", fault);
      const files = Array.from({ length: batch }, (_, i) => ({ ...file, originalname: `proof-${i}.png` }));
      await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, files))
        .rejects.toMatchObject({ commitUncertain: true });
      expect(t.removed).toHaveLength(fault - 1);
      expect(new Set(t.removed).size).toBe(fault - 1);
      expect(t.staged.size).toBe(0);
      expect(t.committed()).toEqual([]);
      expect(t.metadataCommitAttempts()).toBe(0);
      expect(t.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO attachments"))).toBe(false);
      expect(t.activity).not.toHaveBeenCalled();
      expect(t.release).toHaveBeenCalledTimes(fault);
    });

    it("retains committed evidence on acknowledged success", async () => {
      const t = transactionSetup("success");
      expect((await t.svc.uploadExecutionAttachments(runId, user, executionId, [file])).total).toBe(1);
      expect(t.committed()).toHaveLength(1);
      expect([...t.staged]).toEqual(t.committed());
      expect(t.removed).toEqual([]);
      expect(t.activity).toHaveBeenCalledTimes(1);
      expect(t.metadataCommitAttempts()).toBe(1);
      expect(t.release).toHaveBeenCalledTimes(2);
    });

    it("compensates bytes on a known metadata rollback", async () => {
      const t = transactionSetup("insert_failure");
      await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, [file]))
        .rejects.toThrow("metadata insert refused");
      expect(t.committed()).toEqual([]);
      expect(t.removed).toHaveLength(1);
      expect(t.staged.size).toBe(0);
      expect(t.metadataCommitAttempts()).toBe(0);
      expect(t.activity).not.toHaveBeenCalled();
      expect(t.release).toHaveBeenCalledTimes(2);
    });

    it("cleans up a storage-stage failure even if its error carries an uncertainty marker", async () => {
      const t = transactionSetup("success");
      const error = Object.assign(new Error("storage-stage failure"), { commitUncertain: true });
      const keys: string[] = [];
      Object.assign(t.svc, {
        storage: {
          put: async (key: string) => {
            keys.push(key);
            t.staged.add(key);
            if (keys.length === 2) throw error;
          },
          delete: async (key: string) => { t.removed.push(key); t.staged.delete(key); }
        }
      });
      await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, [file, file]))
        .rejects.toBe(error);
      expect(new Set(keys).size).toBe(2);
      expect(t.removed).toEqual(keys);
      expect(t.staged.size).toBe(0);
      expect(t.query.mock.calls.some(([sql]) => sql.includes("FROM cycles WHERE id = $1"))).toBe(false);
      expect(t.metadataCommitAttempts()).toBe(0);
      expect(t.activity).not.toHaveBeenCalled();
    });

    it.each(["committed_ack_lost", "uncommitted_ack_lost"] as const)(
      "preserves the whole staged batch on uncertain metadata commit: %s", async (mode) => {
        const t = transactionSetup(mode);
        await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, [
          file, { ...file, originalname: "other.png" }
        ])).rejects.toMatchObject({ commitUncertain: true });
        expect(t.staged.size).toBe(2);
        expect(t.removed).toEqual([]);
        expect(t.committed()).toHaveLength(mode === "committed_ack_lost" ? 2 : 0);
        for (const key of t.committed()) expect(t.staged.has(key)).toBe(true);
        expect(t.activity).not.toHaveBeenCalled();
        expect(t.metadataCommitAttempts()).toBe(1);
        expect(t.release).toHaveBeenCalledTimes(3);
      }
    );

    it.each(["committed_ack_lost", "uncommitted_ack_lost"] as const)(
      "preserves staged bytes when metadata COMMIT is uncertain: %s", async (mode) => {
        const t = transactionSetup(mode);
        await expect(t.svc.uploadExecutionAttachments(runId, user, executionId, [file]))
          .rejects.toMatchObject({ commitUncertain: true });
        expect(t.metadataCommitAttempts()).toBe(1);
        expect(t.committed()).toHaveLength(mode === "committed_ack_lost" ? 1 : 0);
        expect(t.activity).not.toHaveBeenCalled();
        expect(t.release).toHaveBeenCalledTimes(2);
        // No success claim on an uncertain receipt; a later authorized
        // reconciliation can decide whether an unreferenced object is safe
        // to remove. Never erase the only bytes a committed row might own.
        expect(t.removed).toEqual([]);
        expect(t.staged.size).toBe(1);
        for (const key of t.committed()) expect(t.staged.has(key)).toBe(true);
      }
    );
  });
});
