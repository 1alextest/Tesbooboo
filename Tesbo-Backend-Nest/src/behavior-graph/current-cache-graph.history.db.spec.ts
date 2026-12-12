import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { DatabaseService } from "../database/database.service";
import { makeLegacy } from "../legacy/test-helpers/legacy-service.fixture";
import { RequestCacheService } from "../request-cache/request-cache.service";
import type { AppConfigService } from "../config/app-config.service";
import { CurrentCacheGraphReader } from "./current-cache-graph.reader";
import { CurrentCacheGraphHistory } from "./current-cache-graph.history";
import { GraphChangeReviewDelivery } from "./graph-change-review.delivery";
import { GraphChangeReviewRecovery, GRAPH_QA_RECOVERY_BATCH } from "./graph-change-review.recovery";
import { GraphReviewRunLinks } from "./graph-review-run-links";
import { StorageService } from "../storage/storage.service";
import { ApiTokenService } from "../auth/api-token.service";
import { ApiTokenRestGuard } from "../auth/api-token-rest.guard";
import { GraphChangeReviewController } from "./graph-change-review.controller";
import { writeNotifications } from "../legacy/notification-writer";
import { ProjectSourceBindingReader } from "./project-source-binding";
import { LocalPinnedGitSourceReader } from "./local-pinned-git-source";
import { ProjectSourceBindingManagement } from "./project-source-binding.management";
import { ProjectSourceGraphCoordinator } from "./project-source-graph.coordinator";

const url = process.env.DATABASE_URL ?? "";
(/\/tesbo_ci(?:\?|$)/.test(url) ? describe : describe.skip)(
  "current cache graph history — real migrated PostgreSQL", () => {
    let admin: Client, pool: Pool, store: CurrentCacheGraphHistory;
    let org: string, project: string, user: string, caseId: string;
    const stamp = randomUUID();

    beforeAll(async () => {
      admin = new Client({ connectionString: url });
      await admin.connect();
      pool = new Pool({ connectionString: url, max: 5 });
      user = (await admin.query("INSERT INTO users(email,name) VALUES ($1,'Graph history QA') RETURNING id",
        [`history-${stamp}@tesbo.invalid`])).rows[0].id;
      org = (await admin.query("INSERT INTO organizations(name,slug) VALUES ('Graph history QA',$1) RETURNING id",
        [`history-${stamp}`])).rows[0].id;
      await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user, org]);
      project = (await admin.query("INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHIS','Graph history') RETURNING id", [org])).rows[0].id;
      await admin.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member')", [org,user]);
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [project,user]);
      caseId = (await admin.query("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHIS-TC-1','Original') RETURNING id", [project])).rows[0].id;
      const db = new DatabaseService(pool);
      store = new CurrentCacheGraphHistory(db, new CurrentCacheGraphReader(db, makeLegacy(db)));
    });

    afterAll(async () => {
      await pool?.end();
      await admin?.end();
    });

    it("writes an authorized initial observation, not a fictitious changed-requirement notice", async () => {
      const result = await store.captureForUser(user, project);
      expect(result.stored).toBe(true);
      expect(result.reviewReceipt).toBeNull();
      const row = await admin.query("SELECT capture_json, review_receipt_json FROM graph_capture_history WHERE id=$1", [result.id]);
      expect(row.rows[0].capture_json.snapshot.nodes).toHaveLength(1);
      expect(row.rows[0].capture_json.upstreamFreshness).toBe("unverified");
      expect(row.rows[0].review_receipt_json).toBeNull();
    });

    it("is idempotent on an unchanged project snapshot and serializes concurrent retries", async () => {
      const [a,b] = await Promise.all([store.captureForUser(user,project),store.captureForUser(user,project)]);
      expect(a.id).toBe(b.id);
      expect(a.stored).toBe(false);
      expect(b.stored).toBe(false);
      const rows = await admin.query("SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project]);
      expect(rows.rows[0].count).toBe(1);
    });

    it("appends an exact versioned case change receipt and retains both historical captures", async () => {
      await admin.query("UPDATE testcases SET title='Changed' WHERE id=$1", [caseId]);
      const result = await store.captureForUser(user, project);
      expect(result.stored).toBe(true);
      expect(result.reviewReceipt?.candidates[0].reasons).toContain("case_changed");
      expect(result.reviewReceipt?.evidence.executionAssertion).toBe("none");
      const saved = await admin.query("SELECT review_receipt_json FROM graph_capture_history WHERE id=$1", [result.id]);
      expect(saved.rows[0].review_receipt_json.id).toBe(result.reviewReceipt?.id);
      expect(await store.readReceiptWithCaptureBasisForUser(user, project, result.id))
        .toEqual({ receipt: result.reviewReceipt, captureBasis: "latest_recorded" });
      expect((await admin.query("SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project])).rows[0].count).toBe(2);
    });

    it("serializes graph capture by database project identity, including uppercase UUID aliases", async () => {
      // A deterministic case difference, separate project, no competing domain row lock.
      const id = "a" + randomUUID().slice(1);
      const alias = id.toUpperCase();
      expect(alias).not.toBe(id);
      await admin.query("INSERT INTO projects(id,organization_id,key,name) VALUES ($1,$2,'GHLOCK','Capture lock identity')", [id,org]);
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [id,user]);
      // Keep this project empty to isolate the lock from populated-projection identity checks.
      class BoundedLockWait extends DatabaseService {
        override async transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
          return super.transaction(async client => {
            await client.query("SET LOCAL lock_timeout = '500ms'");
            return fn(client);
          });
        }
      }
      const db = new BoundedLockWait(pool);
      const capture = new CurrentCacheGraphHistory(db,new CurrentCacheGraphReader(db,makeLegacy(db)));
      // Prove both spellings resolve the actual authorized project before contention.
      expect(await capture.captureForUser(user,id)).toHaveProperty("id");
      expect(await capture.captureForUser(user,alias)).toHaveProperty("id");
      const rows = async () => (await admin.query(
        "SELECT * FROM graph_capture_history WHERE project_id=$1::uuid ORDER BY id", [id]
      )).rows;
      const before = await rows();
      await admin.query("BEGIN");
      try {
        // Hold precisely the canonical capture writer lock, not a row lock.
        await admin.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", [id]);
        await expect(capture.captureForUser(user,id)).rejects.toMatchObject({code:"55P03"});
        await expect(capture.captureForUser(user,alias)).rejects.toMatchObject({code:"55P03"});
        expect(await rows()).toEqual(before);
      } finally {
        await admin.query("ROLLBACK");
      }
      expect(await capture.captureForUser(user,alias)).toHaveProperty("id");
    });

    it("preserves populated graph identity and unchanged replay for UUID spelling aliases", async () => {
      const id = "a" + randomUUID().slice(1);
      const alias = id.toUpperCase();
      await admin.query("INSERT INTO projects(id,organization_id,key,name) VALUES ($1,$2,'GHALIAS','Capture identity')", [id,org]);
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [id,user]);
      await admin.query("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHALIAS-TC-1','Original')", [id]);
      const first = await store.captureForUser(user,id);
      expect(first.stored).toBe(true);
      const repeated = await store.captureForUser(user,alias);
      expect(repeated).toEqual({id:first.id, revision:first.revision, stored:false, reviewReceipt:null});
      expect((await admin.query("SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1::uuid", [id])).rows[0].count).toBe(1);
    });

    it("reads the same retained change receipt through equivalent project UUID spellings without relaxing scope", async () => {
      const id = "a" + randomUUID().slice(1);
      const alias = id.toUpperCase();
      expect(alias).not.toBe(id);
      await admin.query("INSERT INTO projects(id,organization_id,key,name) VALUES ($1,$2,'GHREADALIAS','Receipt identity')", [id,org]);
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [id,user]);
      const tc = (await admin.query("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHREADALIAS-TC-1','Original') RETURNING id", [id])).rows[0].id;
      const first = await store.captureForUser(user,id);
      await admin.query("UPDATE testcases SET title='Changed' WHERE id=$1", [tc]);
      const changed = await store.captureForUser(user,id);
      expect(first.stored).toBe(true);
      expect(changed.stored).toBe(true);
      expect(changed.reviewReceipt?.projectId).toBe(id);
      const rows = async () => (await admin.query("SELECT * FROM graph_capture_history WHERE project_id=$1::uuid ORDER BY id", [id])).rows;
      const retained = await rows();
      expect(retained).toHaveLength(2);
      const expected = { receipt: changed.reviewReceipt, captureBasis: "latest_recorded" };
      expect(await store.readReceiptWithCaptureBasisForUser(user,id,changed.id)).toEqual(expected);
      await expect(store.readReceiptWithCaptureBasisForUser(user,project,changed.id)).rejects.toMatchObject({status:404});
      await expect(store.readReceiptWithCaptureBasisForUser(randomUUID(),alias,changed.id)).rejects.toMatchObject({status:403});
      expect(await store.readReceiptWithCaptureBasisForUser(user,alias,changed.id)).toEqual(expected);
      expect(await store.readReceiptForUser(user,alias,changed.id)).toEqual(changed.reviewReceipt);
      expect(await rows()).toEqual(retained);
    });

    it("rejects a stale request access snapshot after workspace switch before history readback or commit", async () => {
      // Separate disposable project: preserve the chronology of the original fixture.
      const extra = (await admin.query("INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHFENCE','Capture fence') RETURNING id", [org])).rows[0].id;
      const alternate = (await admin.query("INSERT INTO organizations(name,slug) VALUES ('Capture alternate',$1) RETURNING id", [`history-other-${stamp}`])).rows[0].id;
      await admin.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member')", [alternate,user]);
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [extra,user]);
      const tc = (await admin.query("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHFENCE-TC-1','Original') RETURNING id", [extra])).rows[0].id;
      const db = new DatabaseService(pool), legacy = makeLegacy(db);
      const fenced = new CurrentCacheGraphHistory(db, new CurrentCacheGraphReader(db,legacy));
      const rows = async () => (await admin.query("SELECT id::text, revision,capture_json,review_receipt_json FROM graph_capture_history WHERE project_id=$1 ORDER BY id", [extra])).rows;
      const before = await fenced.captureForUser(user,extra);
      expect(before.stored).toBe(true);
      const retained = await rows();
      expect(retained).toHaveLength(1);
      const cached = await legacy.requireProjectAccess(user,extra);
      const access = jest.spyOn(legacy,"requireProjectAccess");
      try {
        for (const changed of [false,true]) {
          if(changed) await admin.query("UPDATE testcases SET title='Changed' WHERE id=$1",[tc]);
          // Inject the workspace transition at the request-cache boundary;
          // the native SELECT, authority lock and INSERT are real PostgreSQL.
          access.mockImplementationOnce(async()=>{
            await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,alternate]);
            return cached;
          });
          try {
            await expect(fenced.captureForUser(user,extra)).rejects.toMatchObject({status:403});
            expect(await rows()).toEqual(retained);
          } finally {
            await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
          }
        }
        const allowed=await fenced.captureForUser(user,extra);
        expect(allowed.stored).toBe(true);
        expect(allowed.reviewReceipt?.evidence.executionAssertion).toBe("none");
        const after=await rows();
        expect(after).toHaveLength(2);
        expect(after[0]).toEqual(retained[0]);
        expect(after[1].id).toBe(allowed.id);
      } finally {
        access.mockRestore();
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
      }
    });

    it("rechecks exact read credential and active workspace at both history disclosure boundaries", async () => {
      const baseline = await store.listForUser(user, project);
      const retained = baseline.find(row => row.reviewReceipt !== null);
      expect(retained).toBeDefined();
      const historyId = retained!.id;
      const receipt = await store.readReceiptWithCaptureBasisForUser(user, project, historyId);
      const tokens = new ApiTokenService(new DatabaseService(pool));
      const credential = await tokens.issueToken(user, project, "Graph history read fixture", ["read"]);
      const denied = async (id?: string) => {
        await expect(store.listForUser(user, project, 25, undefined, id)).rejects.toMatchObject({ status: 403 });
        await expect(store.readReceiptWithCaptureBasisForUser(user, project, historyId, id)).rejects.toMatchObject({ status: 403 });
      };
      try {
        expect(await store.listForUser(user, project, 25, undefined, credential.id)).toEqual(baseline);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId, credential.id)).toEqual(receipt);
        await denied(randomUUID());
        // Existing isolated fixture only: simulate a persisted scope narrowing after ingress.
        await admin.query("UPDATE api_tokens SET scopes='write' WHERE id=$1", [credential.id]);
        await denied(credential.id);
        await admin.query("UPDATE api_tokens SET scopes='read' WHERE id=$1", [credential.id]);
        await admin.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [user]);
        await denied();
        await denied(credential.id);
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user, org]);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId, credential.id)).toEqual(receipt);
        expect(await tokens.revokeToken(project, credential.id)).toBe(true);
        await denied(credential.id);
        // A stale credential does not poison the still-authorized human or rewrite history.
        expect(await store.listForUser(user, project)).toEqual(baseline);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId)).toEqual(receipt);
      } finally {
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user, org]);
        await tokens.revokeToken(project, credential.id);
      }
    });

    it("does not revive an issued history credential when project membership is recreated", async () => {
      const baseline = await store.listForUser(user, project);
      const retained = baseline.find(row => row.reviewReceipt !== null);
      expect(retained).toBeDefined();
      const historyId = retained!.id;
      const receipt = await store.readReceiptWithCaptureBasisForUser(user, project, historyId);
      const tokens = new ApiTokenService(new DatabaseService(pool));
      const original = await tokens.issueToken(user, project, "Graph generation fixture", ["read"]);
      let replacementId: string | undefined;
      const before = (await admin.query(
        "SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",
        [original.id])).rows[0];
      try {
        expect(before.project_membership_id).toBeTruthy();
        expect(before.organization_membership_id).toBeTruthy();
        expect(await store.listForUser(user, project, 25, undefined, original.id)).toEqual(baseline);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId, original.id)).toEqual(receipt);
        await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project,user]);
        await expect(store.listForUser(user, project, 25, undefined, original.id)).rejects.toMatchObject({status:403});
        await expect(store.readReceiptWithCaptureBasisForUser(user, project, historyId, original.id)).rejects.toMatchObject({status:403});
        const rejoined = (await admin.query(
          "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer') RETURNING id",
          [project,user])).rows[0].id;
        expect(rejoined).not.toBe(before.project_membership_id);
        // Prove the old credential row survives, rather than testing only a missing token.
        expect((await admin.query(
          "SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",
          [original.id])).rows[0]).toEqual(before);
        await expect(store.listForUser(user, project, 25, undefined, original.id)).rejects.toMatchObject({status:403});
        await expect(store.readReceiptWithCaptureBasisForUser(user, project, historyId, original.id)).rejects.toMatchObject({status:403});
        const replacement = await tokens.issueToken(user, project, "Graph replacement fixture", ["read"]);
        replacementId = replacement.id;
        expect((await admin.query("SELECT project_membership_id FROM api_tokens WHERE id=$1",
          [replacementId])).rows[0].project_membership_id).toBe(rejoined);
        expect(await store.listForUser(user, project, 25, undefined, replacementId)).toEqual(baseline);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId, replacementId)).toEqual(receipt);
        expect(await store.listForUser(user, project)).toEqual(baseline);
        expect(await store.readReceiptWithCaptureBasisForUser(user, project, historyId)).toEqual(receipt);
      } finally {
        await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer') ON CONFLICT DO NOTHING", [project,user]);
        await tokens.revokeToken(project, original.id);
        if (replacementId) await tokens.revokeToken(project, replacementId);
      }
    });

    it("deduplicates against the numeric latest capture across bigint digit boundaries", async () => {
      const digitProject = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHDG','Numeric history ordering') RETURNING id", [org]
      )).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [digitProject,user]);
      const tc = (await admin.query(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHDG-TC-1','Before') RETURNING id", [digitProject]
      )).rows[0].id;
      const before = await store.captureForUser(user, digitProject);
      await admin.query("UPDATE testcases SET title='After' WHERE id=$1", [tc]);
      const after = await store.captureForUser(user, digitProject);
      expect(after.reviewReceipt?.source.fromRevision).toBe(before.revision);
      // Disposable tesbo_ci only. Explicit high IDs exercise a digit boundary
      // without advancing/resetting the shared identity sequence or relying on
      // the test execution order. Remove only this project's synthetic copies.
      const olderId = "900000000000000000";
      const newerId = "1000000000000000000";
      try {
        for (const [sourceId, targetId] of [[before.id,olderId],[after.id,newerId]]) {
          const inserted = await admin.query(
            `INSERT INTO graph_capture_history
               (id,project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
             OVERRIDING SYSTEM VALUE
             SELECT $3::bigint,project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json
               FROM graph_capture_history WHERE project_id=$1 AND id=$2`,
            [digitProject,sourceId,targetId]);
          expect(inserted.rowCount).toBe(1);
        }
        const readback = () => admin.query(
          "SELECT h.id::text AS id,h.revision FROM graph_capture_history h WHERE h.project_id=$1 ORDER BY h.id DESC",
          [digitProject]);
        const retained = (await readback()).rows;
        expect(retained.map(row=>row.id)).toEqual([newerId,olderId,after.id,before.id]);
        const retry = await store.captureForUser(user,digitProject);
        expect(retry).toEqual({id:newerId,revision:after.revision,stored:false,reviewReceipt:null});
        const page = await store.listForUser(user,digitProject,1);
        expect(page.map(row=>row.id)).toEqual([newerId]);
        expect((await store.listForUser(user,digitProject,1,newerId)).map(row=>row.id)).toEqual([olderId]);
        expect((await readback()).rows).toEqual(retained);
      } finally {
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1 AND id IN ($2::bigint,$3::bigint)",
          [digitProject,olderId,newerId]);
      }
    });

    it("requires the immediate same-scope predecessor for recorded receipt basis without rewriting history", async () => {
      // Independent project in the existing disposable tesbo_ci organization.
      // The writer produces the valid chain; only the deliberately inconsistent
      // retained occurrence is inserted directly to exercise the read boundary.
      const other = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHLP','Graph lineage') RETURNING id", [org]
      )).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [other,user]);
      const tc = (await admin.query(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GHLP-TC-1','Before') RETURNING id", [other]
      )).rows[0].id;
      const before = await store.captureForUser(user, other);
      await admin.query("UPDATE testcases SET title='After' WHERE id=$1", [tc]);
      const after = await store.captureForUser(user, other);
      expect(after.reviewReceipt?.source.fromRevision).toBe(before.revision);
      expect(await store.readReceiptWithCaptureBasisForUser(user, other, after.id))
        .toEqual({ receipt: after.reviewReceipt, captureBasis: "latest_recorded" });

      // A copied receipt points to an older real revision but skips its actual
      // immediate predecessor. Its selected metadata and latest row still agree.
      const copied = (await admin.query(
        `INSERT INTO graph_capture_history
          (project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
         SELECT project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json
           FROM graph_capture_history WHERE project_id=$1 AND id=$2 RETURNING id::text`,
        [other,after.id]
      )).rows[0].id;
      expect(await store.readReceiptWithCaptureBasisForUser(user, other, copied))
        .toEqual({ receipt: after.reviewReceipt, captureBasis: "unknown" });
      expect(await store.readReceiptWithCaptureBasisForUser(user, other, after.id))
        .toEqual({ receipt: after.reviewReceipt, captureBasis: "historical_later_same_scope" });
      await expect(store.readReceiptWithCaptureBasisForUser(user, project, copied))
        .rejects.toMatchObject({ status: 404 });
      const saved = await admin.query(
        "SELECT h.id::text AS id, h.review_receipt_json FROM graph_capture_history h WHERE h.project_id=$1 ORDER BY h.id", [other]);
      expect(saved.rows).toEqual([
        { id: before.id, review_receipt_json: null },
        { id: after.id, review_receipt_json: after.reviewReceipt },
        { id: copied, review_receipt_json: after.reviewReceipt }
      ]);
    });

    it("refuses missing authorization and does not write another history row", async () => {
      await expect(store.captureForUser(randomUUID(), project)).rejects.toBeDefined();
      await expect(store.captureForUser(null, project)).rejects.toBeDefined();
      expect((await admin.query("SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project])).rows[0].count).toBe(2);
    });

    it("lists history with current membership, stable newest-first pagination and no raw snapshot exposure", async () => {
      const full = await store.listForUser(user, project);
      expect(full).toHaveLength(2);
      expect(BigInt(full[0].id)).toBeGreaterThan(BigInt(full[1].id));
      expect(full[0].reviewReceipt?.evidence.coverageAssertion).toBe("none");
      expect(full.map((item) => item.changeState)).toEqual(["changed", "baseline"]);
      expect(full[0]).not.toHaveProperty("capture_json");
      expect(full[0]).not.toHaveProperty("captureJson");
      const page = await store.listForUser(user, project, 1);
      const older = await store.listForUser(user, project, 1, page[0].id);
      expect(page.map((e) => e.id)).toEqual([full[0].id]);
      expect(older.map((e) => e.id)).toEqual([full[1].id]);
      expect(await store.listForUser(user, project, 1, full[1].id)).toEqual([]);
    });

    it("bounds history sequencing before receipt retrieval and preserves predecessor truth across deep pages", async () => {
      // Large retained history in a separate disposable project. No external
      // target or runtime truth is implied by these synthetic metadata rows.
      const bounded = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHBP','Bounded graph pages') RETURNING id", [org]
      )).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [bounded,user]);
      const insert = (first: number, last: number) => admin.query(
        `INSERT INTO graph_capture_history
          (project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json)
         SELECT $1,$2,'page-contract',CASE WHEN n%3=0 THEN 'scope-b' ELSE 'scope-a' END,
                'page-' || n,jsonb_build_object('fixture',n)
           FROM generate_series($3::int,$4::int) n ORDER BY n`,
        [bounded,user,first,last]);
      await insert(1,64);
      // Interleave an unrelated project's occurrence in the global id space.
      const foreign = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHBF','Foreign page occurrence') RETURNING id", [org]
      )).rows[0].id;
      await admin.query("INSERT INTO graph_capture_history(project_id,captured_by_user_id,contract_id,source_scope_fingerprint,revision,capture_json) VALUES ($1,$2,'foreign-contract','foreign-scope','foreign-revision','{}'::jsonb)", [foreign,user]);
      await insert(65,128);
      const retained = (await admin.query<{ id:string; revision:string }>(
        "SELECT h.id::text AS id,h.revision FROM graph_capture_history h WHERE h.project_id=$1 ORDER BY h.id DESC", [bounded]
      )).rows;
      expect(retained).toHaveLength(128);
      const expected = retained.map((row,index) => {
        const n = 128-index;
        expect(row.revision).toBe("page-" + n);
        return { ...row, changeState: n===1 ? "baseline" :
          ((n%3===0)!==((n-1)%3===0) ? "source_scope_changed" : "changed") };
      });
      const db = new DatabaseService(pool);
      const read = new CurrentCacheGraphHistory(db,new CurrentCacheGraphReader(db,makeLegacy(db)));
      const spy = jest.spyOn(db,"query");
      type PlanNode = { "Node Type":string; "Actual Rows":number; "Actual Loops":number; "Total Cost":number;
        "Shared Hit Blocks"?:number; "Shared Read Blocks"?:number; Plans?:PlanNode[] };
      function nodes(p:PlanNode):PlanNode[] { return [p,...(p.Plans??[]).flatMap(nodes)]; }
      try {
        for (const offset of [0,63,64,125,127,128]) {
          spy.mockClear();
          const page = await read.listForUser(user,bounded,3,offset===0?undefined:retained[offset-1].id);
          expect(page.map(({id,revision,changeState})=>({id,revision,changeState})))
            .toEqual(expected.slice(offset,offset+3));
          expect(page.every(row=>row.reviewReceipt===null && !("capture_json" in row))).toBe(true);
          expect(spy).toHaveBeenCalledTimes(1);
          const [sql,params] = spy.mock.calls[0];
          const explain = await admin.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,params);
          const plan = explain.rows[0]["QUERY PLAN"][0].Plan as PlanNode;
          const windows = nodes(plan).filter(node=>node["Node Type"]==="WindowAgg");
          expect(windows).toHaveLength(1);
          const work = windows[0]["Actual Rows"]*windows[0]["Actual Loops"];
          // Old whole-history LAG processes 128 rows even for a three-row page.
          // Measure the actual selected production SQL, not a duplicate query.
          expect(work).toBeLessThanOrEqual(4);
          expect(work).toBeGreaterThanOrEqual(page.length);
          console.info("graph history page sequencing", { offset, returned:page.length, windowRows:work,
            totalCost:plan["Total Cost"], sharedHitBlocks:plan["Shared Hit Blocks"], sharedReadBlocks:plan["Shared Read Blocks"] });
        }
        await expect(read.listForUser(user,foreign,3)).rejects.toMatchObject({status:403});
        expect((await admin.query("SELECT h.id::text AS id,h.revision FROM graph_capture_history h WHERE h.project_id=$1 ORDER BY h.id DESC",[bounded])).rows)
          .toEqual(retained);
      } finally { spy.mockRestore(); }
    });

    it("refuses cross-project history reads and invalid pagination without exposing records", async () => {
      await expect(store.listForUser(randomUUID(), project)).rejects.toMatchObject({ status: 403 });
      await expect(store.listForUser(null, project)).rejects.toMatchObject({ status: 403 });
      await expect(store.listForUser(user, project, 0)).rejects.toMatchObject({ status: 409 });
      await expect(store.listForUser(user, project, 101)).rejects.toMatchObject({ status: 409 });
      await expect(store.listForUser(user, project, 1, "0 OR TRUE")).rejects.toMatchObject({ status: 409 });
      await expect(store.listForUser(user, project, 1, "99999999999999999999")).rejects.toMatchObject({ status: 409 });
      const foreign = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHIF','Foreign graph') RETURNING id",
        [org]
      )).rows[0].id;
      await expect(store.listForUser(user, foreign)).rejects.toMatchObject({ status: 403 });
    });

    it("refuses incomplete local source cache rather than persisting false completeness", async () => {
      await admin.query("UPDATE testcases SET jira_issue_key='UNSYNCED-1' WHERE id=$1", [caseId]);
      try {
        await expect(store.captureForUser(user, project)).rejects.toMatchObject({
          status: 409,
          response: { error: "Graph capture not comparable: cached source inventory incomplete or ambiguous" }
        });
        expect((await admin.query("SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project])).rows[0].count).toBe(2);
      } finally {
        await admin.query("UPDATE testcases SET jira_issue_key=NULL WHERE id=$1", [caseId]);
      }
    });
    it("marks a provider mapping or contract discontinuity as unknown, including across pages", async () => {
      // Disposable DB fixture: simulate a distinct, committed source-scope
      // observation without manufacturing any requirement-to-case coverage.
      const inserted = await admin.query(
        `INSERT INTO graph_capture_history
           (project_id, captured_by_user_id, contract_id, source_scope_fingerprint,
            revision, capture_json, review_receipt_json)
         SELECT project_id, captured_by_user_id, contract_id, 'different-provider-scope',
                'discontinuity-fixture', capture_json, NULL
           FROM graph_capture_history WHERE project_id=$1
           ORDER BY id DESC LIMIT 1 RETURNING id::text`,
        [project]
      );
      expect(inserted.rows).toHaveLength(1);
      const newest = await store.listForUser(user, project, 1);
      expect(newest[0].id).toBe(inserted.rows[0].id);
      expect(newest[0].reviewReceipt).toBeNull();
      expect(newest[0].changeState).toBe("source_scope_changed");
      const older = await store.listForUser(user, project, 1, newest[0].id);
      expect(older[0].changeState).toBe("changed");
      expect(await store.readReceiptWithCaptureBasisForUser(user, project, older[0].id))
        .toEqual({ receipt: older[0].reviewReceipt, captureBasis: "historical_later_other_scope" });
      await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, user]);
      try {
        await expect(store.readReceiptWithCaptureBasisForUser(user, project, older[0].id))
          .rejects.toMatchObject({ status: 403 });
      } finally {
        await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [project,user]);
      }
    });

    it("uses the approved project Git binding to persist real source bytes in the existing graph ledger", async () => {
      const root = mkdtempSync(join(tmpdir(), "tesbo-bound-source-"));
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
      try {
        execFileSync("git", ["init", "-b", "development", root], { stdio: "pipe" });
        git("config", "user.name", "Tesbo graph CI");
        git("config", "user.email", "tesbo-graph@invalid.test");
        mkdirSync(join(root, "src"));
        const content = "export const ready = true;\n";
        writeFileSync(join(root, "src", "feature.ts"), content);
        git("add", "src/feature.ts");
        git("commit", "-m", "initial source");
        await admin.query(
          `INSERT INTO project_source_bindings
             (project_id, repository_id, checkout_key, ref_name, selection_prefixes, enabled)
           VALUES ($1, 'fixture/repository', 'fixture-approved', 'development', ARRAY['src'], true)`,
          [project]
        );
        const db = new DatabaseService(pool);
        const bindings = new ProjectSourceBindingReader(db, {
          "fixture-approved": { repositoryId: "fixture/repository", root }
        });
        const coordinator = new ProjectSourceGraphCoordinator(bindings, store);
        // An existing membership is not sufficient outside its active workspace.
        // Resolve the actual approved synthetic binding before reading any Git bytes.
        await admin.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[user]);
        try {
          await expect(bindings.resolveForUser(user,project)).rejects.toMatchObject({status:403});
          await expect(coordinator.captureForUser(user,project)).rejects.toMatchObject({status:403});
        } finally {
          await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
        }
        const first = await coordinator.captureForUser(user, project);
        expect(first.stored).toBe(true);
        expect(first.reviewReceipt).toBeNull(); // Native-only -> source scope discontinuity.
        const captured = (await admin.query(
          "SELECT capture_json, review_receipt_json FROM graph_capture_history WHERE id=$1",
          [first.id]
        )).rows[0];
        expect(captured.capture_json.observedCommitSha).toBe(git("rev-parse", "HEAD"));
        expect(captured.capture_json.snapshot.nodes.some((node: { type: string }) =>
          node.type === "implementation_file")).toBe(true);
        expect(captured.capture_json.conceptInventoryStatus).toBe("unverified");
        expect(captured.review_receipt_json).toBeNull();
        const count = (await admin.query(
          "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1",
          [project]
        )).rows[0].count;
        const retry = await coordinator.captureForUser(user, project);
        expect(retry.stored).toBe(false);
        expect(retry.id).toBe(first.id);
        const aliasRetry = await coordinator.captureForUser(user, project.toUpperCase());
        expect(aliasRetry).toEqual({ id: first.id, revision: first.revision, stored: false, reviewReceipt: null });
        expect((await admin.query(
          "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1",
          [project]
        )).rows[0].count).toBe(count);

        writeFileSync(join(root, "src", "feature.ts"), "export const ready = false;\n");
        git("add", "src/feature.ts");
        git("commit", "-m", "changed implementation");
        const next = await coordinator.captureForUser(user, project);
        expect(next.stored).toBe(true);
        expect(next.reviewReceipt?.candidates).toEqual([]);
        expect(next.reviewReceipt?.changed.modifiedNodeIds.some((id) =>
          id.includes("implementation_file"))).toBe(true);
        expect(next.reviewReceipt?.evidence.basis)
          .toBe("verified_source_bytes_unverified_semantics");
        expect(next.reviewReceipt?.evidence.executionAssertion).toBe("none");
        const saved = (await admin.query(
          "SELECT capture_json, review_receipt_json FROM graph_capture_history WHERE id=$1",
          [next.id]
        )).rows[0];
        expect(saved.review_receipt_json.id).toBe(next.reviewReceipt?.id);
        expect(saved.capture_json.observedCommitSha).toBe(git("rev-parse", "HEAD"));

        let row = await bindings.verifyForUser(user, project);
        // Same settings must preserve their generation; an actual disable/restore
        // must not resurrect an already captured authorization. Keep Git fixed
        // so the negative control fails specifically at the binding fence.
        const bindingState = async () => (await admin.query(
          "SELECT binding_generation::text, enabled FROM project_source_bindings WHERE project_id=$1", [project]
        )).rows[0];
        const beforeGeneration = await bindingState();
        expect(beforeGeneration).toEqual({binding_generation:row.binding.bindingGeneration,enabled:true});
        expect(saved.capture_json.sourceBindingGeneration).toBe(beforeGeneration.binding_generation);
        await admin.query("UPDATE project_source_bindings SET enabled=true WHERE project_id=$1", [project]);
        expect(await bindingState()).toEqual(beforeGeneration);
        await expect(admin.query("UPDATE project_source_bindings SET binding_generation=$2 WHERE project_id=$1",
          [project,randomUUID()])).rejects.toMatchObject({code:"23514"});
        expect(await bindingState()).toEqual(beforeGeneration);
        const captures = async () => (await admin.query(
          "SELECT h.id::text, h.capture_json, h.review_receipt_json FROM graph_capture_history h WHERE h.project_id=$1 ORDER BY h.id", [project]
        )).rows;
        const oldCaptures = await captures();
        await admin.query("UPDATE project_source_bindings SET enabled=false WHERE project_id=$1", [project]);
        const disabled = await bindingState();
        expect(disabled.enabled).toBe(false);
        expect(disabled.binding_generation).not.toBe(beforeGeneration.binding_generation);
        await admin.query("UPDATE project_source_bindings SET enabled=true WHERE project_id=$1", [project]);
        const restored = await bindingState();
        expect(restored.enabled).toBe(true);
        expect(new Set([beforeGeneration.binding_generation,disabled.binding_generation,restored.binding_generation]).size).toBe(3);
        expect(await row.revalidatePinnedRef()).toBe(true);
        await expect(store.captureVerifiedImplementationForUser(user, project, row)).rejects.toMatchObject({
          status:409, response:{error:"Source binding changed before graph history commit"}
        });
        expect(await captures()).toEqual(oldCaptures);
        const resumed = await coordinator.captureForUser(user,project);
        expect(resumed).toMatchObject({stored:true,reviewReceipt:null});
        const afterRestore = await captures();
        // Match the new durable row by its returned identity, not its
        // position in a list of text-cast sequence IDs.
        expect(afterRestore).toHaveLength(oldCaptures.length + 1);
        expect(oldCaptures.some(capture => capture.id === resumed.id)).toBe(false);
        expect(afterRestore.filter(capture => capture.id !== resumed.id)).toEqual(oldCaptures);
        const resumedCaptures = afterRestore.filter(capture => capture.id === resumed.id);
        expect(resumedCaptures).toHaveLength(1);
        expect(resumedCaptures[0].review_receipt_json).toBeNull();
        expect(resumedCaptures[0].capture_json).toMatchObject({
          sourceBindingGeneration:restored.binding_generation, observedCommitSha:saved.capture_json.observedCommitSha
        });
        expect(resumedCaptures[0].capture_json.sourceScopeFingerprint)
          .not.toBe(saved.capture_json.sourceScopeFingerprint);
        expect(await coordinator.captureForUser(user,project)).toEqual({
          id:resumed.id,revision:resumed.revision,stored:false,reviewReceipt:null
        });
        row = await bindings.verifyForUser(user, project);
        await expect(store.captureVerifiedImplementationForUser(user, project, {
          ...row, observation: { ...row.observation.value } as never
        })).rejects.toMatchObject({ status: 409 });
        // Ref movement after byte verification and before the DB lock must
        // not write a stale observation over a newer commit.
        writeFileSync(join(root, "src", "feature.ts"), "export const ready = 'newest';\n");
        git("add", "src/feature.ts");
        git("commit", "-m", "advanced while scanner was running");
        const beforeStale = (await admin.query(
          "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project]
        )).rows[0].count;
        await expect(store.captureVerifiedImplementationForUser(user, project, row))
          .rejects.toMatchObject({ status: 409 });
        expect((await admin.query(
          "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project]
        )).rows[0].count).toBe(beforeStale);
        await admin.query(
          "UPDATE project_source_bindings SET ref_name='main' WHERE project_id=$1",
          [project]
        );
        await expect(store.captureVerifiedImplementationForUser(user, project, row))
          .rejects.toMatchObject({ status: 409 });
        await admin.query("UPDATE project_source_bindings SET ref_name='development' WHERE project_id=$1", [project]);

        // A new selected source scope is a discontinuity, never an empty change.
        await admin.query(
          "UPDATE project_source_bindings SET selection_prefixes=ARRAY['src/feature.ts'] WHERE project_id=$1",
          [project]
        );
        const repointed = await coordinator.captureForUser(user, project);
        expect(repointed.stored).toBe(true);
        expect(repointed.reviewReceipt).toBeNull();
        const latest = await store.listForUser(user, project, 1);
        expect(latest[0].changeState).toBe("source_scope_changed");

        // Membership revoked after scanning must not authorize persistence.
        const stale = await bindings.verifyForUser(user, project);
        const beforeRevocation = (await admin.query(
          "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project]
        )).rows[0].count;
        await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, user]);
        try {
          // Native requireProjectAccess conceals inaccessible projects as 404.
          await expect(store.captureVerifiedImplementationForUser(user, project, stale))
            .rejects.toMatchObject({ status: 404 });
          expect((await admin.query(
            "SELECT COUNT(*)::int AS count FROM graph_capture_history WHERE project_id=$1", [project]
          )).rows[0].count).toBe(beforeRevocation);
        } finally {
          await admin.query(
            "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')",
            [project, user]
          );
        }
        await expect(coordinator.captureForUser(randomUUID(), project))
          .rejects.toMatchObject({ status: 403 });
      } finally {
        await admin.query("DELETE FROM project_source_bindings WHERE project_id=$1", [project]);
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("rechecks the admitted capture credential after real Git verification before replay, persistence or delivery", async () => {
      const db = new DatabaseService(pool), legacy = makeLegacy(db);
      const tokens = new ApiTokenService(db), guard = new ApiTokenRestGuard(legacy);
      const target = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GCAU','Capture authority') RETURNING id", [org])).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [target,user]);
      const root = mkdtempSync(join(tmpdir(), "tesbo-capture-authority-"));
      const git = (...args:string[]) => execFileSync("git", ["-C",root,...args], {encoding:"utf8"}).trim();
      const tokenIds:string[] = [];
      try {
        execFileSync("git",["init","-b","development",root],{stdio:"pipe"});
        git("config","user.name","Tesbo graph CI");
        git("config","user.email","tesbo-graph@invalid.test");
        mkdirSync(join(root,"src"));
        const change = (value:number) => {
          writeFileSync(join(root,"src","feature.ts"), "export const version = "+value+";\n");
          git("add","src/feature.ts"); git("commit","-m","Synthetic revision "+value);
        };
        change(0);
        await admin.query(
          "INSERT INTO project_source_bindings(project_id,repository_id,checkout_key,ref_name,selection_prefixes,enabled) VALUES ($1,'fixture/capture','capture-fixture','development',ARRAY['src'],true)",[target]);
        const bindings = new ProjectSourceBindingReader(db,{"capture-fixture":{repositoryId:"fixture/capture",root}});
        const history = new CurrentCacheGraphHistory(db,new CurrentCacheGraphReader(db,legacy));
        const coordinator = new ProjectSourceGraphCoordinator(bindings,history);
        const delivery = new GraphChangeReviewDelivery(db,legacy);
        const recover = jest.spyOn(delivery,"recoverCommittedForSystem");
        const controller = new GraphChangeReviewController(history,coordinator,delivery,{} as never,{} as never);
        const path = "/api/projects/"+target+"/agents/zyra/changes/capture";
        const requestFor = (principal: NonNullable<Awaited<ReturnType<ApiTokenService["authenticate"]>>>) =>
          ({userId:user,apiToken:principal,method:"POST",path});
        const admit = (request:ReturnType<typeof requestFor>) =>
          guard.canActivate({switchToHttp:()=>({getRequest:()=>request})} as never);
        const issue = async () => {
          const issued = await tokens.issueToken(user,target,"Synthetic capture authority",["write"]);
          tokenIds.push(issued.id);
          const principal = await tokens.authenticate(issued.token);
          if (!principal) throw Error("Expected authenticated fixture credential");
          expect(principal).toMatchObject({tokenId:issued.id,projectId:target,userId:user,scopes:["write"]});
          const request = requestFor(principal);
          expect(await admit(request)).toBe(true);
          return {issued,request};
        };
        const rows = async () => (await admin.query(
          "SELECT id::text AS id,capture_json,review_receipt_json FROM graph_capture_history WHERE project_id=$1 ORDER BY graph_capture_history.id",[target])).rows;
        const capture = (request:ReturnType<typeof requestFor>) => controller.capture(request as never,target,{});
        const first = await capture((await issue()).request);
        expect(first.stored).toBe(true);
        expect((await rows()).map(row=>row.id)).toEqual([first.id]);
        expect((await rows())[0].capture_json.observedCommitSha).toBe(git("rev-parse","HEAD"));
        expect(await capture((await issue()).request)).toMatchObject({id:first.id,stored:false,reviewReceipt:null,delivery:null});
        const verify = bindings.verifyForUser.bind(bindings);
        const outcomes = [];
        let revision=0;
        for (const transition of ["revoked","scope_narrowed","membership_recreated"] as const) {
          for (const mode of ["replay","changed"] as const) {
            if (mode==="changed") change(++revision);
            const before=await rows(), beforeDelivery=recover.mock.calls.length;
            const {issued,request}=await issue();
            let scanned=false, refRechecks=0;
            const spy=jest.spyOn(bindings,"verifyForUser").mockImplementationOnce(async (actor,projectId,concepts,apiTokenId) => {
              expect(apiTokenId).toBe(issued.id);
              const verified=await verify(actor,projectId,concepts,apiTokenId);
              expect(verified.observation.value.commitSha).toBe(git("rev-parse","HEAD"));
              scanned=true;
              if (transition==="revoked") {
                expect(await tokens.revokeToken(target,issued.id)).toBe(true);
              } else if (transition==="scope_narrowed") {
                await admin.query("UPDATE api_tokens SET scopes='read' WHERE id=$1",[issued.id]);
              } else {
                const old=(await admin.query("SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2",[target,user])).rows[0].id;
                await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[target,user]);
                const current=(await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",[target,user])).rows[0].id;
                expect(current).not.toBe(old);
              }
              const fresh=await tokens.authenticate(issued.token);
              if (transition==="scope_narrowed") {
                if (!fresh) throw Error("Expected narrowed credential to authenticate");
                expect(fresh.scopes).toEqual(["read"]);
                await expect(admit(requestFor(fresh))).rejects.toMatchObject({status:403});
              } else expect(fresh).toBeNull();
              // The commit-time ref check is a second protected Git operation.
              // Observe the real callback rather than inferring access from a 403.
              return {...verified,revalidatePinnedRef:async()=>{
                refRechecks++;
                return verified.revalidatePinnedRef();
              }};
            });
            let result="accepted";
            try {
              await capture(request);
            } catch(error) {
              if ((error as {status?:number}).status!==403) throw error;
              result="refused";
            } finally { spy.mockRestore(); }
            expect(scanned).toBe(true);
            const after=await rows();
            outcomes.push({transition,mode,result,refRechecks,unchanged:JSON.stringify(after)===JSON.stringify(before),
              noDelivery:recover.mock.calls.length===beforeDelivery});
            // Regardless of the negative verdict, the retained historical bytes must not be rewritten.
            expect(after.filter(row=>before.some(old=>old.id===row.id))).toEqual(before);
            let successorRefRechecks=0;
            const successorSpy=jest.spyOn(bindings,"verifyForUser").mockImplementationOnce(async (...args)=>{
              const verified=await verify(...args);
              return {...verified,revalidatePinnedRef:async()=>{
                successorRefRechecks++;
                return verified.revalidatePinnedRef();
              }};
            });
            const successor=await (async()=>{
              try { return await capture((await issue()).request); }
              finally { successorSpy.mockRestore(); }
            })();
            expect(successorRefRechecks).toBe(1);
            const settled=await rows();
            expect(settled[settled.length-1].capture_json.observedCommitSha).toBe(git("rev-parse","HEAD"));
            if (mode==="changed") {
              outcomes.push({transition,mode:"successor",result:successor.stored?"stored":"replayed"});
            } else expect(successor.stored).toBe(false);
          }
        }
        expect(outcomes).toEqual(["revoked","scope_narrowed","membership_recreated"].flatMap(transition=>[
          {transition,mode:"replay",result:"refused",refRechecks:0,unchanged:true,noDelivery:true},
          {transition,mode:"changed",result:"refused",refRechecks:0,unchanged:true,noDelivery:true},
          {transition,mode:"successor",result:"stored"}
        ]));
        // The persistence fence is not a substitute for current authority at
        // the start of protected source access. The low-level Git adapter
        // requires an authorized caller before it is constructed or invoked.
        // Exercise both current and stale ingress credentials with the real
        // binding reader and actual configured synthetic Git checkout.
        const openCheckout = jest.spyOn(LocalPinnedGitSourceReader, "fromConfiguredCheckout");
        try {
          const preScanOutcomes = [];
          for (const transition of ["revoked","scope_narrowed","membership_recreated"] as const) {
            const {issued,request} = await issue();
            const before = await rows(), beforeDelivery = recover.mock.calls.length;
            if (transition === "revoked") {
              expect(await tokens.revokeToken(target,issued.id)).toBe(true);
            } else if (transition === "scope_narrowed") {
              await admin.query("UPDATE api_tokens SET scopes='read' WHERE id=$1",[issued.id]);
            } else {
              const old=(await admin.query("SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2",[target,user])).rows[0].id;
              await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[target,user]);
              const current=(await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",[target,user])).rows[0].id;
              expect(current).not.toBe(old);
            }
            const fresh = await tokens.authenticate(issued.token);
            if (transition === "scope_narrowed") {
              expect(fresh?.scopes).toEqual(["read"]);
              await expect(admit(requestFor(fresh!))).rejects.toMatchObject({status:403});
            } else expect(fresh).toBeNull();
            openCheckout.mockClear();
            await expect(capture(request)).rejects.toMatchObject({status:403});
            preScanOutcomes.push({transition,checkoutOpened:openCheckout.mock.calls.length});
            expect(await rows()).toEqual(before);
            expect(recover.mock.calls.length).toBe(beforeDelivery);
            // Same source and project, a current successor must still reach
            // real Git access and the existing unchanged replay path.
            openCheckout.mockClear();
            const successor=await capture((await issue()).request);
            expect(successor).toMatchObject({stored:false,reviewReceipt:null,delivery:null});
            expect(openCheckout).toHaveBeenCalledTimes(1);
            expect(await rows()).toEqual(before);
          }
          expect(preScanOutcomes).toEqual(["revoked","scope_narrowed","membership_recreated"].map(transition=>({transition,checkoutOpened:0})));
        } finally {
          openCheckout.mockRestore();
        }
      } finally {
        for(const id of tokenIds) await tokens.revokeToken(target,id);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1",[target]);
        await admin.query("DELETE FROM project_source_bindings WHERE project_id=$1",[target]);
        rmSync(root,{recursive:true,force:true});
      }
    });

    it("refuses restricted QA notification delivery after role exclusion or project membership revocation", async () => {
      const db = new DatabaseService(pool);
      const key = `qa_change_review:role-bound:${stamp}`;
      const options = {
        type: "qa_change_review" as const, title: "QA graph impact review",
        dedupeKey: key, memberOf: {
          organizationId: org, projectId: project, projectRoles: ["owner"]
        }
      };
      // An otherwise valid QA member is not an owner; the role filter is enforced
      // in PostgreSQL at INSERT time, not only in the earlier recipient lookup.
      expect(await writeNotifications(db, [user], options)).toBe(0);
      await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, user]);
      try {
        expect(await writeNotifications(db, [user], {
          ...options, memberOf: { ...options.memberOf, projectRoles: ["qa_engineer", "manager", "owner"] }
        })).toBe(0);
        expect((await admin.query(
          "SELECT COUNT(*)::int AS count FROM notifications WHERE dedupe_key=$1", [key]
        )).rows[0].count).toBe(0);
      } finally {
        await admin.query(
          "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')",
          [project, user]
        );
        await admin.query("DELETE FROM notifications WHERE dedupe_key=$1", [key]);
      }
    });

    it("persists only approved owner source settings and denies revoked role without mutation", async () => {
      const database = new DatabaseService(pool);
      const reader = new ProjectSourceBindingReader(database, {
        trusted: { repositoryId: "org/repo", root: "/srv/checkout/approved" }
      });
      const management = new ProjectSourceBindingManagement(database, reader);
      const settings = {
        repositoryId: "org/repo", checkoutKey: "trusted", refName: "development",
        selectionPrefixes: ["src"], enabled: true
      };
      await admin.query("UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2", [project, user]);
      try {
        expect(await management.getForOwner(user, project)).toEqual({ configured: false, binding: null });
        expect(await management.setForOwner(user, project, settings))
          .toEqual({ configured: true, binding: settings });
        expect(await management.getForOwner(user, project))
          .toEqual({ configured: true, binding: settings });
        expect(JSON.stringify(await management.getForOwner(user, project)))
          .not.toContain("/srv/checkout/approved");
        const generation = (await reader.resolveForUser(user,project)).binding.bindingGeneration;
        expect(await management.setForOwner(user,project,settings)).toEqual({configured:true,binding:settings});
        expect((await reader.resolveForUser(user,project)).binding.bindingGeneration).toBe(generation);

        const saved = (await admin.query("SELECT * FROM project_source_bindings WHERE project_id=$1", [project])).rows;
        // Membership and owner role remain valid; inactive workspace alone
        // must deny both disclosure and configuration, including replay.
        await admin.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [user]);
        try {
          await expect(management.getForOwner(user, project)).rejects.toMatchObject({status:403});
          await expect(management.setForOwner(user, project, settings)).rejects.toMatchObject({status:403});
          await expect(management.setForOwner(user, project, {...settings,enabled:false})).rejects.toMatchObject({status:403});
          expect((await admin.query("SELECT * FROM project_source_bindings WHERE project_id=$1",[project])).rows).toEqual(saved);
        } finally {
          await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
        }
        // Switch after successful preflight, before the actual transaction.
        class SwitchBeforeWrite extends DatabaseService {
          override async transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
            await admin.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[user]);
            return super.transaction(fn);
          }
        }
        try {
          const switching = new ProjectSourceBindingManagement(new SwitchBeforeWrite(pool), reader);
          await expect(switching.setForOwner(user,project,{...settings,enabled:false})).rejects.toMatchObject({status:403});
          expect((await admin.query("SELECT * FROM project_source_bindings WHERE project_id=$1",[project])).rows).toEqual(saved);
        } finally {
          await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
        }
        expect(await management.getForOwner(user,project)).toEqual({configured:true,binding:settings});

        await admin.query("UPDATE project_members SET role='qa_engineer' WHERE project_id=$1 AND user_id=$2", [project, user]);
        await expect(management.getForOwner(user, project)).rejects.toMatchObject({ status: 403 });
        await expect(management.setForOwner(user, project, { ...settings, enabled: false }))
          .rejects.toMatchObject({ status: 403 });
        expect((await admin.query(
          "SELECT enabled, repository_id FROM project_source_bindings WHERE project_id=$1", [project]
        )).rows[0]).toEqual({ enabled: true, repository_id: "org/repo" });

        await admin.query("UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2", [project, user]);
        await expect(management.setForOwner(user, project, { ...settings, checkoutKey: "untrusted" }))
          .rejects.toMatchObject({ status: 400 });
        expect(await management.setForOwner(user, project, { ...settings, enabled: false }))
          .toMatchObject({ binding: { enabled: false } });
        expect((await admin.query(
          "SELECT enabled FROM project_source_bindings WHERE project_id=$1", [project]
        )).rows[0].enabled).toBe(false);
      } finally {
        await admin.query("DELETE FROM project_source_bindings WHERE project_id=$1", [project]);
        await admin.query("UPDATE project_members SET role='qa_engineer' WHERE project_id=$1 AND user_id=$2", [project, user]);
      }
    });

    it("serializes source settings UUID aliases against a real in-flight graph capture", async () => {
      const id = (await admin.query(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GHSL','Source lock identity') RETURNING id", [org]
      )).rows[0].id as string;
      const alias = "{" + id.toUpperCase() + "}";
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [id,user]);
      const settings = { repositoryId: "org/repo", checkoutKey: "trusted", refName: "development",
        selectionPrefixes: ["src"], enabled: true };
      const approved = { trusted: { repositoryId: "org/repo", root: "/srv/checkout/approved" } };
      class BoundedSettingsDatabase extends DatabaseService {
        override async transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
          return super.transaction(async client => {
            await client.query("SET LOCAL lock_timeout='200ms'");
            return fn(client);
          });
        }
      }
      const configDb = new BoundedSettingsDatabase(pool);
      const management = new ProjectSourceBindingManagement(configDb, new ProjectSourceBindingReader(configDb, approved));
      const rows = async () => (await admin.query("SELECT * FROM project_source_bindings WHERE project_id=$1", [id])).rows;
      let release!: () => void, reached!: () => void;
      const held = new Promise<void>(resolve => { release=resolve; });
      const entered = new Promise<void>(resolve => { reached=resolve; });
      // Hold the real capture transaction after the production callback, before
      // COMMIT. A separate pool connection exercises the actual competing writer.
      class HeldCaptureDatabase extends DatabaseService {
        override async transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
          return super.transaction(async client => {
            const result = await fn(client);
            reached();
            await held;
            return result;
          });
        }
      }
      let pending: ReturnType<CurrentCacheGraphHistory["captureForUser"]> | undefined;
      try {
        // Positive alias and canonical writes before contention; the old code
        // must not fail this fixture merely because a spelling is invalid.
        expect(await management.setForOwner(user,id,settings)).toMatchObject({configured:true,binding:settings});
        expect(await management.setForOwner(user,alias,settings)).toMatchObject({configured:true,binding:settings});
        expect(await management.getForOwner(user,alias)).toEqual({configured:true,binding:settings});
        const before=await rows();
        const captureDb=new HeldCaptureDatabase(pool);
        const history=new CurrentCacheGraphHistory(captureDb,new CurrentCacheGraphReader(captureDb,makeLegacy(captureDb)));
        pending=history.captureForUser(user,id);
        await Promise.race([entered,pending.then(()=>{throw new Error("Capture committed before hold");})]);
        for (const spelling of [id,alias]) {
          await expect(management.setForOwner(user,spelling,{...settings,enabled:false}))
            .rejects.toMatchObject({code:"55P03"});
          expect(await rows()).toEqual(before);
        }
        release();
        expect(await pending).toMatchObject({stored:true});
        pending=undefined;
        expect(await management.setForOwner(user,alias,{...settings,enabled:false}))
          .toMatchObject({configured:true,binding:{enabled:false}});
        expect(await management.getForOwner(user,id)).toEqual({configured:true,binding:{...settings,enabled:false}});
        expect(await rows()).toHaveLength(1);
      } finally {
        release();
        // Settle the real transaction before fixture cleanup even if a control fails.
        await pending?.catch(()=>undefined);
        await admin.query("DELETE FROM project_source_bindings WHERE project_id=$1",[id]);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1",[id]);
        await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[id,user]);
        await admin.query("DELETE FROM projects WHERE id=$1",[id]);
      }
    });

    it("requires current workspace and exact admitted credential at the graph run link write boundary", async () => {
      const db = new DatabaseService(pool);
      const legacy = makeLegacy(db);
      const tokens = new ApiTokenService(db);
      const guard = new ApiTokenRestGuard(legacy);
      const links = new GraphReviewRunLinks(db, legacy, {} as never);
      const controller = new GraphChangeReviewController(
        {} as never, {} as never, {} as never, {} as never, links);
      const target = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GLAU','Graph link authority') RETURNING id",
        [org])).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [target,user]);
      const candidate = (await admin.query<{id:string}>(
        "INSERT INTO testcases(project_id,external_id,title,status) VALUES ($1,'GLAU-TC-1','Link candidate','Approved') RETURNING id",
        [target])).rows[0].id;
      jest.spyOn(legacy as never, "enqueueTestcaseEmbedding" as never).mockImplementation((() => undefined) as never);
      const reviewed = await legacy.getTestCaseForUser(user,target,candidate);
      await legacy.approveTestCaseForUser(user,target,candidate,{
        expectedRevision: reviewed.editRevision, expectedApprovalRevision: reviewed.approvalRevision
      },{kind:"human_session"});
      const receipt = {
        id: "db-link-authority-" + stamp, projectId: target, status: "needs_qa_triage",
        candidates: [{caseNodeId: JSON.stringify(["test_case",target,candidate]), reasons:["case_changed"], requirementNodeIds:[]}],
        evidence: {basis:"cached_source_reference_only",coverageAssertion:"none",executionAssertion:"none",verification:"not_performed"}
      };
      const history = (await admin.query<{id:string}>(
        `INSERT INTO graph_capture_history
          (project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
          VALUES ($1,'db-graph-link-v1','db-project-only',$2,'{}'::jsonb,$3::jsonb) RETURNING id::text`,
        [target,receipt.id,JSON.stringify(receipt)])).rows[0].id;
      const makeRun = async (name:string) => {
        const id = (await admin.query<{id:string}>(
          "INSERT INTO cycles(project_id,name,environment) VALUES ($1,$2,'CI') RETURNING id",
          [target,name])).rows[0].id;
        await admin.query("INSERT INTO cycle_items(cycle_id,testcase_id,snapshot_title) VALUES ($1,$2,'Link candidate')", [id,candidate]);
        return id;
      };
      const retainedRun = await makeRun("Current authority control");
      const attemptedRun = await makeRun("Withdrawn authority control");
      const body = {testcaseIds:[candidate]};
      const rows = async (run:string) => (await admin.query(
        "SELECT project_id,history_id::text,cycle_id,testcase_id,linked_by_user_id FROM graph_review_run_case_links WHERE history_id=$1 AND cycle_id=$2",
        [history,run])).rows;
      const route = `/api/projects/${target}/agents/zyra/changes/${history}/runs/${attemptedRun}/link`;
      const requestFor = (principal: NonNullable<Awaited<ReturnType<ApiTokenService["authenticate"]>>>) =>
        ({userId:user,apiToken:principal,method:"POST",path:route});
      const admit = (request:ReturnType<typeof requestFor>) =>
        guard.canActivate({switchToHttp:()=>({getRequest:()=>request})} as never);
      const tokenIds:string[] = [];
      const issue = async () => {
        const issued = await tokens.issueToken(user,target,"Graph link authority fixture",["write"]);
        tokenIds.push(issued.id);
        const principal = await tokens.authenticate(issued.token);
        if (!principal) throw Error("Expected authenticated graph link write credential");
        expect(principal).toMatchObject({tokenId:issued.id,userId:user,projectId:target,scopes:["write"]});
        const request = requestFor(principal);
        expect(await admit(request)).toBe(true);
        return {issued,request};
      };
      const invoke = async (call:()=>Promise<unknown>) => {
        try { await call(); return "accepted"; }
        catch (error) {
          if ((error as {status?:number}).status === 403) return "refused";
          throw error;
        }
      };
      try {
        const positive = await issue();
        expect(await controller.linkRunCases(positive.request as never,target,history,retainedRun,body))
          .toMatchObject({historyId:history,runId:retainedRun,selected:1,newlyLinked:1});
        const retained = await rows(retainedRun);
        expect(retained).toEqual([{project_id:target,history_id:history,cycle_id:retainedRun,testcase_id:candidate,linked_by_user_id:user}]);
        expect(await controller.linkRunCases(positive.request as never,target,history,retainedRun,body))
          .toMatchObject({selected:1,newlyLinked:0});
        const outcomes = [];
        for (const transition of ["revoked","scope_narrowed","membership_recreated"] as const) {
          const {issued,request} = await issue();
          expect(await rows(attemptedRun)).toEqual([]);
          if (transition === "revoked") {
            expect(await tokens.revokeToken(target,issued.id)).toBe(true);
          } else if (transition === "scope_narrowed") {
            await admin.query("UPDATE api_tokens SET scopes='read' WHERE id=$1",[issued.id]);
          } else {
            const before = (await admin.query("SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",[issued.id])).rows[0];
            expect(before.project_membership_id).toBeTruthy();
            expect(before.organization_membership_id).toBeTruthy();
            await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[target,user]);
            const after = (await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",[target,user])).rows[0].id;
            expect(after).not.toBe(before.project_membership_id);
            expect((await admin.query("SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",[issued.id])).rows[0]).toEqual(before);
          }
          const fresh = await tokens.authenticate(issued.token);
          if (transition === "scope_narrowed") {
            if (!fresh) throw Error("Expected narrowed credential to authenticate");
            expect(fresh.scopes).toEqual(["read"]);
            await expect(admit(requestFor(fresh))).rejects.toMatchObject({status:403});
          } else expect(fresh).toBeNull();
          // This is the original request after real ingress admission, not a newly authenticated request.
          expect((await legacy.requireProjectAccess(user,target)).id).toBe(target);
          const write = await invoke(()=>controller.linkRunCases(request as never,target,history,attemptedRun,body));
          const persisted = await rows(attemptedRun);
          const replay = await invoke(()=>controller.linkRunCases(request as never,target,history,retainedRun,body));
          outcomes.push({transition,write,persisted,replay});
          expect(await rows(retainedRun)).toEqual(retained);
          await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1 AND cycle_id=$2",[history,attemptedRun]);
        }

        // Switch workspace using a separately committed connection after the real service ingress check,
        // immediately before the link transaction. Keep membership and the target otherwise unchanged.
        let switched = false;
        class SwitchBeforeLink extends DatabaseService {
          override async transaction<T>(fn:(client:import("pg").PoolClient)=>Promise<T>):Promise<T> {
            await admin.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[user]);
            switched = true;
            return super.transaction(fn);
          }
        }
        const switchDb = new SwitchBeforeLink(pool);
        const switchLinks = new GraphReviewRunLinks(switchDb,makeLegacy(switchDb),{} as never);
        try {
          const write = await invoke(()=>switchLinks.linkForUser(user,target,history,attemptedRun,body));
          expect(switched).toBe(true);
          outcomes.push({transition:"workspace_withdrawn",write,persisted:await rows(attemptedRun),replay:"not_attempted"});
        } finally {
          await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
        }
        await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1 AND cycle_id=$2",[history,attemptedRun]);
        const successor = await issue();
        expect(await controller.linkRunCases(successor.request as never,target,history,attemptedRun,body))
          .toMatchObject({selected:1,newlyLinked:1});
        expect(await rows(attemptedRun)).toHaveLength(1);
        expect(await rows(retainedRun)).toEqual(retained);
        expect(outcomes).toEqual([
          ...["revoked","scope_narrowed","membership_recreated"].map(transition=>({transition,write:"refused",persisted:[],replay:"refused"})),
          {transition:"workspace_withdrawn",write:"refused",persisted:[],replay:"not_attempted"}
        ]);
      } finally {
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[user,org]);
        for (const id of tokenIds) await tokens.revokeToken(target,id);
        await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1",[history]);
        await admin.query("DELETE FROM cycle_items WHERE cycle_id=ANY($1::uuid[])",[[retainedRun,attemptedRun]]);
        await admin.query("DELETE FROM cycles WHERE id=ANY($1::uuid[])",[[retainedRun,attemptedRun]]);
        await admin.query("DELETE FROM graph_capture_history WHERE id=$1",[history]);
      }
    });

    it.each(["new", "replay", "unchanged"] as const)(
      "rechecks current graph handoff approval after a real case-row lock wait (%s)", async scenario => {
        // Isolated migrated CI project. Native approval creates the receipt;
        // the graph nomination and run item are controlled historical fixtures.
        const key = randomUUID();
        const target = (await admin.query<{id:string}>(
          "INSERT INTO projects(organization_id,key,name) VALUES ($1,$2,'Graph handoff wait') RETURNING id",
          [org, "GLW-" + key.slice(0,8)]
        )).rows[0].id;
        await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [target,user]);
        const candidate = (await admin.query<{id:string}>(
          "INSERT INTO testcases(project_id,external_id,title,status) VALUES ($1,'GLW-TC-1','Wait candidate','Approved') RETURNING id",
          [target]
        )).rows[0].id;
        const scenarioPool = new Pool({ connectionString:url, max:5, connectionTimeoutMillis:2000,
          statement_timeout:8000, lock_timeout:6000 });
        const db = new DatabaseService(scenarioPool), legacy = makeLegacy(db);
        jest.spyOn(legacy as never,"enqueueTestcaseEmbedding" as never).mockImplementation((() => undefined) as never);
        const links = new GraphReviewRunLinks(db,legacy,{} as never);
        const approve = async () => {
          const reviewed = await legacy.getTestCaseForUser(user,target,candidate);
          await legacy.approveTestCaseForUser(user,target,candidate,{
            expectedRevision:reviewed.editRevision, expectedApprovalRevision:reviewed.approvalRevision
          },{kind:"human_session"});
          expect(await legacy.getTestCaseForUser(user,target,candidate))
            .toMatchObject({status:"Approved",approvalCurrent:true});
        };
        let history: string | undefined, run: string | undefined;
        let holder: import("pg").PoolClient | undefined, held = false;
        let pending: Promise<unknown> | undefined;
        try {
          await approve();
          const receipt = {id:"db-link-wait-"+key, projectId:target, status:"needs_qa_triage",
            candidates:[{caseNodeId:JSON.stringify(["test_case",target,candidate]), reasons:["case_changed"],requirementNodeIds:[]}],
            evidence:{basis:"cached_source_reference_only",coverageAssertion:"none",executionAssertion:"none",verification:"not_performed"}};
          history = (await admin.query<{id:string}>(
            "INSERT INTO graph_capture_history(project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json) VALUES ($1,'db-graph-link-v1','db-project-only',$2,'{}'::jsonb,$3::jsonb) RETURNING id::text",
            [target,"db-link-wait-"+key,JSON.stringify(receipt)]
          )).rows[0].id;
          run = (await admin.query<{id:string}>(
            "INSERT INTO cycles(project_id,name,environment) VALUES ($1,'Graph handoff wait','CI') RETURNING id",[target]
          )).rows[0].id;
          await admin.query("INSERT INTO cycle_items(cycle_id,testcase_id,snapshot_title) VALUES ($1,$2,'Wait candidate')",[run,candidate]);
          const historyId=history, runId=run;
          const invoke=()=>links.linkForUser(user,target,historyId,runId,{testcaseIds:[candidate]});
          const rows=async()=>(await admin.query(
            "SELECT * FROM graph_review_run_case_links WHERE history_id=$1 ORDER BY cycle_id,testcase_id",[historyId]
          )).rows;
          if (scenario==="replay") expect(await invoke()).toMatchObject({selected:1,newlyLinked:1});
          const before=await rows();
          expect(before).toHaveLength(scenario==="replay"?1:0);
          holder=await scenarioPool.connect();
          await holder.query("BEGIN");
          held=true;
          await holder.query("SELECT id FROM testcases WHERE id=$1 FOR UPDATE",[candidate]);
          if (scenario!=="unchanged") {
            // The native revision trigger invalidates receipt; preserve the
            // status-only Approved label to discriminate the exact predicate.
            await holder.query("UPDATE testcases SET title='Changed while held' WHERE id=$1",[candidate]);
            await holder.query("UPDATE testcases SET status='Approved' WHERE id=$1",[candidate]);
          }
          const blocker=(await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          expect(await legacy.getTestCaseForUser(user,target,candidate))
            .toMatchObject({status:"Approved",approvalCurrent:true});
          const attempt=invoke();
          pending=attempt;
          void attempt.catch(()=>undefined);
          const deadline=Date.now()+3500;
          let observed=false;
          while(Date.now()<deadline) {
            const waiting=await admin.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT id FROM testcases WHERE project_id=%' AND query LIKE '%ORDER BY id FOR SHARE%'",
              [blocker]);
            if(waiting.rowCount===1){observed=true;break;}
            await new Promise(resolve=>setTimeout(resolve,20));
          }
          expect(observed).toBe(true);
          expect(await rows()).toEqual(before);
          await holder.query("COMMIT");
          held=false;
          if(scenario==="unchanged") {
            expect(await attempt).toMatchObject({selected:1,newlyLinked:1});
            expect(await rows()).toHaveLength(1);
          } else {
            await expect(attempt).rejects.toMatchObject({status:409});
            expect(await legacy.getTestCaseForUser(user,target,candidate))
              .toMatchObject({status:"Approved",approvalCurrent:false});
            expect(await rows()).toEqual(before);
            expect((await links.listForUser(user,target,historyId)).links)
              .toHaveLength(scenario==="replay"?1:0);
            await approve();
            expect(await invoke()).toMatchObject({selected:1,newlyLinked:scenario==="replay"?0:1});
            expect(await rows()).toHaveLength(1);
            if(scenario==="replay") expect(await rows()).toEqual(before);
          }
        } finally {
          if(holder) {
            try { if(held) await holder.query("ROLLBACK"); } finally { holder.release(); }
          }
          await pending?.catch(()=>undefined);
          try {
            if(history) await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1",[history]);
            if(run) {
              await admin.query("DELETE FROM cycle_items WHERE cycle_id=$1",[run]);
              await admin.query("DELETE FROM cycles WHERE id=$1",[run]);
            }
            if(history) await admin.query("DELETE FROM graph_capture_history WHERE id=$1",[history]);
          } finally { await scenarioPool.end(); }
          // Keep native case-review history in the disposable migrated CI DB.
        }
      },20000
    );

    it("persists real graph→canonical run/case QA handoff without fabricating execution or cross-project links", async () => {
      // Native run picker permits only approved cases. Do not allow this new
      // graph handoff route to bypass that policy for a Draft candidate.
      await admin.query("UPDATE testcases SET status='Approved' WHERE id=$1", [caseId]);
      const nodeId = JSON.stringify(["test_case", project, caseId]);
      const receipt = {
        id: "db-graph-handoff-" + stamp, projectId: project, status: "needs_qa_triage",
        candidates: [{ caseNodeId: nodeId, reasons: ["case_changed"], requirementNodeIds: [] }],
        evidence: {
          basis: "cached_source_reference_only", coverageAssertion: "none",
          executionAssertion: "none", verification: "not_performed"
        }
      };
      const receiptId = (await admin.query<{ id: string }>(
        `INSERT INTO graph_capture_history
          (project_id, contract_id, source_scope_fingerprint, revision, capture_json, review_receipt_json)
         VALUES ($1, 'db-graph-link-v1', 'db-project-only', $2, '{}'::jsonb, $3::jsonb)
         RETURNING id::text`,
        [project, "db-link-" + stamp, JSON.stringify(receipt)]
      )).rows[0].id;
      const cycleId = (await admin.query<{ id: string }>(
        "INSERT INTO cycles(project_id,name,environment) VALUES ($1,'Graph impact QA run','CI') RETURNING id",
        [project]
      )).rows[0].id;
      await admin.query(
        "INSERT INTO cycle_items(cycle_id,testcase_id,snapshot_title) VALUES ($1,$2,'Original')",
        [cycleId, caseId]
      );
      const db = new DatabaseService(pool);
      const verify = jest.fn().mockResolvedValue({ available: true, bytes: 10, byteMismatch: false });
      const legacy = makeLegacy(db);
      jest.spyOn(legacy as never, "enqueueTestcaseEmbedding" as never).mockImplementation((() => undefined) as never);
      const links = new GraphReviewRunLinks(db, legacy, { verify } as never);
      const approveCurrent = async () => {
        const reviewed = await legacy.getTestCaseForUser(user, project, caseId);
        await legacy.approveTestCaseForUser(user,project,caseId,{
          expectedRevision: reviewed.editRevision, expectedApprovalRevision: reviewed.approvalRevision
        },{kind:"human_session"});
        expect(await legacy.getTestCaseForUser(user, project, caseId)).toMatchObject({ status:"Approved", approvalCurrent:true });
      };
      const linkCount = async () => (await admin.query<{n:number}>(
        "SELECT COUNT(*)::int AS n FROM graph_review_run_case_links WHERE history_id=$1",[receiptId]
      )).rows[0].n;
      try {
        // A historical item can exist even if its live case lacks an exact approval.
        expect(await legacy.getTestCaseForUser(user,project,caseId)).toMatchObject({status:"Approved",approvalCurrent:false});
        await expect(links.linkForUser(user, project, receiptId, cycleId, { testcaseIds: [caseId] }))
          .rejects.toMatchObject({status:409});
        expect(await linkCount()).toBe(0);
        await approveCurrent();
        // A local history row and a local nominated case do not repair a
        // contradictory retained receipt identity. Keep separate immutable
        // synthetic rows, and exercise the existing native reader and writer.
        for (const storedProjectId of [undefined, null, randomUUID(), { id: project }]) {
          const invalidReceipt = { ...receipt, projectId: storedProjectId };
          const invalidId = (await admin.query<{id:string}>(
            `INSERT INTO graph_capture_history
               (project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
             VALUES ($1,'db-graph-link-v1','db-project-only',$2,'{}'::jsonb,$3::jsonb)
             RETURNING id::text`,
            [project, "invalid-project-" + randomUUID(), JSON.stringify(invalidReceipt)]
          )).rows[0].id;
          const invalidLinks = async () => (await admin.query<{n:number}>(
            "SELECT COUNT(*)::int AS n FROM graph_review_run_case_links WHERE history_id=$1",[invalidId]
          )).rows[0].n;
          try {
            await expect(store.readReceiptForUser(user,project,invalidId)).rejects.toMatchObject({status:404});
            expect(await links.listForUser(user,project,invalidId)).toEqual({links:[],summary:null});
            expect(await invalidLinks()).toBe(0);
            await expect(links.linkForUser(user,project,invalidId,cycleId,{testcaseIds:[caseId]}))
              .rejects.toMatchObject({status:409});
            expect(await invalidLinks()).toBe(0);
            // A retained historical relationship is independent of current
            // receipt admissibility. Seed only this disposable native fixture.
            await admin.query(`INSERT INTO graph_review_run_case_links
              (project_id,history_id,cycle_id,testcase_id,linked_by_user_id)
              VALUES ($1,$2,$3,$4,$5)`,[project,invalidId,cycleId,caseId,user]);
            const retained = await links.listForUser(user,project,invalidId);
            expect(retained.links).toHaveLength(1);
            expect(retained.links[0]).toMatchObject({runId:cycleId,caseId});
            expect(retained.summary).toBeNull();
            await expect(links.linkForUser(user,project,invalidId,cycleId,{testcaseIds:[caseId]}))
              .rejects.toMatchObject({status:409});
            expect(await invalidLinks()).toBe(1);
          } finally {
            await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1",[invalidId]);
            await admin.query("DELETE FROM graph_capture_history WHERE id=$1",[invalidId]);
          }
        }
        // Retained malformed nominations must not throw a database parse error
        // or admit a raw array as a valid producer-owned string identity.
        const validNomination = receipt.candidates[0];
        for (const [candidates, eligible] of [
          [undefined, false], [null, false], [{ caseNodeId: nodeId }, false],
          [[{ caseNodeId: "not-json" }], false],
          [[{ caseNodeId: ["test_case", project, caseId] }], false],
          [[{ caseNodeId: null }, { caseNodeId: 123 }], false],
          [[{ caseNodeId: JSON.stringify(["test_case", project, randomUUID()]) }], false],
          [[{ caseNodeId: "not-json" }, validNomination], true],
          [[{ ...validNomination, caseNodeId: JSON.stringify(["test_case", project, caseId], null, 2) }], true],
        ] as const) {
          const retainedReceipt = { ...receipt, candidates };
          const retainedId = (await admin.query<{id:string}>(
            `INSERT INTO graph_capture_history
               (project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
             VALUES ($1,'db-graph-link-v1','db-project-only',$2,'{}'::jsonb,$3::jsonb)
             RETURNING id::text`,
            [project, "nomination-shape-" + randomUUID(), JSON.stringify(retainedReceipt)]
          )).rows[0].id;
          const retainedRead = async () => (await admin.query<{receipt:unknown}>(
            "SELECT review_receipt_json AS receipt FROM graph_capture_history WHERE id=$1", [retainedId]
          )).rows[0].receipt;
          const selectedIds = async () => (await admin.query<{id:string}>(
            "SELECT testcase_id::text AS id FROM graph_review_run_case_links WHERE history_id=$1 ORDER BY testcase_id", [retainedId]
          )).rows.map(row => row.id);
          try {
            const before = await retainedRead();
            expect(before).toEqual(JSON.parse(JSON.stringify(retainedReceipt)));
            expect(await selectedIds()).toEqual([]);
            const gapRead = await links.listForUser(user,project,retainedId);
            if (!Array.isArray(candidates)) expect(gapRead.summary).toBeNull();
            else expect(gapRead.summary).not.toBeNull();
            if (eligible) {
              expect(await links.linkForUser(user, project, retainedId, cycleId, { testcaseIds: [caseId] }))
                .toMatchObject({ selected: 1, newlyLinked: 1 });
              expect(await selectedIds()).toEqual([caseId]);
              expect(await links.linkForUser(user, project, retainedId, cycleId, { testcaseIds: [caseId] }))
                .toMatchObject({ selected: 1, newlyLinked: 0 });
            } else {
              await expect(links.linkForUser(user, project, retainedId, cycleId, { testcaseIds: [caseId] }))
                .rejects.toMatchObject({ status: 409 });
              expect(await selectedIds()).toEqual([]);
            }
            expect(await retainedRead()).toEqual(before);
          } finally {
            await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1",[retainedId]);
            await admin.query("DELETE FROM graph_capture_history WHERE id=$1",[retainedId]);
          }
        }
        const created = await links.linkForUser(user, project, receiptId, cycleId, { testcaseIds: [caseId] });
        expect(created).toEqual({
          historyId: receiptId, runId: cycleId, selected: 1, newlyLinked: 1
        });
        expect(await links.linkForUser(user, project, receiptId, cycleId, { testcaseIds: [caseId] }))
          .toEqual({ historyId: receiptId, runId: cycleId, selected: 1, newlyLinked: 0 });
        // Native content change invalidates review. Simulate a legacy status-only
        // reapproval without creating a receipt, then verify historical readback.
        const originalTitle = (await legacy.getTestCaseForUser(user,project,caseId)).title;
        await admin.query("UPDATE testcases SET title=$2 WHERE id=$1",[caseId,originalTitle+" stale"]);
        await admin.query("UPDATE testcases SET status='Approved' WHERE id=$1",[caseId]);
        expect(await legacy.getTestCaseForUser(user,project,caseId)).toMatchObject({status:"Approved",approvalCurrent:false});
        await expect(links.linkForUser(user,project,receiptId,cycleId,{testcaseIds:[caseId]}))
          .rejects.toMatchObject({status:409});
        expect(await linkCount()).toBe(1);
        expect((await links.listForUser(user,project,receiptId)).links).toHaveLength(1);
        await admin.query("UPDATE testcases SET title=$2 WHERE id=$1",[caseId,originalTitle]);
        await approveCurrent();
        expect(await links.linkForUser(user,project,receiptId,cycleId,{testcaseIds:[caseId]}))
          .toMatchObject({selected:1,newlyLinked:0});
        const read = await links.listForUser(user, project, receiptId);
        expect(read.links).toHaveLength(1);
        expect(read.links[0].commitProvenance).toMatchObject({
          sourceCommitSha: null, runReportedCommitSha: null, comparison: "unknown"
        });
        // This is a migrated-db fixture for the INTERNAL byte-verified receipt.
        // Do not mistake a matching caller-reported commit for deployed runtime proof.
        const sourceSha = "a".repeat(40), otherSha = "b".repeat(40);
        await admin.query(`UPDATE graph_capture_history SET capture_json =
          jsonb_set(jsonb_set(capture_json,'{sourceByteEvidence}',
            '"verified_pinned_git"'::jsonb),'{observedCommitSha}',to_jsonb($2::text))
          WHERE id=$1`, [receiptId, sourceSha]);
        await admin.query("UPDATE cycles SET commit_sha=$2 WHERE id=$1", [cycleId, sourceSha]);
        const sameCommit = await links.listForUser(user, project, receiptId);
        expect(sameCommit.links[0].commitProvenance).toEqual({
          sourceCommitSha: sourceSha, runReportedCommitSha: sourceSha,
          comparison: "reported_equal_unverified"
        });
        await admin.query("UPDATE cycles SET commit_sha=$2 WHERE id=$1", [cycleId, otherSha]);
        const differentCommit = await links.listForUser(user, project, receiptId);
        expect(differentCommit.links[0].commitProvenance).toEqual({
          sourceCommitSha: sourceSha, runReportedCommitSha: otherSha,
          comparison: "reported_different"
        });
        await admin.query(`UPDATE graph_capture_history SET capture_json =
          jsonb_set(capture_json,'{sourceByteEvidence}','"unattested"'::jsonb)
          WHERE id=$1`, [receiptId]);
        const untrusted = await links.listForUser(user, project, receiptId);
        expect(untrusted.links[0].commitProvenance).toMatchObject({
          sourceCommitSha: null, runReportedCommitSha: otherSha, comparison: "unknown"
        });
        expect(read.links[0]).toMatchObject({
          runId: cycleId, caseId, runName: "Graph impact QA run",
          caseStillInRun: true, execution: null
        });
        expect(read.summary).toMatchObject({
          nominatedCaseCount: 1, selectedCaseCount: 1,
          withoutSubsequentResultCount: 1, withSubsequentResultCount: 0,
          coverageAssertion: "none", approvalAssertion: "none"
        });
        // Graph-to-run handoff alone did not execute or fail the test.
        const completedCount = async () => (await admin.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM executions e JOIN cycle_items ci ON ci.id=e.cycle_item_id WHERE ci.cycle_id=$1 AND e.status IN ('Passed','Failed','Blocked')",
          [cycleId]
        )).rows[0].n;
        expect(await completedCount()).toBe(0);
        // This is native execution history, not a status invented by the graph.
        // Metadata alone does not attest that the blob remains retrievable.
        const itemId = (await admin.query<{ id: string }>(
          "SELECT id FROM cycle_items WHERE cycle_id=$1 AND testcase_id=$2 AND deleted_at IS NULL",
          [cycleId, caseId]
        )).rows[0].id;
        const executionId = (await admin.query<{ id: string }>(
          `INSERT INTO executions(cycle_item_id,status,actual_result,defect_key,executed_at)
             VALUES ($1,'Failed','QA found a mismatch','BUG-17', now()) RETURNING id`,
          [itemId]
        )).rows[0].id;
        const evidenceId = (await admin.query<{ id: string }>(
          `INSERT INTO attachments(project_id,entity_type,entity_id,file_name,storage_path)
             VALUES ($1,'execution',$2,'fixture-evidence.txt','fixture://not-a-real-file') RETURNING id`,
          [project, executionId]
        )).rows[0].id;
        const observed = await links.listForUser(user, project, receiptId);
        expect(observed.links[0]).toMatchObject({
          caseStillInRun: true,
          execution: {
            id: executionId, status: "Failed", actualResultRecorded: true,
            executedAfterHandoff: true, defectKey: "BUG-17",
            evidenceFileCount: 1, evidenceAddedAfterHandoffCount: 1
          }
        });
        expect(observed.links[0].execution?.executedAt).toBeTruthy();
        expect(observed.summary).toMatchObject({
          nominatedCaseCount: 1, withSubsequentResultCount: 1,
          withLaterEvidenceMetadataCount: 1, historicalResultOnlyCount: 0
        });
        // Exercise real native SQL across an independently committed metadata change.
        // The storage response is deliberately controlled; this is not a real file check.
        const checked = await links.listForUser(user, project, receiptId, { verifyEvidenceBytes: true });
        expect(checked.links[0].execution?.evidenceBytes).toMatchObject({ checked: 1, available: 1, truncated: false });
        verify.mockImplementationOnce(async () => {
          await admin.query("UPDATE attachments SET storage_path=$2 WHERE id=$1", [evidenceId, "fixture://replacement"]);
          return { available: true, bytes: 10, byteMismatch: false };
        });
        try {
          await expect(links.listForUser(user, project, receiptId, { verifyEvidenceBytes: true }))
            .rejects.toMatchObject({ status: 409 });
        } finally {
          await admin.query("UPDATE attachments SET storage_path=$2 WHERE id=$1", [evidenceId, "fixture://not-a-real-file"]);
        }
        verify.mockImplementationOnce(async () => {
          await admin.query("UPDATE attachments SET deleted_at=now() WHERE id=$1", [evidenceId]);
          return { available: true, bytes: 10, byteMismatch: false };
        });
        try {
          await expect(links.listForUser(user, project, receiptId, { verifyEvidenceBytes: true }))
            .rejects.toMatchObject({ status: 409 });
        } finally {
          await admin.query("UPDATE attachments SET deleted_at=NULL WHERE id=$1", [evidenceId]);
        }
        const recovered = await links.listForUser(user, project, receiptId, { verifyEvidenceBytes: true });
        expect(recovered.links[0].execution?.evidenceBytes).toMatchObject({ checked: 1, available: 1 });

        // Native V182 row plus actual disposable storage: the server-owned digest
        // cannot be replaced by a same-size substitution. The real upload writer
        // is exercised separately in AUT-01; here the fixture pins known bytes.
        const digestDir = mkdtempSync(join(tmpdir(), "tesbo-graph-admission-"));
        const actualStorage = new StorageService({ storageDriver: "local", uploadDir: digestDir } as AppConfigService);
        const key = ["executions", project, executionId, randomUUID() + ".txt"].join("/");
        const known = Buffer.from("abcd"), digest = createHash("sha256").update(known).digest("hex");
        let admittedId: string | undefined;
        try {
          await actualStorage.put(key, known, "text/plain");
          admittedId = (await admin.query<{id:string}>(
            "INSERT INTO attachments(project_id,entity_type,entity_id,file_name,storage_path,file_size,automation_admission_sha256,automation_admission_principal_kind,automation_admission_user_id) VALUES ($1,'execution',$2,'known.txt',$3,$4,$5,'human_session',$6) RETURNING id",
            [project, executionId, key, known.length, digest, user])).rows[0].id;
          const actualReader = new GraphReviewRunLinks(db, makeLegacy(db), actualStorage);
          const readIntegrity = async () => {
            const result = await actualReader.listForUser(user, project, receiptId, { verifyEvidenceBytes: true });
            expect(result.links[0].execution?.status).toBe("Failed");
            expect(result.summary).toMatchObject({coverageAssertion:"none",approvalAssertion:"none"});
            return result.links[0].execution?.evidenceBytes;
          };
          expect(await readIntegrity()).toMatchObject({checked:2,available:1,byteMismatch:0,
            admissionIntegrity:{matched:1,mismatched:0,notRecorded:1}});
          // Ordinary uploads use the same execution namespace without a digest.
          // All three objects really exist: the negative control is scope, not missing bytes.
          const ordinaryKeys = [
            ["executions", project, executionId, randomUUID()+".txt"].join("/"),
            ["executions", randomUUID(), executionId, randomUUID()+".txt"].join("/"),
            ["executions", project, randomUUID(), randomUUID()+".txt"].join("/")
          ];
          const ordinaryIds: string[] = [];
          try {
            for (const objectKey of ordinaryKeys) {
              await actualStorage.put(objectKey, known, "text/plain");
              expect(await actualStorage.verify(objectKey,known.length)).toMatchObject({available:true});
              ordinaryIds.push((await admin.query<{id:string}>(
                "INSERT INTO attachments(project_id,entity_type,entity_id,file_name,storage_path,file_size) VALUES ($1,'execution',$2,'ordinary.txt',$3,$4) RETURNING id",
                [project,executionId,objectKey,known.length])).rows[0].id);
            }
            const ordinarySnapshot = async () => (await admin.query(
              "SELECT id,entity_id,storage_path,automation_admission_sha256 FROM attachments WHERE id=ANY($1::uuid[]) ORDER BY id",
              [ordinaryIds])).rows;
            const beforeOrdinary = await ordinarySnapshot();
            expect(beforeOrdinary).toHaveLength(3);
            expect(beforeOrdinary.every(row=>row.automation_admission_sha256===null)).toBe(true);
            const probe = jest.spyOn(actualStorage,"verify");
            try {
              expect(await readIntegrity()).toMatchObject({checked:5,available:2,unavailable:3,
                admissionIntegrity:{matched:1,notRecorded:4,invalidBasis:0}});
              const probed = probe.mock.calls.map(args=>args[0]);
              expect(probed).toContain(ordinaryKeys[0]);
              expect(probed).not.toContain(ordinaryKeys[1]);
              expect(probed).not.toContain(ordinaryKeys[2]);
              expect(await ordinarySnapshot()).toEqual(beforeOrdinary);
            } finally { probe.mockRestore(); }
          } finally {
            if (ordinaryIds.length) await admin.query("DELETE FROM attachments WHERE id=ANY($1::uuid[])",[ordinaryIds]);
            for (const objectKey of ordinaryKeys) await actualStorage.delete(objectKey);
          }
          // Real credential revocation during real local storage operations. The
          // spies only synchronize and count dispatches; they call the actual methods.
          const secondKey = ["executions", project, executionId, randomUUID() + ".txt"].join("/");
          const realVerify = actualStorage.verify.bind(actualStorage);
          const realCompare = actualStorage.compareStoredDigest.bind(actualStorage);
          let secondAdmittedId: string | undefined;
          const dispatchTokens = new ApiTokenService(db);
          const dispatchTokenIds: string[] = [];
          try {
            await actualStorage.put(secondKey, known, "text/plain");
            secondAdmittedId = (await admin.query<{id:string}>(
              "INSERT INTO attachments(project_id,entity_type,entity_id,file_name,storage_path,file_size,automation_admission_sha256,automation_admission_principal_kind,automation_admission_user_id) VALUES ($1,'execution',$2,'second.txt',$3,$4,$5,'human_session',$6) RETURNING id",
              [project, executionId, secondKey, known.length, digest, user])).rows[0].id;
            const retained = async () => (await admin.query(
              "SELECT * FROM attachments WHERE id=ANY($1::uuid[]) ORDER BY id", [[admittedId,secondAdmittedId]])).rows;
            const beforeDispatch = await retained();
            expect(beforeDispatch).toHaveLength(2);
            const issueRead = async () => {
              const token = await dispatchTokens.issueToken(user, project, "Graph dispatch fixture", ["read"]);
              dispatchTokenIds.push(token.id);
              return { verifyEvidenceBytes: true, apiTokenId: token.id };
            };
            const availabilityOptions = await issueRead();
            const compareSpy = jest.spyOn(actualStorage,"compareStoredDigest");
            const verifySpy = jest.spyOn(actualStorage,"verify").mockImplementation(async (...args) => {
              const result = await realVerify(...args);
              if (args[0] === key) {
                expect(result.available).toBe(true);
                expect(await dispatchTokens.revokeToken(project,availabilityOptions.apiTokenId)).toBe(true);
              }
              return result;
            });
            try {
              await expect(actualReader.listForUser(user,project,receiptId,availabilityOptions))
                .rejects.toMatchObject({status:404});
              expect(verifySpy.mock.calls.some(args=>args[0]===key)).toBe(true);
              expect(compareSpy).not.toHaveBeenCalled();
              expect(await retained()).toEqual(beforeDispatch);
            } finally {
              verifySpy.mockRestore();
              compareSpy.mockRestore();
            }
            const digestOptions = await issueRead();
            let firstReadCompleted = false;
            const digestSpy = jest.spyOn(actualStorage,"compareStoredDigest").mockImplementation(async (...args) => {
              const result = await realCompare(...args);
              if (!firstReadCompleted) {
                expect(result).toBe("matched");
                firstReadCompleted = true;
                expect(await dispatchTokens.revokeToken(project,digestOptions.apiTokenId)).toBe(true);
              }
              return result;
            });
            try {
              await expect(actualReader.listForUser(user,project,receiptId,digestOptions))
                .rejects.toMatchObject({status:404});
              expect(firstReadCompleted).toBe(true);
              expect(digestSpy).toHaveBeenCalledTimes(1);
              expect(await retained()).toEqual(beforeDispatch);
            } finally {
              digestSpy.mockRestore();
            }
            const freshOptions = await issueRead();
            const fresh = await actualReader.listForUser(user,project,receiptId,freshOptions);
            expect(fresh.links[0].execution?.evidenceBytes).toMatchObject({checked:3,available:2,
              admissionIntegrity:{matched:2,notRecorded:1}});
            expect(await retained()).toEqual(beforeDispatch);
          } finally {
            for (const tokenId of dispatchTokenIds) await dispatchTokens.revokeToken(project,tokenId);
            if (secondAdmittedId) await admin.query("DELETE FROM attachments WHERE id=$1",[secondAdmittedId]);
            await actualStorage.delete(secondKey);
          }
          await actualStorage.put(key, Buffer.from("abce"), "text/plain");
          expect(await readIntegrity()).toMatchObject({checked:2,available:1,byteMismatch:0,
            admissionIntegrity:{matched:0,mismatched:1,notRecorded:1}});
          await actualStorage.delete(key);
          expect(await readIntegrity()).toMatchObject({available:0,unavailable:2,
            admissionIntegrity:{matched:0,mismatched:0,unavailable:1,notRecorded:1}});
          expect((await admin.query("SELECT automation_admission_sha256,entity_id FROM attachments WHERE id=$1",[admittedId])).rows)
            .toEqual([{automation_admission_sha256:digest,entity_id:executionId}]);
        } finally {
          if (admittedId) await admin.query("DELETE FROM attachments WHERE id=$1",[admittedId]);
          rmSync(digestDir,{recursive:true,force:true});
        }

        // Exercise the canonical credential issuer/revoker against the same native read.
        const tokens = new ApiTokenService(db);
        const credential = await tokens.issueToken(user, project, "Graph evidence read fixture", ["read"]);
        try {
          const options = { verifyEvidenceBytes: true, apiTokenId: credential.id };
          expect((await links.listForUser(user, project, receiptId, options)).links[0].execution?.evidenceBytes)
            .toMatchObject({ checked: 1, available: 1 });
          verify.mockImplementationOnce(async () => {
            expect(await tokens.revokeToken(project, credential.id)).toBe(true);
            return { available: true, bytes: 10, byteMismatch: false };
          });
          await expect(links.listForUser(user, project, receiptId, options))
            .rejects.toMatchObject({ status: 404 });
          const before = verify.mock.calls.length;
          await expect(links.listForUser(user, project, receiptId, options))
            .rejects.toMatchObject({ status: 404 });
          expect(verify.mock.calls.length).toBe(before);
        } finally {
          await tokens.revokeToken(project, credential.id);
        }
        // The human remains entitled; credential revocation must not erase the evidence.
        expect((await links.listForUser(user, project, receiptId, { verifyEvidenceBytes: true })).links[0].execution?.evidenceBytes)
          .toMatchObject({ checked: 1, available: 1 });
        // An older native result may remain Failed but cannot be presented as
        // verification of this later human handoff. File metadata can also predate it.
        await admin.query(
          "UPDATE executions SET executed_at=now() - interval '1 day' WHERE id=$1", [executionId]
        );
        await admin.query(
          "UPDATE attachments SET created_at=now() - interval '1 day' WHERE id=$1", [evidenceId]
        );
        const historical = await links.listForUser(user, project, receiptId);
        expect(historical.links[0].execution).toMatchObject({
          status: "Failed", executedAfterHandoff: false,
          evidenceFileCount: 1, evidenceAddedAfterHandoffCount: 0
        });
        expect(historical.summary).toMatchObject({
          withSubsequentResultCount: 0, withoutSubsequentResultCount: 1,
          historicalResultOnlyCount: 1, withLaterEvidenceMetadataCount: 0
        });
        await admin.query("UPDATE attachments SET deleted_at=now() WHERE id=$1", [evidenceId]);
        const afterMetadataDelete = await links.listForUser(user, project, receiptId);
        expect(afterMetadataDelete.links[0].execution).toMatchObject({
          evidenceFileCount: 0, evidenceAddedAfterHandoffCount: 0
        });
        // Historical handoff survives soft removal from the active run but
        // does not masquerade as a currently executable case.
        await admin.query("UPDATE cycle_items SET deleted_at=now() WHERE id=$1", [itemId]);
        const removed = await links.listForUser(user, project, receiptId);
        expect(removed.links[0]).toMatchObject({ caseStillInRun: false, execution: null });
        expect(removed.summary).toMatchObject({
          nominatedCaseCount: 1, selectedCaseCount: 0, notSelectedCount: 1,
          historicalSelectionOnlyCount: 1, withSubsequentResultCount: 0,
          withLaterEvidenceMetadataCount: 0, coverageAssertion: "none"
        });
        await admin.query("UPDATE cycle_items SET deleted_at=NULL WHERE id=$1", [itemId]);
        const restoredSelection = await links.listForUser(user, project, receiptId);
        expect(restoredSelection.summary).toMatchObject({
          selectedCaseCount: 1, notSelectedCount: 0, historicalSelectionOnlyCount: 0
        });
        const persisted = await admin.query(
          "SELECT project_id, history_id::text, cycle_id, testcase_id, linked_by_user_id FROM graph_review_run_case_links WHERE history_id=$1",
          [receiptId]
        );
        expect(persisted.rows).toEqual([{
          project_id: project, history_id: receiptId,
          cycle_id: cycleId, testcase_id: caseId, linked_by_user_id: user
        }]);
        // This later Failed status belongs to the explicitly seeded native
        // execution; it must not be mistaken for an outcome created by linking.
        expect(await completedCount()).toBe(1);
        const notCandidate = randomUUID();
        await expect(links.linkForUser(user, project, receiptId, cycleId,
          { testcaseIds: [caseId, notCandidate] })).rejects.toMatchObject({ status: 409 });
        expect((await admin.query(
          "SELECT COUNT(*)::int AS n FROM graph_review_run_case_links WHERE history_id=$1",
          [receiptId]
        )).rows[0].n).toBe(1); // The mixed selection never partially committed.
        await expect(links.linkForUser(user, randomUUID(), receiptId, cycleId,
          { testcaseIds: [caseId] })).rejects.toMatchObject({ status: 404 });
        await expect(links.linkForUser(user, project, receiptId, randomUUID(),
          { testcaseIds: [caseId] })).rejects.toMatchObject({ status: 409 });
        await expect(links.linkForUser(user, project, receiptId, cycleId,
          { testcaseIds: [caseId], executionStatus: "Passed" }))
          .rejects.toMatchObject({ status: 400 });
        await admin.query("UPDATE testcases SET status='Draft' WHERE id=$1", [caseId]);
        await expect(links.linkForUser(user, project, receiptId, cycleId,
          { testcaseIds: [caseId] })).rejects.toMatchObject({ status: 409 });
        await admin.query("UPDATE testcases SET status='Approved' WHERE id=$1", [caseId]);
        await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, user]);
        try {
          await expect(links.listForUser(user, project, receiptId))
            .rejects.toMatchObject({ status: 404 });
          await expect(links.linkForUser(user, project, receiptId, cycleId,
            { testcaseIds: [caseId] })).rejects.toMatchObject({ status: 404 });
        } finally {
          await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [project,user]);
        }
      } finally {
        await admin.query("DELETE FROM graph_review_run_case_links WHERE history_id=$1", [receiptId]);
        await admin.query("DELETE FROM attachments WHERE project_id=$1 AND entity_type='execution' AND entity_id IN (SELECT e.id FROM executions e JOIN cycle_items ci ON ci.id=e.cycle_item_id WHERE ci.cycle_id=$2)", [project, cycleId]);
        await admin.query("DELETE FROM executions WHERE cycle_item_id IN (SELECT id FROM cycle_items WHERE cycle_id=$1)", [cycleId]);
        await admin.query("DELETE FROM cycle_items WHERE cycle_id=$1", [cycleId]);
        await admin.query("DELETE FROM cycles WHERE id=$1", [cycleId]);
        await admin.query("DELETE FROM graph_capture_history WHERE id=$1", [receiptId]);
        await admin.query("UPDATE testcases SET status='Draft' WHERE id=$1", [caseId]);
      }
    });

    it("refuses explicit graph-review retry after a cached human workspace switch without suppressing trusted recovery", async () => {
      const db = new DatabaseService(pool);
      const cache = new RequestCacheService({ enableRequestScopedCache: true } as AppConfigService);
      const legacy = makeLegacy(db, { requestCache: cache });
      const delivery = new GraphChangeReviewDelivery(db, legacy);
      const alternate = (await admin.query<{id:string}>(
        "INSERT INTO organizations(name,slug) VALUES ('Graph retry alternate workspace',$1) RETURNING id",
        ["graph-retry-alt-"+randomUUID()])).rows[0].id;
      await admin.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member')", [alternate,user]);
      const retryProject = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GNRQ','Graph notification retry authority') RETURNING id",
        [org])).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [retryProject,user]);
      const retryCase = (await admin.query<{id:string}>(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GNRQ-TC-1','Before notification') RETURNING id",
        [retryProject])).rows[0].id;
      let key: string | undefined;
      try {
        await store.captureForUser(user,retryProject);
        await admin.query("UPDATE testcases SET title='After notification' WHERE id=$1", [retryCase]);
        const committed = await store.captureForUser(user,retryProject);
        expect(committed.reviewReceipt).not.toBeNull();
        key = `qa_change_review:${retryProject}:${committed.id}`;
        const notices = async () => (await admin.query(
          "SELECT id::text,user_id::text,dedupe_key FROM notifications WHERE lower(dedupe_key)=$1 ORDER BY id",
          [key])).rows;
        expect(await notices()).toEqual([]);
        await cache.run(async () => {
          // Populate actual request-local ingress access while this workspace is active.
          expect((await legacy.requireProjectAccess(user,retryProject)).id).toBe(retryProject);
          await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user,alternate]);
          // A new request cannot access the old project; memberships remain in place.
          await expect(makeLegacy(db).requireProjectAccess(user,retryProject)).rejects.toMatchObject({status:404});
          const result = await delivery.deliverForUser(user,retryProject,committed.id).then(
            value => ({refused:false,value}),
            error => ({refused:[403,404].includes(error?.status),status:error?.status}));
          // Evaluate the whole logical notice population even if delivery unexpectedly resolved.
          expect({refused:result.refused,notices:await notices()}).toEqual({refused:true,notices:[]});
        });
        // A previously committed receipt may still be completed by the trusted system.
        const expected = {status:"delivered",recipientCount:1,pendingCount:0};
        expect(await delivery.recoverCommittedForSystem(retryProject,committed.id)).toEqual(expected);
        const recovered = await notices();
        expect(recovered).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user,org]);
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(expected);
        expect(await notices()).toEqual(recovered);
        // Positive control: restored explicit authority can deliver a missing notice.
        await admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(expected);
        const restored = await notices();
        expect(restored).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(expected);
        expect(await notices()).toEqual(restored);
      } finally {
        await admin.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [user,org]);
        if (key) await admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1", [retryProject]);
      }
    });

    it("rejects a stale write credential at explicit graph notification retry after real REST admission", async () => {
      const db = new DatabaseService(pool);
      const legacy = makeLegacy(db);
      const tokens = new ApiTokenService(db);
      const guard = new ApiTokenRestGuard(legacy);
      const delivery = new GraphChangeReviewDelivery(db, legacy);
      const controller = new GraphChangeReviewController(
        {} as never, {} as never, delivery, {} as never, {} as never);
      const retryProject = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GNRT','Graph retry credential authority') RETURNING id",
        [org])).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [retryProject,user]);
      const retryCase = (await admin.query<{id:string}>(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GNRT-TC-1','Before retry') RETURNING id",
        [retryProject])).rows[0].id;
      const tokenIds: string[] = [];
      let key: string | undefined;
      try {
        await store.captureForUser(user,retryProject);
        await admin.query("UPDATE testcases SET title='After retry' WHERE id=$1", [retryCase]);
        const committed = await store.captureForUser(user,retryProject);
        expect(committed.reviewReceipt).not.toBeNull();
        key = `qa_change_review:${retryProject}:${committed.id}`;
        const notices = async () => (await admin.query(
          "SELECT id::text,user_id::text,dedupe_key FROM notifications WHERE lower(dedupe_key)=$1 ORDER BY id",
          [key])).rows;
        const clear = async () => admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        const route = `/api/projects/${retryProject}/agents/zyra/changes/${committed.id}/notify`;
        const requestFor = (principal: NonNullable<Awaited<ReturnType<ApiTokenService["authenticate"]>>>) =>
          ({ userId: user, apiToken: principal, method: "POST", path: route });
        const admit = (request: ReturnType<typeof requestFor>) =>
          guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as never);
        const issue = async () => {
          const issued = await tokens.issueToken(user,retryProject,"Graph retry authority fixture",["write"]);
          tokenIds.push(issued.id);
          const principal = await tokens.authenticate(issued.token);
          if (!principal) throw Error("expected real authenticated write token");
          expect(principal).toMatchObject({ tokenId: issued.id, userId: user, projectId: retryProject, scopes: ["write"] });
          const request = requestFor(principal);
          expect(await admit(request)).toBe(true);
          return { issued, request };
        };
        // Establish legitimate token delivery before invalidating a separately admitted credential.
        const positive = await issue();
        expect(await controller.retryNotification(positive.request as never,retryProject,committed.id))
          .toEqual({ status: "delivered", recipientCount: 1, pendingCount: 0 });
        expect(await notices()).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        await clear();
        const outcomes = [];
        for (const transition of ["revoked","scope_narrowed","membership_recreated"] as const) {
          const { issued, request } = await issue();
          if (transition === "revoked") {
            expect(await tokens.revokeToken(retryProject,issued.id)).toBe(true);
          } else if (transition === "scope_narrowed") {
            await admin.query("UPDATE api_tokens SET scopes='read' WHERE id=$1", [issued.id]);
          } else {
            const before = (await admin.query("SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",
              [issued.id])).rows[0];
            expect(before.project_membership_id).toBeTruthy();
            expect(before.organization_membership_id).toBeTruthy();
            await admin.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [retryProject,user]);
            const after = (await admin.query(
              "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",
              [retryProject,user])).rows[0].id;
            expect(after).not.toBe(before.project_membership_id);
            expect((await admin.query("SELECT project_membership_id,organization_membership_id FROM api_tokens WHERE id=$1",
              [issued.id])).rows[0]).toEqual(before);
          }
          // A fresh ingress is denied, but the original request already passed the real guard.
          const fresh = await tokens.authenticate(issued.token);
          if (transition === "scope_narrowed") {
            if (!fresh) throw Error("expected narrowed credential to authenticate");
            expect(fresh.scopes).toEqual(["read"]);
            await expect(admit(requestFor(fresh))).rejects.toMatchObject({status:403});
          } else expect(fresh).toBeNull();
          expect((await legacy.requireProjectAccess(user,retryProject)).id).toBe(retryProject);
          const refused = await controller.retryNotification(request as never,retryProject,committed.id)
            .then(() => false, error => error?.status === 403);
          outcomes.push({ transition, refused, notices: await notices() });
          await clear();
        }
        const replacement = await issue();
        expect(await controller.retryNotification(replacement.request as never,retryProject,committed.id))
          .toEqual({ status: "delivered", recipientCount: 1, pendingCount: 0 });
        expect(await notices()).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        expect(outcomes).toEqual(["revoked","scope_narrowed","membership_recreated"].map(transition =>
          ({transition,refused:true,notices:[]})));

        // A stored occurrence is not sufficient when its nested receipt identity
        // contradicts the project. Keep the original representation and verify
        // both direct retry and recovery refuse before any notification effect.
        const { projectId: removedProject, ...missingProjectReceipt } = committed.reviewReceipt!;
        expect(removedProject).toBe(retryProject);
        const invalidReceipts = [missingProjectReceipt,
          ...[null, randomUUID(), retryProject.toUpperCase(), [retryProject], { id: retryProject }]
            .map(projectId => ({ ...committed.reviewReceipt!, projectId }))];
        const invalidIds: string[] = [];
        const boundedIds: string[] = [];
        try {
          for (const malformed of invalidReceipts) {
            const invalidId = (await admin.query<{id:string}>(
              `INSERT INTO graph_capture_history(project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
               SELECT project_id,contract_id,source_scope_fingerprint,revision,capture_json,$2::jsonb
                 FROM graph_capture_history WHERE id=$1 RETURNING id::text`,
              [committed.id, JSON.stringify(malformed)])).rows[0].id;
            invalidIds.push(invalidId);
            await expect(delivery.deliverForUser(user,retryProject,invalidId)).rejects.toMatchObject({status:404});
            await expect(controller.retryNotification(replacement.request as never,retryProject,invalidId)).rejects.toMatchObject({status:404});
            await expect(delivery.recoverCommittedForSystem(retryProject,invalidId)).rejects.toMatchObject({status:404});
            expect((await admin.query("SELECT review_receipt_json FROM graph_capture_history WHERE id=$1", [invalidId])).rows[0].review_receipt_json).toEqual(malformed);
          }
          const recovery = new GraphChangeReviewRecovery(db,delivery);
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:0,delivered:0,pending:0,noRecipients:0,failed:0});
          expect((await admin.query("SELECT id FROM notifications WHERE dedupe_key=ANY($1::text[])",
            [invalidIds.map(id => `qa_change_review:${retryProject}:${id}`)])).rows).toEqual([]);
          expect(await notices()).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);

          // Cycle 082: qualify eligibility BEFORE LIMIT, not merely refusal
          // after selecting a row. These are disposable copies of the native
          // representation for this scope/batch test, not new trusted captures.
          const appendCopies = async (receipt: unknown, count: number) => {
            const ids = (await admin.query<{id:string}>(
              `INSERT INTO graph_capture_history(project_id,contract_id,source_scope_fingerprint,revision,capture_json,review_receipt_json)
               SELECT project_id,contract_id,source_scope_fingerprint,revision,capture_json,$2::jsonb
                 FROM graph_capture_history CROSS JOIN generate_series(1,$3::int)
                WHERE id=$1 RETURNING id::text`,
              [committed.id, JSON.stringify(receipt), count])).rows.map(row => row.id)
              .sort((a,b) => BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0);
            boundedIds.push(...ids);
            expect(ids).toHaveLength(count);
            return ids;
          };
          const historyPopulation = async () => (await admin.query(
            "SELECT id::text,review_receipt_json FROM graph_capture_history WHERE project_id=$1 ORDER BY graph_capture_history.id",
            [retryProject])).rows;
          const notificationPopulation = async () => (await admin.query(
            "SELECT user_id::text,dedupe_key FROM notifications WHERE type='qa_change_review' AND dedupe_key LIKE $1 ORDER BY dedupe_key COLLATE \"C\",user_id",
            [`qa_change_review:${retryProject}:%`])).rows;
          const expectedNotifications = (ids: string[]) => ids
            .map(id => ({user_id:user,dedupe_key:`qa_change_review:${retryProject}:${id}`}))
            .sort((a,b) => a.dedupe_key<b.dedupe_key?-1:a.dedupe_key>b.dedupe_key?1:0);
          const filledBatch = [...invalidIds, ...await appendCopies(missingProjectReceipt, GRAPH_QA_RECOVERY_BATCH-invalidIds.length)];
          const [sentinel] = await appendCopies(committed.reviewReceipt,1);
          expect(filledBatch).toHaveLength(GRAPH_QA_RECOVERY_BATCH);
          expect(filledBatch.every(id => BigInt(id)<BigInt(sentinel))).toBe(true);
          const beforeSentinel = await historyPopulation();
          expect(beforeSentinel).toHaveLength(GRAPH_QA_RECOVERY_BATCH+3);
          const malformedPopulation = beforeSentinel.filter(row => filledBatch.includes(row.id));
          expect(malformedPopulation).toHaveLength(GRAPH_QA_RECOVERY_BATCH);
          expect(malformedPopulation.every(row => row.review_receipt_json?.projectId !== retryProject)).toBe(true);
          expect(beforeSentinel.find(row => row.id===sentinel)?.review_receipt_json).toEqual(committed.reviewReceipt);
          expect(await notificationPopulation()).toEqual(expectedNotifications([committed.id]));
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:1,delivered:1,pending:0,noRecipients:0,failed:0});
          expect(await notificationPopulation()).toEqual(expectedNotifications([committed.id,sentinel]));
          expect(await historyPopulation()).toEqual(beforeSentinel);
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:0,delivered:0,pending:0,noRecipients:0,failed:0});

          // Legitimate backlog must still respect the cap and preserve the
          // ordered remainder for the next pass, with real native notices.
          const validBacklog = await appendCopies(committed.reviewReceipt,GRAPH_QA_RECOVERY_BATCH+1);
          const beforeBacklog = await historyPopulation();
          expect(beforeBacklog).toHaveLength(beforeSentinel.length+validBacklog.length);
          expect(beforeBacklog.filter(row => validBacklog.includes(row.id))).toEqual(
            validBacklog.map(id => ({id,review_receipt_json:committed.reviewReceipt})));
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:GRAPH_QA_RECOVERY_BATCH,
            delivered:GRAPH_QA_RECOVERY_BATCH,pending:0,noRecipients:0,failed:0});
          expect(await notificationPopulation()).toEqual(expectedNotifications([committed.id,sentinel,...validBacklog.slice(0,-1)]));
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:1,delivered:1,pending:0,noRecipients:0,failed:0});
          const completeNotices = expectedNotifications([committed.id,sentinel,...validBacklog]);
          expect(await notificationPopulation()).toEqual(completeNotices);
          expect(await recovery.runOnce(retryProject)).toEqual({eligible:0,delivered:0,pending:0,noRecipients:0,failed:0});
          expect(await notificationPopulation()).toEqual(completeNotices);
          expect(await historyPopulation()).toEqual(beforeBacklog);
        } finally {
          const disposableIds = [...invalidIds,...boundedIds];
          await admin.query("DELETE FROM notifications WHERE dedupe_key=ANY($1::text[])", [disposableIds.map(id => `qa_change_review:${retryProject}:${id}`)]);
          await admin.query("DELETE FROM graph_capture_history WHERE id=ANY($1::bigint[])", [disposableIds]);
        }
      } finally {
        for (const id of tokenIds) await tokens.revokeToken(retryProject,id);
        if (key) await admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1", [retryProject]);
      }
    });

    it("preserves durable delivery and retry semantics after real SQL statement failures inside the authority transaction", async () => {
      // Deliberately fail one selected statement on the actual transaction connection.
      // No shared DDL, fake result rows, or changes to the production database service.
      let fault: "write" | "confirmation" | null = null;
      const observedSqlStates: string[] = [];
      class FaultingDeliveryDatabase extends DatabaseService {
        override transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
          return super.transaction(client => {
            const query = client.query.bind(client);
            const proxy = new Proxy(client, {
              get(target, property, receiver) {
                if (property !== "query") return Reflect.get(target, property, receiver);
                return (sql: string, params?: unknown[]) => {
                  const selected = (fault === "write" && sql.includes("INSERT INTO notifications")) ||
                    (fault === "confirmation" && sql.includes("SELECT user_id::text FROM notifications"));
                  if (!selected) return query(sql, params);
                  fault = null;
                  return query("SELECT 1 / 0").catch((error: { code: string }) => {
                    observedSqlStates.push(error.code);
                    throw error;
                  });
                };
              }
            });
            return fn(proxy);
          });
        }
      }
      const db = new FaultingDeliveryDatabase(pool);
      const delivery = new GraphChangeReviewDelivery(db, makeLegacy(db));
      const retryProject = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GNSP','Graph notification savepoint recovery') RETURNING id",
        [org])).rows[0].id;
      await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [retryProject,user]);
      const retryCase = (await admin.query<{id:string}>(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GNSP-TC-1','Before recovery') RETURNING id",
        [retryProject])).rows[0].id;
      let key: string | undefined;
      try {
        await store.captureForUser(user,retryProject);
        await admin.query("UPDATE testcases SET title='After recovery' WHERE id=$1", [retryCase]);
        const committed = await store.captureForUser(user,retryProject);
        expect(committed.reviewReceipt).not.toBeNull();
        key = `qa_change_review:${retryProject}:${committed.id}`;
        const notices = async () => (await admin.query(
          "SELECT id::text,user_id::text,dedupe_key FROM notifications WHERE lower(dedupe_key)=$1 ORDER BY id",
          [key])).rows;
        const pending = {status:"pending",recipientCount:1,pendingCount:1};
        const delivered = {status:"delivered",recipientCount:1,pendingCount:0};
        expect(await notices()).toEqual([]);
        fault = "write";
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(pending);
        expect(observedSqlStates).toEqual(["22012"]);
        expect(await notices()).toEqual([]);
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(delivered);
        expect(await notices()).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        await admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        fault = "confirmation";
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(pending);
        expect(observedSqlStates).toEqual(["22012","22012"]);
        // The successful insert must survive the later confirmation failure and commit.
        const retained = await notices();
        expect(retained).toEqual([expect.objectContaining({user_id:user,dedupe_key:key})]);
        expect(await delivery.deliverForUser(user,retryProject,committed.id)).toEqual(delivered);
        expect(await delivery.recoverCommittedForSystem(retryProject,committed.id)).toEqual(delivered);
        expect(await notices()).toEqual(retained);
      } finally {
        if (key) await admin.query("DELETE FROM notifications WHERE lower(dedupe_key)=$1", [key]);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1", [retryProject]);
      }
    });


    it("holds the system recovery project lifecycle through the native notification effect", async () => {
      const retryProject = (await admin.query<{id:string}>(
        "INSERT INTO projects(organization_id,key,name) VALUES ($1,'GNLC','Graph notification lifecycle fence') RETURNING id",
        [org])).rows[0].id;
      let key: string | undefined;
      const archiveOutcomes: string[] = [];
      let armed = false;
      const compete = async (sql: string) => {
        if (!armed || !sql.includes("INSERT INTO notifications")) return;
        armed = false;
        // Hold actual delivery immediately before dispatch, after receipt
        // selection. Exercise the lifecycle write on another DB connection.
        await admin.query("SET lock_timeout='300ms'");
        try {
          await admin.query("UPDATE projects SET archived_at=now() WHERE id=$1", [retryProject]);
          archiveOutcomes.push("archived");
        } catch (error) {
          if ((error as {code?:string}).code!=="55P03") throw error;
          archiveOutcomes.push("55P03");
        } finally {
          await admin.query("RESET lock_timeout");
        }
      };
      class LifecycleRaceDatabase extends DatabaseService {
        override async query<T extends import("pg").QueryResultRow = import("pg").QueryResultRow>(
          sql:string, params:unknown[]=[]):Promise<import("pg").QueryResult<T>> {
          await compete(sql);
          return super.query<T>(sql,params);
        }
        override transaction<T>(fn:(client:import("pg").PoolClient)=>Promise<T>):Promise<T> {
          return super.transaction(client => {
            const query=client.query.bind(client);
            const proxy=new Proxy(client,{
              get(target,property,receiver) {
                if(property!=="query") return Reflect.get(target,property,receiver);
                return async (sql:string,params?:unknown[])=>{
                  await compete(sql);
                  return query(sql,params);
                };
              }
            });
            return fn(proxy);
          });
        }
      }
      const db=new LifecycleRaceDatabase(pool);
      const delivery=new GraphChangeReviewDelivery(db,makeLegacy(db));
      try {
        await admin.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [retryProject,user]);
        const retryCase=(await admin.query<{id:string}>(
          "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'GNLC-TC-1','Before') RETURNING id",
          [retryProject])).rows[0].id;
        await store.captureForUser(user,retryProject);
        await admin.query("UPDATE testcases SET title='After' WHERE id=$1",[retryCase]);
        const committed=await store.captureForUser(user,retryProject);
        expect(committed.reviewReceipt).not.toBeNull();
        key=`qa_change_review:${retryProject}:${committed.id}`;
        const notices=async()=>(await admin.query(
          "SELECT user_id::text,dedupe_key FROM notifications WHERE type='qa_change_review' AND link_entity_id=$1 ORDER BY id",
          [retryProject])).rows;
        const history=async()=>(await admin.query(
          "SELECT id::text,review_receipt_json FROM graph_capture_history WHERE project_id=$1 ORDER BY id",
          [retryProject])).rows;
        const before=await history();
        expect(before).toHaveLength(2);
        expect(before[1]).toEqual({id:committed.id,review_receipt_json:committed.reviewReceipt});
        expect(await notices()).toEqual([]);
        expect((await admin.query("SELECT archived_at FROM projects WHERE id=$1",[retryProject])).rows)
          .toEqual([{archived_at:null}]);
        armed=true;
        expect(await delivery.recoverCommittedForSystem(retryProject,committed.id))
          .toEqual({status:"delivered",recipientCount:1,pendingCount:0});
        expect(armed).toBe(false);
        expect(archiveOutcomes).toEqual(["55P03"]);
        expect((await admin.query("SELECT archived_at FROM projects WHERE id=$1",[retryProject])).rows)
          .toEqual([{archived_at:null}]);
        expect(await notices()).toEqual([{user_id:user,dedupe_key:key}]);
        // Once delivery commits the lifecycle mutation is free to proceed.
        await admin.query("UPDATE projects SET archived_at=now() WHERE id=$1",[retryProject]);
        expect((await admin.query("SELECT archived_at FROM projects WHERE id=$1",[retryProject])).rows[0].archived_at)
          .not.toBeNull();
        await expect(delivery.recoverCommittedForSystem(retryProject,committed.id)).rejects.toMatchObject({status:404});
        expect(await notices()).toEqual([{user_id:user,dedupe_key:key}]);
        expect(await history()).toEqual(before);
      } finally {
        armed=false;
        await admin.query("RESET lock_timeout");
        await admin.query("DELETE FROM notifications WHERE type='qa_change_review' AND link_entity_id=$1",[retryProject]);
        await admin.query("DELETE FROM graph_capture_history WHERE project_id=$1",[retryProject]);
        await admin.query("DELETE FROM testcases WHERE project_id=$1",[retryProject]);
        await admin.query("DELETE FROM project_members WHERE project_id=$1",[retryProject]);
        await admin.query("DELETE FROM projects WHERE id=$1",[retryProject]);
      }
    });

    it("delivers a committed change review through native per-user notifications exactly once", async () => {
      const latest = await admin.query(
        `SELECT h.id::text AS id FROM graph_capture_history h
          WHERE h.project_id=$1 AND h.review_receipt_json IS NOT NULL
          ORDER BY h.id DESC LIMIT 1`, [project]
      );
      expect(latest.rows).toHaveLength(1);
      const historyId = latest.rows[0].id as string;
      const dedupeKey = `qa_change_review:${project}:${historyId}`;
      const svc = new GraphChangeReviewDelivery(new DatabaseService(pool), makeLegacy(new DatabaseService(pool)));
      try {
        const alias = project.toUpperCase();
        expect(alias).not.toBe(project);
        const first = await svc.deliverForUser(user, alias, historyId);
        expect(first).toEqual({ status: "delivered", recipientCount: 1, pendingCount: 0 });
        const second = await svc.deliverForUser(user, project, historyId);
        expect(second).toEqual(first);
        const persisted = await admin.query(
          `SELECT type, link_entity_type, link_entity_id, dedupe_key
             FROM notifications WHERE lower(dedupe_key)=$1 AND user_id=$2`,
          [dedupeKey, user]
        );
        expect(persisted.rows).toEqual([{
          type: "qa_change_review",
          link_entity_type: "zyra_change_review",
          link_entity_id: project,
          dedupe_key: dedupeKey
        }]);
        // A missing notification after a committed receipt is recovered
        // without a human identity or duplicate durable rows.
        await admin.query("DELETE FROM notifications WHERE dedupe_key=$1", [dedupeKey]);
        const recovery = new GraphChangeReviewRecovery(new DatabaseService(pool), svc);
        // The recovery service normally scans ALL projects. This suite shares a
        // migrated database with other parallel suites, so isolate the real
        // worker query to its own synthetic project rather than notifying
        // unrelated fixtures or assuming the global backlog has exactly one row.
        const backlog = await admin.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM graph_capture_history h
            WHERE h.project_id=$1::uuid
              AND h.review_receipt_json IS NOT NULL
              AND h.captured_at >= now() - interval '48 hours'
              AND NOT EXISTS (
                SELECT 1 FROM notifications n WHERE n.user_id=$2::uuid
                  AND n.type='qa_change_review'
                  AND n.dedupe_key=('qa_change_review:' || h.project_id::text || ':' || h.id::text)
              )`, [project, user]
        );
        const expected = backlog.rows[0].count;
        expect(expected).toBeGreaterThanOrEqual(1); // Includes the deleted target.
        const recovered = await recovery.runOnce(project);
        expect(recovered).toMatchObject({ eligible: expected, delivered: expected, pending: 0, failed: 0 });
        const repeated = await recovery.runOnce(project);
        expect(repeated).toMatchObject({ eligible: 0, delivered: 0, pending: 0, failed: 0 });
        expect(await svc.recoverCommittedForSystem(alias, historyId)).toEqual(first);
        expect((await admin.query(
          "SELECT COUNT(*)::int AS count FROM notifications WHERE lower(dedupe_key)=$1 AND user_id=$2",
          [dedupeKey, user]
        )).rows[0].count).toBe(1);

        await expect(svc.deliverForUser(user, project, "0 OR TRUE"))
          .rejects.toMatchObject({ status: 404 });
        await expect(svc.deliverForUser(user, project, "999999999999999999999"))
          .rejects.toMatchObject({ status: 404 });
        await expect(svc.deliverForUser(user, randomUUID(), historyId))
          .rejects.toMatchObject({ status: 404 });
      } finally {
        await admin.query(
          "DELETE FROM notifications WHERE type='qa_change_review' AND link_entity_type='zyra_change_review' AND lower(link_entity_id::text)=$1",
          [project]
        );
      }
    });

  }
);
