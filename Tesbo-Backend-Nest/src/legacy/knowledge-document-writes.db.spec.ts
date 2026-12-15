import type { StorageService } from "../storage/storage.service";
import { ApiTokenRestGuard } from "../auth/api-token-rest.guard";
import type { ExecutionContext } from "@nestjs/common";
import type { AuthenticatedRequest } from "../common/request.types";
import { LegacyController } from "./legacy.controller";
import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { Client, Pool, type QueryResult } from "pg";
import type { Job, JobsOptions, Queue } from "bullmq";
import { DatabaseService } from "../database/database.service";
import { ApiTokenService } from "../auth/api-token.service";
import { RUNTIME_CANDIDATE_DISCOVERY_TOOL, projectSettingsObject } from "../mcp/mcp-access";
import { IntegrationSyncProcessor } from "../integration-sync/integration-sync.processor";
import { IntegrationSyncService } from "../integration-sync/integration-sync.service";
import { IntegrationSyncDocumentBuilder } from "../integration-sync/integration-sync-document.builder";
import type { IntegrationSyncClient } from "../integration-sync/integration-sync.client";
import type { IntegrationSyncDecisions } from "../integration-sync/integration-sync-decisions";
import type { RemoteTicket, SyncRunJobPayload, SyncTicketJobPayload } from "../integration-sync/integration-sync.types";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import { RagIngestionService } from "../rag/rag-ingestion.service";
import { RagEmbeddingProcessor } from "../rag/rag-embedding.processor";
import { RagChunkingService } from "../rag/rag-chunking.service";
import type { EmbeddingJobPayload } from "../rag/rag.types";
import { summarizeDocumentChange } from "../common/text-diff.util";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";
import { RagRetrievalService } from "../rag/rag-retrieval.service";
import * as ragAiAllocation from "../rag/rag-ai-allocation";
import * as aiTrace from "../observability/ai-trace";
import { RAG_EMBEDDING_DIMENSION, RAG_EMBEDDING_JOB_NAME } from "../rag/rag.constants";
import { KNOWLEDGE_DOCUMENT_EMBEDDING_TYPE_SQL, knowledgeDocumentOrdinaryAiContextTypeSql, isKnowledgeDocumentEmbeddingType } from "./knowledge-document-revision";
import { QaSemanticNativeReader, NATIVE_SEMANTIC_READ_SQL } from "../behavior-graph/qa-semantic-native-reader";
import { TESTCASE_EDIT_REVISION_SQL, TESTCASE_APPROVAL_REVISION_SQL } from "./testcase-edit-revision";
import { RuntimeObservationNativeReader, RUNTIME_CANDIDATE_SCHEMA, NATIVE_RUNTIME_SUBJECT_SCAN_SQL } from "../behavior-graph/runtime-observation-native-reader";
import { reviewSemanticPair, recheckSemanticPair, semanticCandidateDigest } from "../behavior-graph/qa-semantic-candidate";
import { semanticReliancePlanDigest, type ReliancePlan } from "../behavior-graph/qa-semantic-reliance";

const url = process.env.DATABASE_URL ?? "";
const enabled = /\/tesbo_ci(?:\?|$)/.test(url);
const json = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
type RawQuery = (sql: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
type Hook = (sql: string, values: unknown[], result: QueryResult<Record<string, unknown>>, raw: RawQuery) => Promise<void>;

(enabled ? describe : describe.skip)("knowledge document writes — migrated PostgreSQL", () => {
  let setup: Client;
  let pool: Pool;
  let projectId: string;
  let orgId: string;
  let folderId: string;
  let documentId: string;
  let otherDocumentId: string;
  const actor = randomUUID();
  const other = randomUUID();
  const stamp = randomUUID();

  beforeAll(async () => {
    setup = new Client({ connectionString: url });
    await setup.connect();
    pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 3000 });
    await setup.query("INSERT INTO users (id, email, name) VALUES ($1,$2,'KB writer'),($3,$4,'Other KB author')", [actor, `kb-writer-${stamp}@tesbo.invalid`, other, `kb-other-${stamp}@tesbo.invalid`]);
    orgId = (await setup.query<{ id: string }>("INSERT INTO organizations (name, slug) VALUES ('KB writer CI',$1) RETURNING id", [`kb-writer-${stamp}`])).rows[0].id;
    await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')", [orgId, actor]);
    await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [actor, orgId]);
    projectId = (await setup.query<{ id: string }>("INSERT INTO projects (organization_id, key, name) VALUES ($1,'KBWRITE','KB writer CI') RETURNING id", [orgId])).rows[0].id;
    await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId, actor]);
    folderId = (await setup.query<{ id: string }>("INSERT INTO knowledge_folders (organization_id,project_id,name,is_root) VALUES ($1,$2,'Knowledge base',true) RETURNING id", [orgId, projectId])).rows[0].id;
    otherDocumentId = await seedDocument("Unselected document");
  });
  afterAll(async () => {
    // Keep these isolated synthetic records and audit provenance until the disposable service's
    // teardown. No historical cleanup or immutable-audit deletion is part of these regressions.
    await pool?.end();
    await setup?.end();
  });
  beforeEach(async () => {
    documentId = await seedDocument("Initial title");
    await setup.query("UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND user_id = $2", [projectId, actor]);
  });

  async function seedDocument(title: string, folder = folderId) {
    return (await setup.query<{ id: string }>(
      `INSERT INTO knowledge_documents (organization_id,project_id,folder_id,title,content_json,content_html,content_text,created_by,updated_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,'<p>Initial body</p>','Initial body',$6,$6) RETURNING id`,
      [orgId, projectId, folder, title, JSON.stringify(json("Initial body")), actor]
    )).rows[0].id;
  }
  async function seedVersion(id = documentId, title = "Earlier title", text = "Earlier body") {
    return (await setup.query<{ id: string }>(
      `INSERT INTO knowledge_document_versions (document_id,version_number,title,content_json,content_html,content_text,created_by)
       VALUES ($1,1,$2,$3::jsonb,$4,$5,$6) RETURNING id`, [id, title, JSON.stringify(json(text)), `<p>${text}</p>`, text, actor]
    )).rows[0].id;
  }
  const state = async () => ({
    doc: (await setup.query("SELECT * FROM knowledge_documents WHERE id = $1", [documentId])).rows[0],
    versions: (await setup.query("SELECT * FROM knowledge_document_versions WHERE document_id = $1 ORDER BY version_number", [documentId])).rows,
    other: (await setup.query("SELECT * FROM knowledge_documents WHERE id = $1", [otherDocumentId])).rows[0]
  });
  function service(dbPool = pool) {
    const svc = makeLegacy(new DatabaseService(dbPool));
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const internals = svc as unknown as { enqueueEmbedding: (...args: unknown[]) => void; notifyKnowledgeItem: (...args: unknown[]) => Promise<void> };
    const embedding = jest.spyOn(internals, "enqueueEmbedding").mockReturnValue(undefined);
    const notice = jest.spyOn(internals, "notifyKnowledgeItem").mockResolvedValue(undefined);
    return { svc, activity, embedding, notice };
  }
  it("requalifies exact and listed historical KB reads after ingress and preserves native version identity", async () => {
    const f = service();
    const versionId = await seedVersion();
    const detail = () => f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, versionId);
    const history = () => f.svc.listKnowledgeDocumentVersions(projectId, actor, documentId);
    const retained = (await state()).versions;
    const initial = await detail();
    const listed = await history();
    expect(initial).toMatchObject({ id: versionId, contentText: "Earlier body" });
    expect(listed).toMatchObject({ total: 1, list: [{ id: versionId }] });
    // The deliberately stale ingress result remains positive while current native authority changes.
    // Restore the fixture even if a negative assertion fails on the predecessor.
    try {
      await setup.query("UPDATE users SET active_organization_id = NULL WHERE id = $1", [actor]);
      await expect(detail()).rejects.toMatchObject({ status: 403 });
      await expect(history()).rejects.toMatchObject({ status: 403 });
    } finally {
      await setup.query("UPDATE users SET active_organization_id = $2 WHERE id = $1", [actor, orgId]);
    }
    expect(await detail()).toEqual(initial);
    expect(await history()).toEqual(listed);
    const empty = await seedDocument("Empty native history");
    expect(await f.svc.listKnowledgeDocumentVersions(projectId, actor, empty)).toEqual({ list: [], total: 0 });
    await expect(f.svc.getKnowledgeDocumentVersion(projectId, actor, empty, versionId)).rejects.toMatchObject({ status: 404 });
    await expect(f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, randomUUID())).rejects.toMatchObject({ status: 404 });
    try {
      await setup.query("UPDATE knowledge_documents SET is_deleted = true WHERE id = $1", [documentId]);
      await expect(detail()).rejects.toMatchObject({ status: 404 });
      await expect(history()).rejects.toMatchObject({ status: 404 });
    } finally {
      await setup.query("UPDATE knowledge_documents SET is_deleted = false WHERE id = $1", [documentId]);
    }
    expect((await state()).versions).toEqual(retained);
    expect(await detail()).toEqual(initial);
    expect(await history()).toEqual(listed);
  });

  it.each(["detail revoked", "list revoked", "detail read scope withdrawn", "list read scope withdrawn"] as const)(
    "refuses stale authenticated historical KB REST disclosure: %s",
    async (scenario) => {
      const versionId = await seedVersion();
      const tokens = new ApiTokenService(new DatabaseService(pool));
      const credential = await tokens.issueToken(actor, projectId, "KB history read fixture", ["read", "write"]);
      const ingress = await tokens.authenticate(credential.token);
      expect(ingress).toMatchObject({ tokenId: credential.id, userId: actor, projectId, scopes: ["read", "write"] });
      if (!ingress) throw new Error("Fixture authentication failed");
      const exact = scenario.startsWith("detail");
      const requestFor = (apiToken: AuthenticatedRequest["apiToken"]): AuthenticatedRequest => ({
        userId: actor, apiToken, method: "GET",
        path: `/api/projects/${projectId}/knowledge-base/documents/${documentId}/versions${exact ? "/" + versionId : ""}`
      } as unknown as AuthenticatedRequest);
      const req = requestFor(ingress);
      const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
      const run = (svc: ReturnType<typeof service>["svc"], request = req) => {
        // Exercise the actual controller transport mapping, without claiming a real HTTP request.
        // These three collaborators are not used by either history route.
        const controller = new LegacyController(svc, {} as never, {} as never, {} as never);
        return exact
          ? controller.getKnowledgeDocumentVersion(request, projectId, documentId, versionId)
          : controller.listKnowledgeDocumentVersions(request, projectId, documentId);
      };
      const f = service();
      expect(await new ApiTokenRestGuard(f.svc).canActivate(context)).toBe(true);
      const initial = await run(f.svc);
      if (exact) expect(initial).toMatchObject({ id: versionId, contentText: "Earlier body" });
      else expect(initial).toMatchObject({ total: 1, list: [{ id: versionId }] });
      const before = await state();
      const writer = new Client({ connectionString: url, statement_timeout: 3000 });
      await writer.connect();
      let changed = false;
      const observed = observedPool(async (sql, _values, result) => {
        if (changed || !sql.includes("FOR SHARE OF p,pm,om,u") || !result.rows.length) return;
        const mutation = scenario.endsWith("revoked")
          ? await writer.query("DELETE FROM api_tokens WHERE id=$1 AND project_id=$2", [credential.id, projectId])
          : await writer.query("UPDATE api_tokens SET scopes='write' WHERE id=$1 AND project_id=$2", [credential.id, projectId]);
        expect(mutation.rowCount).toBe(1);
        changed = true;
      });
      try {
        // The actual ingress identity was accepted; change only its credential after
        // the service has obtained current human authority, before historical disclosure.
        const reader = service(observed).svc;
        const outcome = await run(reader).then(value => ({ value }), (error: unknown) => ({ error }));
        expect(changed).toBe(true);
        if (scenario.endsWith("revoked")) expect(await tokens.authenticate(credential.token)).toBeNull();
        else expect(await tokens.authenticate(credential.token)).toMatchObject({ tokenId: credential.id, scopes: ["write"] });
        expect(await state()).toEqual(before);
        // The still-authorized human and a fresh read-scoped token must retain access.
        expect(await run(f.svc, requestFor(null))).toEqual(initial);
        const replacement = await tokens.issueToken(actor, projectId, "KB history successor fixture", ["read"]);
        const current = await tokens.authenticate(replacement.token);
        expect(current).toMatchObject({ tokenId: replacement.id, scopes: ["read"] });
        if (!current) throw new Error("Successor authentication failed");
        expect(await run(f.svc, requestFor(current))).toEqual(initial);
        expect(outcome).toMatchObject({ error: { status: 403 } });
      } finally {
        await observed.end();
        await writer.end();
      }
    }, 15_000
  );

  // The folder snapshot suite later reads this same project root. Keep each disclosure
  // test's attachment local to that case, including when an assertion rejects.
  async function withDisclosureFile(run: (fileId: string) => Promise<void>): Promise<void> {
    const fileId = await seedFile();
    try {
      await run(fileId);
    } finally {
      await setup.query("DELETE FROM knowledge_files WHERE id=$1 AND project_id=$2 AND organization_id=$3", [fileId, projectId, orgId]);
    }
  }

  it("refuses current document, file and historical KB readers after actual membership withdrawal and permits current membership again", () => withDisclosureFile(async fileId => {
    const reader = randomUUID();
    await setup.query("INSERT INTO users (id,email,name,active_organization_id) VALUES ($1,$2,'Historical KB reader',$3)",
      [reader, `kb-history-${reader}@tesbo.invalid`, orgId]);
    const joinOrg = () => setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'member') ON CONFLICT (organization_id,user_id) DO NOTHING", [orgId, reader]);
    const joinProject = () => setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'qa_engineer') ON CONFLICT (project_id,user_id) DO NOTHING", [projectId, reader]);
    await joinOrg();
    await joinProject();
    const f = service();
    const versionId = await seedVersion();
    const currentDocument = () => f.svc.getKnowledgeDocument(projectId, reader, documentId);
    const currentFile = () => f.svc.getKnowledgeFile(projectId, reader, fileId);
    expect(await currentDocument()).toMatchObject({ id: documentId, projectId });
    expect(await currentFile()).toMatchObject({ id: fileId, projectId });
    const detail = () => f.svc.getKnowledgeDocumentVersion(projectId, reader, documentId, versionId);
    const history = () => f.svc.listKnowledgeDocumentVersions(projectId, reader, documentId);
    const retained = await state();
    const initial = await detail();
    const listed = await history();
    expect(initial).toMatchObject({ id: versionId, contentText: "Earlier body" });
    expect(listed).toMatchObject({ total: 1, list: [{ id: versionId }] });
    expect((await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, reader])).rowCount).toBe(1);
    expect((await setup.query("SELECT id FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, reader])).rowCount).toBe(1);
    // The fixture keeps ingress positive after membership withdrawal. The read itself must refuse.
    await expect(currentDocument()).rejects.toMatchObject({ status: 403 });
    await expect(currentFile()).rejects.toMatchObject({ status: 403 });
    await expect(detail()).rejects.toMatchObject({ status: 403 });
    await expect(history()).rejects.toMatchObject({ status: 403 });
    await joinProject();
    expect(await detail()).toEqual(initial);
    expect(await history()).toEqual(listed);
    expect((await setup.query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, reader])).rowCount).toBe(1);
    // The fixture keeps ingress positive after membership withdrawal. The read itself must refuse.
    await expect(currentDocument()).rejects.toMatchObject({ status: 403 });
    await expect(currentFile()).rejects.toMatchObject({ status: 403 });
    await expect(detail()).rejects.toMatchObject({ status: 403 });
    await expect(history()).rejects.toMatchObject({ status: 403 });
    await joinOrg();
    await joinProject();
    await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [reader, orgId]);
    expect(await detail()).toEqual(initial);
    expect(await history()).toEqual(listed);
    expect(await state()).toEqual(retained);
  }));

  it.each(["document", "file"] as const)("rechecks a withdrawn token inside the current %s read", kind => withDisclosureFile(async fileId => {
    const tokens = new ApiTokenService(new DatabaseService(pool));
    const issued = await tokens.issueToken(actor, projectId, "Source disclosure fixture", ["read"]);
    const token = await tokens.authenticate(issued.token);
    if (!token) throw new Error("Fixture authentication failed");
    const req = { userId: actor, apiToken: token } as AuthenticatedRequest;
    const f = service();
    const controller = new LegacyController(f.svc, {} as never, {} as never, {} as never);
    const read = () => kind === "document" ? controller.getKnowledgeDocument(req, projectId, documentId) : controller.getKnowledgeFile(req, projectId, fileId);
    expect(await read()).toMatchObject({ id: kind === "document" ? documentId : fileId });
    jest.mocked(f.svc.requireProjectAccess).mockImplementationOnce(async () => {
      expect((await setup.query("DELETE FROM api_tokens WHERE id=$1 AND project_id=$2", [issued.id, projectId])).rowCount).toBe(1);
      return {} as never;
    });
    await expect(read()).rejects.toMatchObject({ status: 403 });
  }));

  it("withholds the prepared download when the viewer changes workspace during storage access", () => withDisclosureFile(async fileId => {
    const getAccessUrl = jest.fn(async () => {
      await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [actor]);
      return { redirectUrl: "https://storage.invalid/fixture" };
    });
    const svc = makeLegacy(new DatabaseService(pool), { storage: { exists: async () => true, getAccessUrl } as unknown as StorageService });
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({} as never);
    try {
      await expect(svc.getKnowledgeFileAccess(projectId, actor, fileId, false)).rejects.toMatchObject({ status: 403 });
      expect(getAccessUrl).toHaveBeenCalledTimes(1);
    } finally {
      await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [actor, orgId]);
    }
  }));

  it("refuses historical KB disclosure when the parent is trashed after current authority acquisition", async () => {
    const versionId = await seedVersion();
    const f = service();
    const detail = await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, versionId);
    const history = await f.svc.listKnowledgeDocumentVersions(projectId, actor, documentId);
    const retained = (await state()).versions;
    const trashWriter = new Client({ connectionString: url, statement_timeout: 3000 });
    await trashWriter.connect();
    try {
      for (const kind of ["detail", "list"] as const) {
        let committed = false;
        const observed = observedPool(async (sql, _values, result) => {
          if (committed || !sql.includes("FOR SHARE OF p,pm,om,u") || !result.rows.length) return;
          expect((await trashWriter.query("UPDATE knowledge_documents SET is_deleted=true WHERE id=$1", [documentId])).rowCount).toBe(1);
          committed = true;
        });
        try {
          const reader = service(observed).svc;
          const result = kind === "detail"
            ? reader.getKnowledgeDocumentVersion(projectId, actor, documentId, versionId)
            : reader.listKnowledgeDocumentVersions(projectId, actor, documentId);
          await expect(result).rejects.toMatchObject({ status: 404 });
          expect(committed).toBe(true);
          expect((await state()).versions).toEqual(retained);
        } finally {
          await observed.end();
          await trashWriter.query("UPDATE knowledge_documents SET is_deleted=false WHERE id=$1", [documentId]);
        }
      }
      expect(await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, versionId)).toEqual(detail);
      expect(await f.svc.listKnowledgeDocumentVersions(projectId, actor, documentId)).toEqual(history);
    } finally {
      await trashWriter.end();
    }
  });

  it("binds the native semantic case source to approval and status history separately from content", async () => {
    const f=service();
    jest.spyOn(f.svc as never,"enqueueTestcaseEmbedding" as never).mockImplementation((()=>undefined) as never);
    const principal={kind:"human_session"} as const;
    const id=(await setup.query<{id:string}>(
      "INSERT INTO testcases(project_id,external_id,title,status,created_by,updated_by) VALUES ($1,$2,'Semantic status history fixture','Draft',$3,$3) RETURNING id",
      [projectId,"SEM-"+randomUUID().replace(/-/g,"").slice(0,28),actor]
    )).rows[0].id;
    const reader=new QaSemanticNativeReader(new DatabaseService(pool),f.svc);
    const capture=()=>reader.readForHuman(projectId,actor,principal,[{kind:"test_case",id}],"method-v1","2026-11-29");
    const detail=()=>f.svc.getTestCaseForUser(actor,projectId,id);
    const before=await detail();
    expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    await f.svc.approveTestCaseForUser(actor,projectId,id,{
      expectedRevision:before.editRevision,expectedApprovalRevision:before.approvalRevision
    },principal);
    const committed=await detail();
    expect(committed).toMatchObject({status:"Approved",approvalCurrent:true});
    const receipts=async()=>(await setup.query("SELECT * FROM testcase_approval_receipts WHERE testcase_id=$1 ORDER BY id",[id])).rows;
    const initialReceipts=await receipts();
    expect(initialReceipts).toHaveLength(1);
    const first=await capture();
    if(first.status!=="available")throw Error("initial native case source unavailable");
    expect(first.sourceWitnesses).toEqual([{kind:"test_case",sourceId:first.view.sources[0].id,
      sourceRevision:first.view.sources[0].version,testcaseId:id,semanticRevision:committed.approvalRevision,
      approvalReceiptId:initialReceipts[0].id,approvalReceiptCount:"1",statusEpoch:"1"}]);
    // Operational timestamp-only updates do not create a semantic occurrence.
    await setup.query("UPDATE testcases SET updated_at=clock_timestamp() WHERE id=$1",[id]);
    expect(await capture()).toEqual(first);
    // Inject a same-content status cycle in the disposable database to isolate
    // the semantic read boundary. This is NOT a claim that the public approval
    // lifecycle permits restoration without a new attributable decision.
    await setup.query("UPDATE testcases SET status='Draft' WHERE id=$1",[id]);
    expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    await setup.query("UPDATE testcases SET status='Approved' WHERE id=$1",[id]);
    const restored=await detail();
    expect(restored).toMatchObject({status:"Approved",approvalCurrent:true,approvalRevision:committed.approvalRevision});
    expect(await receipts()).toEqual(initialReceipts);
    const next=await capture();
    if(next.status!=="available")throw Error("restored native case source unavailable");
    expect(next.view.basis.scopeFingerprint).toBe(first.view.basis.scopeFingerprint);
    expect(next.view.basis.revision).not.toBe(first.view.basis.revision);
    expect(next.view.sources).toHaveLength(1);
    expect(next.view.sources[0]).toMatchObject({id:first.view.sources[0].id,text:first.view.sources[0].text});
    expect(next.view.sources[0].version).not.toBe(first.view.sources[0].version);
    expect(next.sourceWitnesses).toEqual([{...first.sourceWitnesses[0],sourceRevision:next.view.sources[0].version,statusEpoch:"3"}]);
    const histories=(await setup.query("SELECT snapshot->>'status' AS status FROM testcase_versions WHERE testcase_id=$1 ORDER BY version",[id])).rows;
    expect(histories.map(h=>h.status)).toEqual(["Draft","Approved","Draft"]);
  });
  async function createReviewedSemanticDocument(svc:ReturnType<typeof service>["svc"], kind:"policy"|"user_manual"|"architecture", text:string) {
    const principal={kind:"human_session"} as const;
    const metadata={schemaVersion:"tesbo-governed-document/1",audience:"internal",
      subtype:kind==="policy"?"policy":kind==="architecture"?"architecture_constraint":"manual",
      confidentiality:kind==="architecture"?"internal":"restricted",distribution:kind==="architecture"?"internal":"withheld",
      sourceAuthority:{kind:"internal",label:"Fixture owner",reference:null},
      effectivity:{from:"2026-01-01",to:"2026-12-31"},enforcementRefs:[]};
    const id=(await setup.query<{id:string}>(
      `INSERT INTO knowledge_documents (organization_id,project_id,folder_id,title,document_type,status,content_json,
         content_html,content_text,governed_metadata,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,'draft',$6::jsonb,$7,$8,$9::jsonb,$10,$10) RETURNING id`,
      [orgId,projectId,folderId,"Semantic fixture "+kind,kind,JSON.stringify(json(text)),"<p>"+text+"</p>",text,JSON.stringify(metadata),actor]
    )).rows[0].id;
    const draft=await svc.getKnowledgeDocument(projectId,actor,id);
    const submitted=await svc.submitKnowledgeDocument(projectId,actor,id,{
      expectedRevision:draft.editRevision,submissionKey:randomUUID()
    },principal);
    await svc.approveGovernedKnowledgeDocument(projectId,actor,id,{versionId:submitted.id},principal);
    return id;
  }

  it("distinguishes native semantic source payload capacity from an unavailable selected source", async () => {
    const f=service();
    const principal={kind:"human_session"} as const;
    const reader=new QaSemanticNativeReader(new DatabaseService(pool),f.svc);
    // The same native human submission/approval writer is used for all controls.
    // ASCII makes the relationship between text characters and SQL byte limits exact.
    const small=await createReviewedSemanticDocument(f.svc,"policy","A reviewer checks the record.");
    const medium=await createReviewedSemanticDocument(f.svc,"policy","a".repeat(105000));
    const large=await createReviewedSemanticDocument(f.svc,"policy","b".repeat(150000));
    const ids=[small,medium,large];
    const nativeState=async()=>(await setup.query<{
      id:string; status:string; version_id:string; text_chars:number; payload_bytes:number;
    }>(`SELECT d.id::text AS id,d.status,d.reviewed_version_id::text AS version_id,
       char_length(d.content_text)::int AS text_chars,
       (octet_length(COALESCE(d.content_text,''))+octet_length(COALESCE(d.content_html,''))+
        octet_length(COALESCE(d.content_json::text,''))+octet_length(d.governed_metadata::text))::int AS payload_bytes
       FROM knowledge_documents d WHERE d.id=ANY($1::uuid[]) ORDER BY d.id`,[ids])).rows;
    const before=await nativeState();
    expect(before).toHaveLength(3);
    for(const record of before){
      expect(record.status).toBe("approved");
      expect(record.version_id).toBeTruthy();
    }
    const mediumRow=before.find(r=>r.id===medium)!;
    const largeRow=before.find(r=>r.id===large)!;
    expect(mediumRow.text_chars).toBe(105000);
    expect(mediumRow.payload_bytes).toBeLessThanOrEqual(400000);
    expect(largeRow.text_chars).toBe(150000);
    expect(largeRow.payload_bytes).toBeGreaterThan(400000);
    const read=(id:string,kind:"policy"|"user_manual"="policy")=>
      reader.readForHuman(projectId,actor,principal,[{kind,id}],"method-v1","2026-11-29");
    const unavailable={status:"unavailable",reason:"selection_unavailable"};
    const capacity={status:"unavailable",reason:"source_budget_exceeded"};
    const baseline=await read(small);
    expect(baseline).toMatchObject({status:"available",purpose:"local_human_review_only",
      view:{sources:[{kind:"policy",text:"A reviewer checks the record."}]}});
    expect(await read(randomUUID())).toEqual(unavailable);
    expect(await read(small,"user_manual")).toEqual(unavailable);
    expect(await read(large,"user_manual")).toEqual(unavailable);
    await expect(reader.readForHuman(projectId,actor,{kind:"api_token"},[{kind:"policy",id:large}],
      "method-v1","2026-11-29")).rejects.toMatchObject({status:403});
    // Existing application-level cap is the positive classification control.
    expect(await read(medium)).toEqual(capacity);
    // The SQL-side cap must remain bounded without masquerading as a missing source.
    expect(await read(large)).toEqual(capacity);
    const mix=(items:Array<{kind:"policy"|"user_manual";id:string}>,date="2026-11-29")=>
      reader.readForHuman(projectId,actor,principal,items,"method-v1",date);
    expect(await mix([{kind:"policy",id:large},{kind:"policy",id:small}])).toEqual(capacity);
    for(const over of [medium,large]){
      expect(await mix([{kind:"policy",id:over},{kind:"user_manual",id:small}])).toEqual(unavailable);
      expect(await mix([{kind:"user_manual",id:small},{kind:"policy",id:over}])).toEqual(unavailable);
      expect(await mix([{kind:"policy",id:over},{kind:"policy",id:randomUUID()}])).toEqual(unavailable);
      expect(await mix([{kind:"policy",id:over}],"2027-01-01")).toEqual(unavailable);
    }
    expect(await read(small)).toEqual(baseline);
    expect(await nativeState()).toEqual(before);
    expect(f.embedding).not.toHaveBeenCalled();
  });

  it("bounds aggregate native semantic payloads without returning a partial selected view", async () => {
    const f=service(), principal={kind:"human_session"} as const;
    const reader=new QaSemanticNativeReader(new DatabaseService(pool),f.svc);
    // Three-byte UTF-8 characters keep each source below the per-source byte and
    // character limits while crossing the aggregate SQL limit before MAX_VIEW.
    const body="\u0800".repeat(30000), ids:string[]=[];
    for(let i=0;i<6;i++)ids.push(await createReviewedSemanticDocument(f.svc,"policy",body));
    const state=async()=>(await setup.query<{
      id:string; status:string; version_id:string; chars:number; bytes:number; lower_bound:number;
    }>(`SELECT id::text AS id,status,reviewed_version_id::text AS version_id,
        char_length(content_text)::int AS chars,
        (octet_length(content_text)+octet_length(content_html)+octet_length(content_json::text)
          +octet_length(governed_metadata::text))::int AS bytes,
        (2*octet_length(content_text)+octet_length(content_html)+octet_length(content_json::text)
          +octet_length(governed_metadata::text))::int AS lower_bound
      FROM knowledge_documents WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id`,[projectId,ids])).rows;
    const before=await state();
    expect(before).toHaveLength(6);
    for(const row of before){
      expect(row.status).toBe("approved");
      expect(row.version_id).toBeTruthy();
      expect(row.chars).toBe(30000);
      expect(row.bytes).toBeLessThanOrEqual(400000);
    }
    const five=ids.slice(0,5);
    const lowerBound=(selected:string[])=>before.filter(row=>selected.includes(row.id))
      .reduce((sum,row)=>sum+row.lower_bound,0);
    expect(lowerBound(five)).toBeLessThan(2000000);
    expect(lowerBound(ids)).toBeGreaterThan(2000000);
    const selection=(selected:string[])=>selected.map(id=>({kind:"policy" as const,id}));
    const read=(selected:Array<{kind:"policy"|"user_manual";id:string}>,date="2026-11-29")=>
      reader.readForHuman(projectId,actor,principal,selected,"method-v1",date);
    const baseline=await read(selection(five));
    if(baseline.status!=="available")throw Error("Five bounded approved sources not readable");
    expect(baseline.sourceWitnesses).toHaveLength(5);
    expect(baseline.sourceWitnesses.map(w=>w.kind==="knowledge_document"?w.documentId:null).sort()).toEqual([...five].sort());
    expect(baseline.view.sources).toHaveLength(5);
    expect(baseline.view.sources.every(s=>s.text===body)).toBe(true);
    const capacity={status:"unavailable",reason:"source_budget_exceeded"};
    const unavailable={status:"unavailable",reason:"selection_unavailable"};
    expect(await read(selection(ids))).toEqual(capacity);
    // Observe the actual SQL transfer boundary on the disposable fixture.
    const sqlRows=(await setup.query(NATIVE_SEMANTIC_READ_SQL,[projectId,actor,ids,[]])).rows;
    expect(sqlRows).toHaveLength(1);
    expect(sqlRows[0]).toMatchObject({budget_exceeded:true,documents:[],cases:[]});
    // Reuse the existing runtime subject EXPLAIN diagnostic convention. Record
    // actual default-planner work for both sides of this transfer boundary,
    // without logging SQL filters, source content or fixture identities.
    type SemanticPlanNode=Record<string,unknown> & { Plans?:SemanticPlanNode[] };
    const nodesOf=(node:SemanticPlanNode):SemanticPlanNode[]=>[node,...(node.Plans??[]).flatMap(nodesOf)];
    for(const probe of [{name:"within-budget",selected:five},{name:"over-budget",selected:ids}]){
      const explained=await setup.query<{ "QUERY PLAN":Array<{
        Plan:SemanticPlanNode; "Planning Time"?:number; "Execution Time"?:number;
      }> }>("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+NATIVE_SEMANTIC_READ_SQL,
        [projectId,actor,probe.selected,[]]);
      expect(explained.rows).toHaveLength(1);
      const report=explained.rows[0]["QUERY PLAN"][0], root=report.Plan;
      // Both eligible and refused selections return one envelope; the prior
      // real reads establish the content and capacity disposition separately.
      expect(root["Actual Rows"]).toBe(1);
      console.info("native semantic selection query plan",JSON.stringify({
        probe:probe.name,selectedCount:probe.selected.length,
        planningMs:report["Planning Time"],executionMs:report["Execution Time"],
        totalCost:root["Total Cost"],sharedHitBlocks:root["Shared Hit Blocks"],
        sharedReadBlocks:root["Shared Read Blocks"],tempReadBlocks:root["Temp Read Blocks"],
        tempWrittenBlocks:root["Temp Written Blocks"],
        access:nodesOf(root).filter(n=>n["Relation Name"]||n["Index Name"]||n["Subplan Name"]).map(n=>({
          node:n["Node Type"],relation:n["Relation Name"],index:n["Index Name"],
          subplan:n["Subplan Name"],rows:n["Actual Rows"],loops:n["Actual Loops"],
          removedByFilter:n["Rows Removed by Filter"],
          removedByRecheck:n["Rows Removed by Index Recheck"]
        }))
      }));
    }
    const missing={kind:"policy" as const,id:randomUUID()};
    const wrongKind={kind:"user_manual" as const,id:ids[5]};
    expect(await read([...selection(five),missing])).toEqual(unavailable);
    expect(await read([...selection(five.slice(0,4)),wrongKind])).toEqual(unavailable);
    expect(await read(selection(five),"2027-01-01")).toEqual(unavailable);
    // Mixed over-budget eligibility precedence is not yet owner-settled. Enforce
    // the common safety contract, not either disputed classification policy.
    for(const result of [
      await read([...selection(ids),missing]),
      await read([...selection(five),wrongKind]),
      await read(selection(ids),"2027-01-01")
    ]){
      expect([capacity,unavailable]).toContainEqual(result);
    }
    expect(await read(selection(five))).toEqual(baseline);
    expect(await state()).toEqual(before);
    expect(f.embedding).not.toHaveBeenCalled();
  });

  it("reads exact human-approved native policy/manual selection and invalidates reliance after a real edit or membership change", async () => {
    const f=service();
    const principal={kind:"human_session"} as const;
    const policyText="Reviewers must not approve their own change.";
    const manualText="Reviewers must approve their own change.";
    const createReviewed=(kind:"policy"|"user_manual"|"architecture",text:string)=>
      createReviewedSemanticDocument(f.svc,kind,text);
    const policyId=await createReviewed("policy",policyText);
    const manualId=await createReviewed("user_manual",manualText);
    const selected=[{kind:"policy" as const,id:policyId},{kind:"user_manual" as const,id:manualId}];
    const reader=new QaSemanticNativeReader(new DatabaseService(pool),f.svc);
    const capture=()=>reader.readForHuman(projectId,actor,principal,selected,"method-v1","2026-11-29");
    const first=await capture();
    if(first.status!=="available")throw Error("approved native source selection unavailable");
    const a=first.view.sources.find(s=>s.kind==="policy")!, b=first.view.sources.find(s=>s.kind==="user_manual")!;
    expect(a.text).toBe(policyText);
    expect(b.text).toBe(manualText);
    const claim=(s:typeof a,effect:"required"|"forbidden")=>({sourceId:s.id,version:s.version,start:0,end:s.text.length,quote:s.text,
      actor:"reviewer",action:"approve",target:"own-change",condition:"ordinary-review",effect,
      rationale:"Opposing proposed effects",counterexample:"An authorized exception could change the condition."});
    const result=reviewSemanticPair(first.view,first.view.basis,claim(a,"forbidden"),claim(b,"required"));
    expect(result).toMatchObject({status:"candidate_only",kind:"possible_guidance_conflict",authorityAssertion:"none",
      coverageAssertion:"none",executionAssertion:"none"});
    const nominationClaims=[claim(a,"forbidden"),claim(b,"required")];
    const nominate=(claims=nominationClaims,basis=first.view.basis)=>
      reader.nominateForHuman(projectId,actor,principal,selected,"method-v1","2026-11-29",basis,claims);
    const nominated=await nominate();
    // Independently read native immutable review and predecessor locators, not
    // a reconstructed opaque semantic digest or mutable working copy.
    const nativeWitnesses=(await setup.query(
      `SELECT d.id::text AS "documentId",v.id::text AS "approvedVersionId",
        s.id::text AS "submittedVersionId",v.snapshot_metadata->>'contentDigest' AS "contentDigest"
        FROM knowledge_documents d JOIN knowledge_document_versions v ON v.id=d.reviewed_version_id AND v.document_id=d.id
        JOIN knowledge_document_versions s ON s.id::text=v.snapshot_metadata->>'sourceVersionId' AND s.document_id=d.id
        WHERE d.id=ANY($1::uuid[])`,[[policyId,manualId]])).rows;
    expect(nativeWitnesses).toHaveLength(2);
    expect(first.sourceWitnesses).toEqual(first.view.sources.map(source=>{
      const documentId=source.kind==="policy"?policyId:manualId;
      return {kind:"knowledge_document",sourceId:source.id,sourceRevision:source.version,
        ...nativeWitnesses.find(w=>w.documentId===documentId)};
    }));
    expect(nominated).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      sourceWitnesses:first.sourceWitnesses,
      nomination:{status:"evaluated",basis:first.view.basis,claimCount:2,pairsEvaluated:1,candidates:[result],
        pairDispositions:[{leftClaimIndex:0,rightClaimIndex:1,status:"candidate_only",candidateIndex:0}],
        nonComparablePairs:0,unresolvedPairs:{sharedOrigin:0,conditions:0},coverageAssertion:"none",
        executionAssertion:"none",authorityAssertion:"none"}});
    expect(nominated).not.toHaveProperty("view");
    // An exact quote is necessary, but differing proposed conditions remain unresolved.
    expect(await nominate([nominationClaims[0],{...nominationClaims[1],condition:"emergency"}])).toMatchObject({
      status:"available",nomination:{status:"evaluated",pairsEvaluated:1,candidates:[],
        unresolvedPairs:{sharedOrigin:0,conditions:1},authorityAssertion:"none"}});
    // Invalid late claims must not leak a previously computed candidate.
    const fabricated=await nominate([...nominationClaims,{...nominationClaims[1],quote:"Invented quotation"}]);
    expect(fabricated).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      nomination:{status:"unavailable",reason:"invalid_claim"}});
    expect(JSON.stringify(fabricated)).not.toContain(policyText);
    // Explicit interpretation hypotheses are not arbitrary source metadata.
    // Unsupported semantics must not disappear before a candidate is returned.
    const unsupportedClaimFields = [
      {polarity:"negated"},
      {counterevidence:["Unresolved contradictory source"]},
      {authority:"approved"},
      {typedRule:{modality:"defeasible"}}
    ];
    for (const patch of unsupportedClaimFields) {
      const extended={...nominationClaims[1],...patch};
      expect(await nominate([nominationClaims[0],extended])).toEqual({
        status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
        nomination:{status:"unavailable",reason:"invalid_claim"}});
    }
    // The unsupported claim is otherwise valid and distinct from the first two.
    // A late malformed hypothesis must invalidate the entire selected inventory.
    const lateExtended={...nominationClaims[1],condition:"emergency",polarity:"negated"};
    expect(await nominate([...nominationClaims,lateExtended])).toEqual({
      status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      nomination:{status:"unavailable",reason:"invalid_claim"}});
    expect(await nominate()).toEqual(nominated);
    expect(await nominate(nominationClaims,{...first.view.basis,revision:"stale-capture"})).toMatchObject({
      status:"available",nomination:{status:"unavailable",reason:"stale_basis"}});
    await expect(reader.nominateForHuman(projectId,actor,{kind:"api_token"},selected,"method-v1","2026-11-29",
      first.view.basis,nominationClaims)).rejects.toMatchObject({status:403});
    const priorDigest=semanticCandidateDigest(result);
    if(result.status!=="candidate_only"||!priorDigest)throw Error("candidate receipt unavailable");
    const direct={id:"native-candidate",kind:"direct" as const,revision:priorDigest};
    const plan:ReliancePlan={basis:first.view.basis,inventory:"complete",nodes:[direct,
      {id:"dependent",kind:"derived",revision:"d".repeat(64),ruleRevision:"fixture-rule",alternatives:[[{id:direct.id,revision:direct.revision}]]}]};
    const planDigest=semanticReliancePlanDigest(plan);
    const assess=()=>reader.assessForHuman(projectId,actor,principal,selected,"method-v1","2026-11-29",
      plan,planDigest,[{nodeId:direct.id,candidate:result}]);
    const assessed=await assess();
    expect(assessed).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:direct.id,state:"candidate_basis_current"},{id:"dependent",state:"unavailable",
        ruleBasis:{ruleRevision:"fixture-rule",state:"unavailable",reason:"rule_admission_missing"}}],
      authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}});
    expect(assessed).toMatchObject({assessment:{dependencyFrontier:{
      scope:"evaluated_plan_only",externalConsumerCompleteness:"unknown",currentWithoutKnownIssueCount:1,
      affected:[{id:"dependent",state:"unavailable",causes:[{kind:"rule_admission",
        basis:{ruleRevision:"fixture-rule",state:"unavailable",reason:"rule_admission_missing"}}]}]
    }}});
    expect(assessed).not.toHaveProperty("view");
    expect(JSON.stringify(assessed)).not.toContain(policyText);
    // The authenticated plan binds the inner candidate digest, not arbitrary
    // receipt-wrapper semantics. Refuse unsupported assertions rather than
    // silently qualifying a different interpretation of the submitted receipt.
    const validReceipt={nodeId:direct.id,candidate:result};
    const assessReceipts=(receipts:typeof validReceipt[])=>
      reader.assessForHuman(projectId,actor,principal,selected,"method-v1","2026-11-29",
        plan,planDigest,receipts);
    expect(await assessReceipts([{candidate:result,nodeId:direct.id}])).toEqual(assessed);
    for(const extra of [
      {counterevidence:[{id:"unresolved-counterevidence",revision:"e".repeat(64)}]},
      {authority:"approved"},
      {sourceScope:{projectId:randomUUID()}},
      {ruleAdmission:{state:"admitted",ruleRevision:"fixture-rule"}},
      {receiptDigest:priorDigest}
    ]){
      const extended={...validReceipt,...extra};
      const rejected=await assessReceipts([extended]);
      expect(rejected).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
        assessment:{status:"unavailable",reason:"invalid_observations"}});
      expect(JSON.stringify(rejected)).not.toContain(policyText);
      expect(JSON.stringify(rejected)).not.toContain(manualText);
    }
    expect(await assessReceipts([validReceipt])).toEqual(assessed);
    // All three native entrances select current identities, not historical
    // versions. An unsupported constraint must refuse the whole selection,
    // including an otherwise eligible first source, without a partial result.
    for(const extra of [{version:a.version}, {versionId:randomUUID()}, {projectId:randomUUID()}]){
      const invalid=[selected[0],{...selected[1],...extra}];
      await expect(reader.readForHuman(projectId,actor,principal,invalid,"method-v1","2026-11-29"))
        .rejects.toMatchObject({status:400});
      await expect(reader.nominateForHuman(projectId,actor,principal,invalid,"method-v1","2026-11-29",
        first.view.basis,nominationClaims)).rejects.toMatchObject({status:400});
      await expect(reader.assessForHuman(projectId,actor,principal,invalid,"method-v1","2026-11-29",
        plan,planDigest,[{nodeId:direct.id,candidate:result}])).rejects.toMatchObject({status:400});
    }
    const reorderedSelection=selected.map(s=>({id:s.id,kind:s.kind})).reverse();
    expect(await reader.readForHuman(projectId,actor,principal,reorderedSelection,"method-v1","2026-11-29")).toEqual(first);
    expect(await nominate()).toEqual(nominated);
    expect(await assess()).toEqual(assessed);
    const reread=await capture();
    if(reread.status!=="available")throw Error("repeat source selection unavailable");
    expect(recheckSemanticPair(reread.view,result,priorDigest)).toEqual(result);
    await expect(reader.readForHuman(projectId,actor,{kind:"api_token"},selected,"method-v1","2026-11-29"))
      .rejects.toMatchObject({status:403});
    expect(await reader.readForHuman(projectId,actor,principal,selected,"method-v1","2027-01-01"))
      .toEqual({status:"unavailable",reason:"selection_unavailable"});
    // Native approval must refer to the earlier exact submitted version. Inject
    // impossible producer output only in the disposable migrated DB fixture.
    const originalApproval=(await setup.query(
      "SELECT v.* FROM knowledge_documents d JOIN knowledge_document_versions v ON v.id=d.reviewed_version_id WHERE d.id=$1",[manualId])).rows[0];
    const originalSubmission=(await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",
      [originalApproval.snapshot_metadata.sourceVersionId])).rows[0];
    const insertVersion=async(source:typeof originalApproval,kind:"submitted"|"approved",metadata:Record<string,unknown>,
      overrides:{text?:string;order?:number;documentId?:string}={})=>(await setup.query<{id:string}>(
      `INSERT INTO knowledge_document_versions(document_id,version_number,title,content_json,content_html,content_text,created_by,
          snapshot_kind,snapshot_metadata,changed_summary,changed_fields)
        SELECT $1,COALESCE($2::integer,MAX(version_number)+1),$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,'Synthetic lineage control','[]'::jsonb
        FROM knowledge_document_versions WHERE document_id=$1 RETURNING id`,
      [overrides.documentId??manualId,overrides.order??null,source.title,JSON.stringify(source.content_json),source.content_html,
        overrides.text??source.content_text,actor,kind,JSON.stringify(metadata)])).rows[0].id;
    const untouched=await reader.readForHuman(projectId,actor,principal,[selected[0]],"method-v1","2026-11-29");
    try {
      const variants:Array<{metadata:Record<string,unknown>;text?:string}>=[
        {metadata:originalSubmission.snapshot_metadata,text:"Different submitted body with copied digest"},
        {metadata:{...originalSubmission.snapshot_metadata,contentDigest:"0".repeat(64)}},
        {metadata:{...originalSubmission.snapshot_metadata,projectId:randomUUID()}},
        {metadata:{...originalSubmission.snapshot_metadata,documentType:"policy"}},
        {metadata:{...originalSubmission.snapshot_metadata,authority:"governed_document_review"}},
        {metadata:{...originalSubmission.snapshot_metadata,actorId:randomUUID()}},
        {metadata:{...originalSubmission.snapshot_metadata,actorId:undefined}},
        {metadata:{...originalSubmission.snapshot_metadata,actorKind:"api_token"}},
        {metadata:{...originalSubmission.snapshot_metadata,actorKind:undefined}},
        // Keep the claimed digest and body intact while substituting captured metadata.
        {metadata:{...originalSubmission.snapshot_metadata,folderId:randomUUID()}},
        {metadata:{...originalSubmission.snapshot_metadata,sourceProvider:undefined}},
        {metadata:{...originalSubmission.snapshot_metadata,sourceExternalId:"unrelated-source"}},
        {metadata:{...originalSubmission.snapshot_metadata,governedMetadata:{
          ...originalSubmission.snapshot_metadata.governedMetadata,extraClaim:"not in native content"}}}
      ];
      for(const variant of variants){
        const substituted=await insertVersion(originalSubmission,"submitted",variant.metadata,{text:variant.text});
        const forged=await insertVersion(originalApproval,"approved",{...originalApproval.snapshot_metadata,sourceVersionId:substituted});
        await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,forged]);
        expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await assess()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await reader.readForHuman(projectId,actor,principal,[selected[0]],"method-v1","2026-11-29")).toEqual(untouched);
      }
      // The approved snapshot's own captured context is an independent boundary.
      // Preserve an exact, latest submission for each negative control so an
      // earlier supersession cannot cause an accidental pass.
      for(const patch of [{folderId:randomUUID()},{sourceProvider:undefined},
          {sourceExternalId:"unrelated-source"},{governedMetadata:{
            ...originalApproval.snapshot_metadata.governedMetadata,extraClaim:"not in native content"}}]){
        const exact=await insertVersion(originalSubmission,"submitted",originalSubmission.snapshot_metadata);
        const substituted=await insertVersion(originalApproval,"approved",{
          ...originalApproval.snapshot_metadata,...patch,sourceVersionId:exact});
        await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,substituted]);
        expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await assess()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await reader.readForHuman(projectId,actor,principal,[selected[0]],"method-v1","2026-11-29")).toEqual(untouched);
      }
      // Legacy generic submission can record unknown principal; its human
      // approval is still required and this does not authenticate the submitter.
      const legacy=await insertVersion(originalSubmission,"submitted",{
        ...originalSubmission.snapshot_metadata,actorKind:"unknown"});
      const legacyDecision=await insertVersion(originalApproval,"approved",{
        ...originalApproval.snapshot_metadata,sourceVersionId:legacy});
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,legacyDecision]);
      expect(await capture()).toMatchObject({status:"available",purpose:"local_human_review_only"});
      expect(await reader.readForHuman(projectId,actor,principal,[selected[0]],"method-v1","2026-11-29")).toEqual(untouched);
      // Two identical, otherwise valid submissions are distinct occurrences.
      const superseded=await insertVersion(originalSubmission,"submitted",originalSubmission.snapshot_metadata);
      const latest=await insertVersion(originalSubmission,"submitted",originalSubmission.snapshot_metadata);
      const staleDecision=await insertVersion(originalApproval,"approved",{
        ...originalApproval.snapshot_metadata,sourceVersionId:superseded});
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,staleDecision]);
      expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
      expect(await assess()).toEqual({status:"unavailable",reason:"selection_unavailable"});
      // A legitimate adjacent decision using the exact latest predecessor
      // remains eligible. A different decision ID must change its view revision.
      const latestDecision=await insertVersion(originalApproval,"approved",{
        ...originalApproval.snapshot_metadata,sourceVersionId:latest});
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,latestDecision]);
      const latestView=await capture();
      if(latestView.status!=="available")throw Error("latest exact submitted predecessor unavailable");
      expect(latestView.view.basis.revision).not.toBe(first.view.basis.revision);
      expect(await assess()).toMatchObject({assessment:{dependencyFrontier:{
        scope:"evaluated_plan_only",externalConsumerCompleteness:"unknown",currentWithoutKnownIssueCount:0,
        affected:[{id:"native-candidate",state:"requalification_required",
          causes:[{kind:"direct_observation",state:"requalification_required"}]},
          {id:"dependent",state:"requalification_required",causes:[
            {kind:"rule_admission",basis:{reason:"rule_admission_missing"}},
            {kind:"affected_dependency",alternativeIndex:0,premise:{id:direct.id,revision:direct.revision},
              state:"requalification_required"}]}]
      }}});
      expect(await nominate()).toMatchObject({status:"available",nomination:{status:"unavailable",reason:"stale_basis"}});
      expect(await reader.readForHuman(projectId,actor,principal,[selected[0]],"method-v1","2026-11-29")).toEqual(untouched);
      const max=(await setup.query("SELECT MAX(version_number)::int AS n FROM knowledge_document_versions WHERE document_id=$1",[manualId])).rows[0].n;
      const later=await insertVersion(originalSubmission,"submitted",originalSubmission.snapshot_metadata,{order:max+2});
      const earlier=await insertVersion(originalApproval,"approved",{...originalApproval.snapshot_metadata,sourceVersionId:later},{order:max+1});
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,earlier]);
      expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    } finally {
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[manualId,originalApproval.id]);
    }
    expect(await capture()).toEqual(first);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[originalSubmission.id])).rows).toEqual([originalSubmission]);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[originalApproval.id])).rows).toEqual([originalApproval]);
    // The architecture pilot is a separately selected descriptive source, not a
    // requirement, runtime effect, or an automatic expansion of the policy/manual read.
    const architectureId=await createReviewed("architecture","The design permits reviewers to approve their own change.");
    const architectureSelection=[{kind:"policy" as const,id:policyId},{kind:"architecture" as const,id:architectureId}];
    const architectureCapture=()=>reader.readForHuman(projectId,actor,principal,architectureSelection,"method-v1","2026-11-29");
    const architectureView=await architectureCapture();
    if(architectureView.status!=="available")throw Error("approved architecture source unavailable");
    const design=architectureView.view.sources.find(s=>s.kind==="architecture")!;
    const policy=architectureView.view.sources.find(s=>s.kind==="policy")!;
    expect(design.text).toBe("The design permits reviewers to approve their own change.");
    const designConflict=reviewSemanticPair(architectureView.view,architectureView.view.basis,claim(policy,"forbidden"),claim(design,"required"));
    expect(designConflict).toMatchObject({status:"candidate_only",kind:"possible_interpretation_conflict",
      authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"});
    const designNomination=await reader.nominateForHuman(projectId,actor,principal,architectureSelection,
      "method-v1","2026-11-29",architectureView.view.basis,[claim(policy,"forbidden"),claim(design,"required")]);
    expect(designNomination).toMatchObject({status:"available",nomination:{status:"evaluated",
      candidates:[designConflict],authorityAssertion:"none",executionAssertion:"none",coverageAssertion:"none"}});
    const designDigest=semanticCandidateDigest(designConflict);
    if(designConflict.status!=="candidate_only"||!designDigest)throw Error("architecture candidate unavailable");
    const designPlan:ReliancePlan={basis:architectureView.view.basis,inventory:"complete",
      nodes:[{kind:"direct",id:"design-candidate",revision:designDigest}]};
    const assessDesign=()=>reader.assessForHuman(projectId,actor,principal,architectureSelection,"method-v1","2026-11-29",
      designPlan,semanticReliancePlanDigest(designPlan),[{nodeId:"design-candidate",candidate:designConflict}]);
    expect(await assessDesign()).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:"design-candidate",state:"candidate_basis_current"}],authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}});
    await expect(reader.readForHuman(projectId,actor,{kind:"api_token"},architectureSelection,"method-v1","2026-11-29"))
      .rejects.toMatchObject({status:403});
    const priorArchitecture=(await setup.query("SELECT v.* FROM knowledge_documents d JOIN knowledge_document_versions v ON v.id=d.reviewed_version_id WHERE d.id=$1",[architectureId])).rows;
    expect(priorArchitecture).toHaveLength(1);
    const architectureSubmission=(await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",
      [priorArchitecture[0].snapshot_metadata.sourceVersionId])).rows[0];
    try {
      for(const patch of [{actorKind:"unknown"},{actorKind:"api_token"},{actorId:randomUUID()}]){
        const bad=await insertVersion(architectureSubmission,"submitted",{
          ...architectureSubmission.snapshot_metadata,...patch},{documentId:architectureId});
        const decision=await insertVersion(priorArchitecture[0],"approved",{
          ...priorArchitecture[0].snapshot_metadata,sourceVersionId:bad},{documentId:architectureId});
        await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[architectureId,decision]);
        expect(await architectureCapture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await assessDesign()).toEqual({status:"unavailable",reason:"selection_unavailable"});
        expect(await capture()).toEqual(first);
      }
    } finally {
      await setup.query("UPDATE knowledge_documents SET reviewed_version_id=$2 WHERE id=$1",[architectureId,priorArchitecture[0].id]);
    }
    expect(await architectureCapture()).toEqual(architectureView);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[architectureSubmission.id])).rows).toEqual([architectureSubmission]);
    // Independently change the wider selected evidence frontier while preserving
    // both exact candidate premises. A native edit is not a current approved
    // source; a later legitimate approval changes the broader capture, not the
    // pair. Neither absence of a source nor a matching quote proves no counterevidence.
    const frontierSelection=[...selected,{kind:"architecture" as const,id:architectureId}];
    const frontierCapture=()=>reader.readForHuman(projectId,actor,principal,frontierSelection,"method-v1","2026-11-29");
    const frontierBefore=await frontierCapture();
    if(frontierBefore.status!=="available")throw Error("complete three-source frontier unavailable");
    expect(frontierBefore.view.sources).toHaveLength(3);
    const pairSources=(view:typeof first.view)=>view.sources.filter(s=>s.kind!=="architecture");
    expect(pairSources(frontierBefore.view)).toEqual(first.view.sources);
    const frontierCandidate=reviewSemanticPair(frontierBefore.view,frontierBefore.view.basis,nominationClaims[0],nominationClaims[1]);
    const frontierDigest=semanticCandidateDigest(frontierCandidate);
    if(frontierCandidate.status!=="candidate_only"||!frontierDigest)throw Error("frontier candidate unavailable");
    const frontierNode={kind:"direct" as const,id:"frontier-candidate",revision:frontierDigest};
    const frontierPlan:ReliancePlan={basis:frontierBefore.view.basis,inventory:"complete",nodes:[frontierNode]};
    // Fixture digests characterize the internal read-only assessment, not an authenticated receipt store.
    const frontierPlanDigest=semanticReliancePlanDigest(frontierPlan);
    const assessFrontier=()=>reader.assessForHuman(projectId,actor,principal,frontierSelection,"method-v1","2026-11-29",
      frontierPlan,frontierPlanDigest,[{nodeId:frontierNode.id,candidate:frontierCandidate}]);
    const nominateFrontier=(basis:typeof first.view.basis)=>reader.nominateForHuman(projectId,actor,principal,
      frontierSelection,"method-v1","2026-11-29",basis,nominationClaims);
    expect(await assessFrontier()).toMatchObject({status:"available",assessment:{status:"evaluated",
      directBasis:[{id:frontierNode.id,revision:frontierDigest,state:"candidate_basis_current",reason:"exact_capture_current"}]}});
    expect(await nominateFrontier(frontierBefore.view.basis)).toMatchObject({status:"available",nomination:{
      status:"evaluated",candidates:[frontierCandidate],authorityAssertion:"none"}});
    const newConstraint="Emergency review requires an independent approver; ordinary review may have other conditions.";
    const priorDetail=await f.svc.getKnowledgeDocument(projectId,actor,architectureId);
    await f.svc.updateKnowledgeDocument(projectId,actor,architectureId,{expectedRevision:priorDetail.editRevision,
      contentJson:json(newConstraint),contentHtml:"<p>"+newConstraint+"</p>",contentText:newConstraint},principal);
    const draftConstraint=await f.svc.getKnowledgeDocument(projectId,actor,architectureId);
    expect(draftConstraint).toMatchObject({status:"draft",reviewedVersionId:null});
    expect(await frontierCapture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await assessFrontier()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await nominateFrontier(frontierBefore.view.basis)).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await capture()).toEqual(first);
    const newSubmission=await f.svc.submitKnowledgeDocument(projectId,actor,architectureId,{
      expectedRevision:draftConstraint.editRevision,submissionKey:randomUUID()},principal);
    await f.svc.approveGovernedKnowledgeDocument(projectId,actor,architectureId,{versionId:newSubmission.id},principal);
    const frontierAfter=await frontierCapture();
    if(frontierAfter.status!=="available")throw Error("reapproved frontier unavailable");
    expect(frontierAfter.view.sources).toHaveLength(3);
    expect(pairSources(frontierAfter.view)).toEqual(pairSources(frontierBefore.view));
    expect(frontierAfter.view.sources.find(s=>s.kind==="architecture")).toMatchObject({id:design.id,text:newConstraint});
    expect(frontierAfter.view.sources.find(s=>s.kind==="architecture")!.version).not.toBe(design.version);
    expect(frontierAfter.view.basis.scopeFingerprint).toBe(frontierBefore.view.basis.scopeFingerprint);
    expect(frontierAfter.view.basis.revision).not.toBe(frontierBefore.view.basis.revision);
    const witnessBefore=frontierBefore.sourceWitnesses.find(w=>w.kind==="knowledge_document"&&w.documentId===architectureId);
    const witnessAfter=frontierAfter.sourceWitnesses.find(w=>w.kind==="knowledge_document"&&w.documentId===architectureId);
    expect(witnessBefore).toMatchObject({approvedVersionId:priorArchitecture[0].id,submittedVersionId:architectureSubmission.id});
    expect(witnessAfter).toMatchObject({submittedVersionId:newSubmission.id,
      sourceRevision:frontierAfter.view.sources.find(s=>s.kind==="architecture")!.version});
    expect(witnessAfter).not.toEqual(witnessBefore);
    expect(frontierAfter.sourceWitnesses.filter(w=>w.sourceId!==design.id))
      .toEqual(frontierBefore.sourceWitnesses.filter(w=>w.sourceId!==design.id));
    const staleFrontier=await assessFrontier();
    expect(staleFrontier).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:frontierNode.id,state:"requalification_required"}],
      directBasis:[{id:frontierNode.id,revision:frontierDigest,state:"requalification_required",reason:"broader_capture_changed"}],
      authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}});
    expect(JSON.stringify(staleFrontier)).not.toContain(newConstraint);
    expect(JSON.stringify(staleFrontier)).not.toContain(policyText);
    expect(await nominateFrontier(frontierBefore.view.basis)).toEqual({status:"available",purpose:"local_human_review_only",
      asOfDate:"2026-11-29",nomination:{status:"unavailable",reason:"stale_basis"}});
    expect(await nominateFrontier(frontierAfter.view.basis)).toMatchObject({status:"available",nomination:{
      status:"evaluated",basis:frontierAfter.view.basis,candidates:[{kind:"possible_guidance_conflict",
        basis:frontierAfter.view.basis,authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}]}});
    expect(await capture()).toEqual(first);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[priorArchitecture[0].id])).rows).toEqual(priorArchitecture);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[architectureSubmission.id])).rows).toEqual([architectureSubmission]);
    // Mixed inventory: a real candidate must survive both an unresolved condition
    // and an unrelated lexical lookalike. The interpretations are supplied hypotheses,
    // not an assertion that native text extraction or semantic truth was established.
    const lookalikeText="Reviewers must approve their own change to personal notification preferences.";
    const lookalikeId=await createReviewed("architecture",lookalikeText);
    const mixedSelection=[...frontierSelection,{kind:"architecture" as const,id:lookalikeId}];
    const mixed=await reader.readForHuman(projectId,actor,principal,mixedSelection,"method-v1","2026-11-29");
    if(mixed.status!=="available")throw Error("mixed native source inventory unavailable");
    expect(mixed.view.sources).toHaveLength(4);
    const emergency=mixed.view.sources.find(s=>s.id===design.id)!;
    const lookalike=mixed.view.sources.find(s=>s.id===JSON.stringify(["architecture",lookalikeId]))!;
    expect(emergency.text).toBe(newConstraint);
    expect(lookalike.text).toBe(lookalikeText);
    const mixedClaims=[...nominationClaims,{...claim(emergency,"forbidden"),condition:"emergency-review"},
      {...claim(lookalike,"required"),target:"own-notification-preference-change"}];
    const mixedIds=[policyId,manualId,architectureId,lookalikeId];
    const mixedState=async()=>({
      documents:(await setup.query("SELECT * FROM knowledge_documents WHERE id=ANY($1::uuid[]) ORDER BY id",[mixedIds])).rows,
      versions:(await setup.query("SELECT * FROM knowledge_document_versions WHERE document_id=ANY($1::uuid[]) ORDER BY document_id,version_number",[mixedIds])).rows
    });
    const beforeMixed=await mixedState();
    const mixedCandidate=reviewSemanticPair(mixed.view,mixed.view.basis,nominationClaims[0],nominationClaims[1]);
    expect(mixedCandidate).toMatchObject({status:"candidate_only",kind:"possible_guidance_conflict"});
    expect(await reader.nominateForHuman(projectId,actor,principal,mixedSelection,"method-v1","2026-11-29",
      mixed.view.basis,mixedClaims)).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
        sourceWitnesses:mixed.sourceWitnesses,
        nomination:{status:"evaluated",basis:mixed.view.basis,claimCount:4,pairsEvaluated:6,
          candidates:[mixedCandidate],pairDispositions:[
            {leftClaimIndex:0,rightClaimIndex:1,status:"candidate_only",candidateIndex:0},
            {leftClaimIndex:0,rightClaimIndex:2,status:"unavailable",reason:"unresolved_conditions"},
            {leftClaimIndex:0,rightClaimIndex:3,status:"no_comparable_pair",reason:"different_proposed_subject"},
            {leftClaimIndex:1,rightClaimIndex:2,status:"unavailable",reason:"unresolved_conditions"},
            {leftClaimIndex:1,rightClaimIndex:3,status:"no_comparable_pair",reason:"different_proposed_subject"},
            {leftClaimIndex:2,rightClaimIndex:3,status:"no_comparable_pair",reason:"different_proposed_subject"}],
          nonComparablePairs:3,unresolvedPairs:{sharedOrigin:0,conditions:2},
          authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}});
    expect(await mixedState()).toEqual(beforeMixed);
    expect(await capture()).toEqual(first);
    await setup.query("UPDATE knowledge_documents SET content_text=content_text || ' A new constraint applies.' WHERE id=$1",[architectureId]);
    expect(await architectureCapture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await assessDesign()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[priorArchitecture[0].id])).rows).toEqual(priorArchitecture);
    expect(await capture()).toEqual(first);
    // Separate stale scope from stale content. Previously the membership
    // negative followed a source edit, so a missing selection could mask
    // accidental reuse of the old membership generation.
    const assertStaleNomination=async(result:Awaited<ReturnType<typeof nominate>>,date="2026-11-29")=>{
      expect(result).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:date,
        nomination:{status:"unavailable",reason:"stale_basis"}});
      expect(JSON.stringify(result)).not.toContain(policyText);
      expect(JSON.stringify(result)).not.toContain(manualText);
    };
    // Reordering an identical selection is legitimate; a different selection,
    // effective date or method cannot replay the same earlier review basis.
    expect(await reader.nominateForHuman(projectId,actor,principal,[...selected].reverse(),
      "method-v1","2026-11-29",first.view.basis,nominationClaims)).toEqual(nominated);
    await assertStaleNomination(await reader.nominateForHuman(projectId,actor,principal,[selected[0]],
      "method-v1","2026-11-29",first.view.basis,nominationClaims));
    await assertStaleNomination(await reader.nominateForHuman(projectId,actor,principal,selected,
      "method-v2","2026-11-29",first.view.basis,nominationClaims));
    await assertStaleNomination(await reader.nominateForHuman(projectId,actor,principal,selected,
      "method-v1","2026-11-30",first.view.basis,nominationClaims),"2026-11-30");
    const oldMembership=(await setup.query<{id:string}>(
      "SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,actor])).rows[0].id;
    await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,actor]);
    try {
      await expect(nominate()).rejects.toMatchObject({status:403});
    } finally {
      const newMembership=(await setup.query<{id:string}>(
        "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",
        [projectId,actor])).rows[0].id;
      expect(newMembership).not.toBe(oldMembership);
    }
    const successor=await capture();
    if(successor.status!=="available")throw Error("current successor source selection unavailable");
    expect(successor.view.sources).toEqual(first.view.sources);
    expect(successor.sourceWitnesses).toEqual(first.sourceWitnesses);
    expect(successor.view.basis.revision).toBe(first.view.basis.revision);
    expect(successor.view.basis.scopeFingerprint).not.toBe(first.view.basis.scopeFingerprint);
    await assertStaleNomination(await nominate());
    expect(await assess()).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"unavailable",reason:"invalid_observations"}});
    expect(await nominate(nominationClaims,successor.view.basis)).toMatchObject({status:"available",
      nomination:{status:"evaluated",basis:successor.view.basis,claimCount:2,pairsEvaluated:1,
        candidates:[{kind:"possible_guidance_conflict",basis:successor.view.basis,
          authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}]}});
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[originalApproval.id])).rows)
      .toEqual([originalApproval]);
    // Assurance handoff: isolate a different authorized principal and the
    // organization membership generation without changing source or project membership.
    const secondHuman=randomUUID();
    await setup.query("INSERT INTO users(id,email,name,active_organization_id) VALUES ($1,$2,'Semantic second reviewer',$3)",
      [secondHuman,`semantic-reviewer-${secondHuman}@tesbo.invalid`,orgId]);
    const joinSecondOrg=async()=>(await setup.query<{id:string}>(
      "INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member') RETURNING id",
      [orgId,secondHuman])).rows[0].id;
    const secondOrgGeneration=await joinSecondOrg();
    const secondProjectGeneration=(await setup.query<{id:string}>(
      "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner') RETURNING id",
      [projectId,secondHuman])).rows[0].id;
    const secondProjectMembership=async()=>(await setup.query<{id:string}>(
      "SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,secondHuman])).rows;
    const captureSecond=()=>reader.readForHuman(projectId,secondHuman,principal,selected,"method-v1","2026-11-29");
    const nominateSecond=(basis:typeof first.view.basis)=>reader.nominateForHuman(projectId,secondHuman,principal,selected,
      "method-v1","2026-11-29",basis,nominationClaims);
    const second=await captureSecond();
    if(second.status!=="available")throw Error("second authorized reviewer source selection unavailable");
    expect(second.view.sources).toEqual(successor.view.sources);
    expect(second.view.basis.revision).toBe(successor.view.basis.revision);
    expect(second.view.basis.scopeFingerprint).not.toBe(successor.view.basis.scopeFingerprint);
    await assertStaleNomination(await nominateSecond(successor.view.basis));
    await assertStaleNomination(await nominate(nominationClaims,second.view.basis));
    const secondCandidate=reviewSemanticPair(second.view,second.view.basis,nominationClaims[0],nominationClaims[1]);
    const secondDigest=semanticCandidateDigest(secondCandidate);
    if(secondCandidate.status!=="candidate_only"||!secondDigest)throw Error("second reviewer candidate unavailable");
    expect(await nominateSecond(second.view.basis)).toMatchObject({status:"available",
      nomination:{status:"evaluated",basis:second.view.basis,candidates:[secondCandidate],authorityAssertion:"none"}});
    const secondPlan:ReliancePlan={basis:second.view.basis,inventory:"complete",
      nodes:[{kind:"direct",id:"second-reviewer-candidate",revision:secondDigest}]};
    const assessSecond=(userId=secondHuman)=>reader.assessForHuman(projectId,userId,principal,selected,
      "method-v1","2026-11-29",secondPlan,semanticReliancePlanDigest(secondPlan),
      [{nodeId:"second-reviewer-candidate",candidate:secondCandidate}]);
    const secondAssessment=await assessSecond();
    expect(secondAssessment).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:"second-reviewer-candidate",state:"candidate_basis_current"}],authorityAssertion:"none"}});
    const invalidSecondAssessment={status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"unavailable",reason:"invalid_observations"}};
    expect(await assessSecond(actor)).toEqual(invalidSecondAssessment);
    // Current authority must survive a real wait, not just be checked at
    // method entry. Hold the live user row in an independently named session
    // while both read-only operations attempt to reuse the formerly valid basis.
    const readApplication="semantic-read-"+randomUUID().slice(0,8);
    const readPool=new Pool({connectionString:url,max:2,connectionTimeoutMillis:3000,
      application_name:readApplication,statement_timeout:12000,lock_timeout:10000});
    const withdrawal=new Client({connectionString:url,application_name:readApplication+"-holder",
      connectionTimeoutMillis:3000,statement_timeout:12000,lock_timeout:10000});
    const waitingReader=new QaSemanticNativeReader(new DatabaseService(readPool),f.svc);
    const sourceState=async()=>({
      documents:(await setup.query("SELECT * FROM knowledge_documents WHERE id=ANY($1::uuid[]) ORDER BY id",
        [[policyId,manualId]])).rows,
      versions:(await setup.query("SELECT * FROM knowledge_document_versions WHERE document_id=ANY($1::uuid[]) ORDER BY document_id,version_number",
        [[policyId,manualId]])).rows
    });
    const retainedBeforeWait=await sourceState();
    let withdrawalConnected=false,withdrawalLocked=false,settledReads=0;
    const observeRead=(operation:Promise<unknown>)=>operation.then(
      value=>({kind:"returned" as const,value}),error=>({kind:"denied" as const,error}))
      .finally(()=>{settledReads++;});
    let pendingReads:Array<ReturnType<typeof observeRead>>=[];
    try {
      await withdrawal.connect();withdrawalConnected=true;
      const blocker=(await withdrawal.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await withdrawal.query("BEGIN");withdrawalLocked=true;
      expect((await withdrawal.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",
        [secondHuman])).rowCount).toBe(1);
      pendingReads=[
        observeRead(waitingReader.nominateForHuman(projectId,secondHuman,principal,selected,
          "method-v1","2026-11-29",second.view.basis,nominationClaims)),
        observeRead(waitingReader.assessForHuman(projectId,secondHuman,principal,selected,
          "method-v1","2026-11-29",secondPlan,semanticReliancePlanDigest(secondPlan),
          [{nodeId:"second-reviewer-candidate",candidate:secondCandidate}]))
      ];
      const deadline=Date.now()+5000;
      let blocked:Array<{pid:number}>=[];
      while(Date.now()<deadline){
        blocked=(await setup.query<{pid:number}>(
          `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$2
            AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`,[blocker,readApplication])).rows;
        if(blocked.length===2||settledReads!==0)break;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(settledReads).toBe(0);
      expect(new Set(blocked.map(row=>row.pid)).size).toBe(2);
      expect(await sourceState()).toEqual(retainedBeforeWait);
      await withdrawal.query("COMMIT");withdrawalLocked=false;
      const refused=await Promise.all(pendingReads);
      expect(refused).toHaveLength(2);
      for(const outcome of refused){
        expect(outcome).toMatchObject({kind:"denied",error:{status:403}});
        expect(outcome).not.toHaveProperty("value");
      }
      expect(await sourceState()).toEqual(retainedBeforeWait);
    } finally {
      if(withdrawalConnected&&withdrawalLocked)await withdrawal.query("ROLLBACK").catch(()=>undefined);
      await Promise.allSettled(pendingReads);
      if(withdrawalConnected)await withdrawal.end();
      await readPool.end();
      await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[secondHuman,orgId]);
    }
    expect(await captureSecond()).toEqual(second);
    expect(await assessSecond()).toEqual(secondAssessment);
    expect(await nominateSecond(second.view.basis)).toMatchObject({status:"available",
      nomination:{status:"evaluated",basis:second.view.basis,candidates:[secondCandidate],authorityAssertion:"none"}});
    expect(await sourceState()).toEqual(retainedBeforeWait);
    try {
      expect((await setup.query("UPDATE users SET active_organization_id=NULL WHERE id=$1",[secondHuman])).rowCount).toBe(1);
      await expect(nominateSecond(second.view.basis)).rejects.toMatchObject({status:403});
      await expect(assessSecond()).rejects.toMatchObject({status:403});
    } finally {
      await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[secondHuman,orgId]);
    }
    expect(await captureSecond()).toEqual(second);
    expect(await assessSecond()).toEqual(secondAssessment);
    expect((await setup.query("DELETE FROM organization_members WHERE id=$1",[secondOrgGeneration])).rowCount).toBe(1);
    try {
      expect(await secondProjectMembership()).toEqual([{id:secondProjectGeneration}]);
      await expect(nominateSecond(second.view.basis)).rejects.toMatchObject({status:403});
      await expect(assessSecond()).rejects.toMatchObject({status:403});
    } finally {
      const restoredOrgGeneration=await joinSecondOrg();
      expect(restoredOrgGeneration).not.toBe(secondOrgGeneration);
    }
    expect(await secondProjectMembership()).toEqual([{id:secondProjectGeneration}]);
    const restoredSecond=await captureSecond();
    if(restoredSecond.status!=="available")throw Error("restored organization reviewer selection unavailable");
    expect(restoredSecond.view.sources).toEqual(second.view.sources);
    expect(restoredSecond.view.basis.revision).toBe(second.view.basis.revision);
    expect(restoredSecond.view.basis.scopeFingerprint).not.toBe(second.view.basis.scopeFingerprint);
    await assertStaleNomination(await nominateSecond(second.view.basis));
    expect(await assessSecond()).toEqual(invalidSecondAssessment);
    expect(await nominateSecond(restoredSecond.view.basis)).toMatchObject({status:"available",
      nomination:{status:"evaluated",basis:restoredSecond.view.basis,
        candidates:[{kind:"possible_guidance_conflict",basis:restoredSecond.view.basis,authorityAssertion:"none"}]}});
    expect(await capture()).toEqual(successor);
    expect((await setup.query("SELECT * FROM knowledge_document_versions WHERE id=$1",[originalApproval.id])).rows)
      .toEqual([originalApproval]);
    const beforeEdit=(await setup.query("SELECT reviewed_version_id FROM knowledge_documents WHERE id=$1",[manualId])).rows[0];
    expect(beforeEdit.reviewed_version_id).not.toBeNull();
    await setup.query("UPDATE knowledge_documents SET content_text=content_text || ' An exception applies.' WHERE id=$1",[manualId]);
    const edited=(await setup.query("SELECT status,reviewed_version_id FROM knowledge_documents WHERE id=$1",[manualId])).rows[0];
    expect(edited).toEqual({status:"draft",reviewed_version_id:null});
    expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await assess()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(await nominate()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[projectId,actor]);
    try {
      await expect(capture()).rejects.toMatchObject({status:403});
      await expect(assess()).rejects.toMatchObject({status:403});
      await expect(nominate()).rejects.toMatchObject({status:403});
    } finally {
      await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",[projectId,actor]);
    }
    expect(await capture()).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(f.embedding).not.toHaveBeenCalled();
  });

  it("requires active workspace authority at native testcase approval and exact receipt replay", async () => {
    const svc = makeLegacy(new DatabaseService(pool));
    // Deliberately simulate ingress access already cached before a workspace switch.
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: projectId } as never);
    const enqueue = jest.spyOn(svc as never, "enqueueTestcaseEmbedding" as never)
      .mockImplementation((() => undefined) as never);
    const principal = { kind: "human_session" } as const;
    const id = (await setup.query<{id:string}>(
      "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,$2,'Native semantic case authority') RETURNING id",
      [projectId,"SEM-"+randomUUID().replace(/-/g,"").slice(0,28)]
    )).rows[0].id;
    const revisions = (await setup.query(
      `SELECT ${TESTCASE_EDIT_REVISION_SQL} AS edit_revision, ${TESTCASE_APPROVAL_REVISION_SQL} AS semantic_revision
         FROM testcases WHERE id=$1`, [id]
    )).rows[0];
    const payload = {expectedRevision:revisions.edit_revision,expectedApprovalRevision:revisions.semantic_revision};
    const approve = () => svc.approveTestCaseForUser(actor,projectId,id,payload,principal);
    const state = async () => ({
      testcase:(await setup.query("SELECT * FROM testcases WHERE id=$1",[id])).rows[0],
      receipts:(await setup.query("SELECT * FROM testcase_approval_receipts WHERE testcase_id=$1 ORDER BY id",[id])).rows,
      audit:(await setup.query("SELECT * FROM audit_logs WHERE project_id=$1 AND entity_id=$2 AND action='testcase_approved' ORDER BY id",[projectId,id])).rows
    });
    const alternateOrg = (await setup.query<{id:string}>(
      "INSERT INTO organizations(name,slug) VALUES ('Semantic alternate workspace',$1) RETURNING id",
      ["semantic-alt-"+randomUUID()]
    )).rows[0].id;
    await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[alternateOrg,actor]);
    const switchWorkspace = (workspace:string) => setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1",[actor,workspace]);
    const original = await state();
    try {
      await switchWorkspace(alternateOrg);
      await expect(approve()).rejects.toMatchObject({status:403});
      expect(await state()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();
      await switchWorkspace(orgId);
      const accepted = await approve();
      expect(accepted.testcase).toMatchObject({id,status:"Approved"});
      const committed = await state();
      expect(committed.receipts).toHaveLength(1);
      expect(committed.audit).toHaveLength(1);
      const reader = new QaSemanticNativeReader(new DatabaseService(pool),svc);
      const capture = () => reader.readForHuman(projectId,actor,principal,[{kind:"test_case",id}],"method-v1","2026-11-29");
      expect(await capture()).toMatchObject({status:"available",purpose:"local_human_review_only"});
      await switchWorkspace(alternateOrg);
      await expect(approve()).rejects.toMatchObject({status:403});
      await expect(capture()).rejects.toMatchObject({status:403});
      expect(await state()).toEqual(committed);
      await switchWorkspace(orgId);
      expect((await approve()).receipt).toEqual(accepted.receipt);
      expect(await state()).toEqual(committed);
    } finally {
      await switchWorkspace(orgId);
    }
  });

  it("serializes workspace switching and native semantic approval at the actual PostgreSQL authority boundary", async () => {
    // Distinct named sessions let us identify the exact waiter and blocker, not
    // infer serialization from elapsed time or from an arbitrary busy connection.
    const suffix = randomUUID().slice(0, 8);
    const approvalApplication = "semantic-approval-" + suffix;
    const switchApplication = "semantic-switch-" + suffix;
    const approvalPool = new Pool({ connectionString:url, max:1, connectionTimeoutMillis:3000,
      application_name:approvalApplication, statement_timeout:12000, lock_timeout:10000 });
    const holder = new Client({ connectionString:url, application_name:"semantic-holder-"+suffix,
      connectionTimeoutMillis:3000, statement_timeout:12000, lock_timeout:10000 });
    const switcher = new Client({ connectionString:url, application_name:switchApplication,
      connectionTimeoutMillis:3000, statement_timeout:12000, lock_timeout:10000 });
    const svc = makeLegacy(new DatabaseService(approvalPool));
    jest.spyOn(svc,"requireProjectAccess").mockResolvedValue({id:projectId} as never);
    const enqueue = jest.spyOn(svc as never,"enqueueTestcaseEmbedding" as never)
      .mockImplementation((() => undefined) as never);
    const principal = {kind:"human_session"} as const;
    const id = (await setup.query<{id:string}>(
      "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,$2,'Native approval lock-order fixture') RETURNING id",
      [projectId,"SEM-"+randomUUID().replace(/-/g,"").slice(0,28)]
    )).rows[0].id;
    const revisions = (await setup.query(
      `SELECT ${TESTCASE_EDIT_REVISION_SQL} AS edit_revision, ${TESTCASE_APPROVAL_REVISION_SQL} AS semantic_revision
         FROM testcases WHERE id=$1`,[id])).rows[0];
    const payload = {expectedRevision:revisions.edit_revision,expectedApprovalRevision:revisions.semantic_revision};
    const approve = () => svc.approveTestCaseForUser(actor,projectId,id,payload,principal);
    const state = async () => ({
      testcase:(await setup.query("SELECT * FROM testcases WHERE id=$1",[id])).rows[0],
      receipts:(await setup.query("SELECT * FROM testcase_approval_receipts WHERE testcase_id=$1 ORDER BY id",[id])).rows,
      audit:(await setup.query("SELECT * FROM audit_logs WHERE project_id=$1 AND entity_id=$2 AND action='testcase_approved' ORDER BY id",[projectId,id])).rows
    });
    const alternateOrg = (await setup.query<{id:string}>(
      "INSERT INTO organizations(name,slug) VALUES ('Semantic lock-order workspace',$1) RETURNING id",
      ["semantic-race-"+randomUUID()])).rows[0].id;
    await setup.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'owner')",[alternateOrg,actor]);
    const switchSql = "UPDATE users SET active_organization_id=$2 WHERE id=$1";
    const original = await state();
    let holderConnected=false, switchConnected=false, holderLocked=false;
    let approvalSettled=false, switchSettled=false;
    const startApproval = () => {
      approvalSettled=false;
      return approve().then(value=>({kind:"accepted" as const,value}),
        (error:unknown)=>({kind:"denied" as const,error})).finally(()=>{approvalSettled=true;});
    };
    let pendingApproval:ReturnType<typeof startApproval>|undefined;
    let pendingSwitch:Promise<unknown>|undefined;
    // Returning 'settled' is a discriminating negative control: a predecessor
    // that ignores the user-row lock may finish the actual operation, not just
    // time out. A test/infrastructure timeout remains a distinct failure.
    const observeWait = async (blocker:number, application:string, settled:()=>boolean) => {
      const deadline=Date.now()+5000;
      while(Date.now()<deadline){
        const blocked = (await setup.query<{pid:number}>(
          `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$2
             AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`,[blocker,application])).rows;
        if(blocked.length===1)return {kind:"blocked" as const,pid:blocked[0].pid};
        if(settled())return {kind:"settled" as const};
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      throw new Error("No observed PostgreSQL lock or completed operation for "+application);
    };
    try {
      await holder.connect();holderConnected=true;
      await switcher.connect();switchConnected=true;
      const holderPid=(await holder.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      // 1. Workspace switch owns the live user row before approval begins.
      await holder.query("BEGIN");holderLocked=true;
      await holder.query(switchSql,[actor,alternateOrg]);
      pendingApproval=startApproval();
      const deniedWait=await observeWait(holderPid,approvalApplication,()=>approvalSettled);
      expect(deniedWait.kind).toBe("blocked");
      expect(await state()).toEqual(original);
      await holder.query("COMMIT");holderLocked=false;
      expect(await pendingApproval).toMatchObject({kind:"denied",error:{status:403}});
      expect(await state()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();

      // 2. Approval takes live authority first, then waits on the native case.
      // A concurrent workspace switch must wait behind that approval until its
      // receipt and mandatory audit are committed. No artificial query pause.
      await setup.query(switchSql,[actor,orgId]);
      await holder.query("BEGIN");holderLocked=true;
      await holder.query("SELECT id FROM testcases WHERE id=$1 FOR UPDATE",[id]);
      pendingApproval=startApproval();
      const caseWait=await observeWait(holderPid,approvalApplication,()=>approvalSettled);
      expect(caseWait.kind).toBe("blocked");
      if(caseWait.kind!=="blocked")throw new Error("Approval did not wait on the native case");
      switchSettled=false;
      pendingSwitch=switcher.query(switchSql,[actor,alternateOrg])
        .then(result=>({kind:"switched" as const,rowCount:result.rowCount}),
          (error:unknown)=>({kind:"error" as const,error})).finally(()=>{switchSettled=true;});
      expect((await observeWait(caseWait.pid,switchApplication,()=>switchSettled)).kind).toBe("blocked");
      expect(await state()).toEqual(original);
      expect((await setup.query("SELECT active_organization_id FROM users WHERE id=$1",[actor])).rows[0].active_organization_id).toBe(orgId);
      await holder.query("COMMIT");holderLocked=false;
      const accepted=await pendingApproval;
      expect(accepted.kind).toBe("accepted");
      if(accepted.kind!=="accepted")throw new Error("Authorized approval did not commit");
      expect(accepted.value.testcase).toMatchObject({id,status:"Approved"});
      expect(await pendingSwitch).toEqual({kind:"switched",rowCount:1});
      const committed=await state();
      expect(committed.receipts).toHaveLength(1);
      expect(committed.audit).toHaveLength(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect((await setup.query("SELECT active_organization_id FROM users WHERE id=$1",[actor])).rows[0].active_organization_id).toBe(alternateOrg);
      await expect(approve()).rejects.toMatchObject({status:403});
      expect(await state()).toEqual(committed);
      expect(enqueue).toHaveBeenCalledTimes(1);
      await setup.query(switchSql,[actor,orgId]);
      expect((await approve()).receipt).toEqual(accepted.value.receipt);
      expect(await state()).toEqual(committed);
    } finally {
      // Release every controlled lock before awaiting blocked operations or
      // restoring the shared synthetic actor for the next test.
      if(holderConnected&&holderLocked)await holder.query("ROLLBACK").catch(()=>undefined);
      await Promise.allSettled([pendingApproval,pendingSwitch].filter(p=>p!==undefined));
      try { await setup.query(switchSql,[actor,orgId]); }
      finally {
        await Promise.allSettled([approvalPool.end(),...(holderConnected?[holder.end()]:[]),...(switchConnected?[switcher.end()]:[])]);
      }
    }
  }, 30000);

  function observedPool(hook: Hook) {
    const observed = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000 });
    observed.on("connect", (client) => {
      const raw = client.query.bind(client) as RawQuery;
      type Callback = (error: Error | null, result?: QueryResult) => void;
      client.query = ((sql: string, valuesOrCallback?: unknown[] | Callback, callback?: Callback) => {
        const values = Array.isArray(valuesOrCallback) ? valuesOrCallback : [];
        const done = typeof valuesOrCallback === "function" ? valuesOrCallback : callback;
        const pending = raw(sql, values).then(async (result) => { await hook(sql, values, result, raw); return result; });
        if (done) { void pending.then((result) => done(null, result), (error: Error) => done(error)); return; }
        return pending;
      }) as typeof client.query;
    });
    return observed;
  }
  async function waitForBlocker(pid: number, waitingApplication?: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await setup.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND $1 = ANY(pg_blocking_pids(pid)) AND ($2::text IS NULL OR application_name = $2)`,
        [pid, waitingApplication ?? null]
      )).rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No PostgreSQL writer waited behind ${pid}`);
  }
  async function waitForAnyLockWait() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await setup.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
      )).rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("No PostgreSQL writer entered a lock wait");
  }
  function realService(dbPool = pool) {
    const svc = makeLegacy(new DatabaseService(dbPool));
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: projectId, organization_id: orgId } as never);
    jest.spyOn(svc as unknown as { enqueueEmbedding: (...args: unknown[]) => void }, "enqueueEmbedding").mockReturnValue(undefined);
    return svc;
  }
  function fileService(dbPool = pool, config: Record<string, unknown> = {}) {
    const storage = {
      put: jest.fn().mockResolvedValue(undefined),
      getBuffer: jest.fn().mockResolvedValue(Buffer.from("stored body")),
      delete: jest.fn().mockResolvedValue(undefined)
    };
    const planLimits = { assertStorageAvailable: jest.fn().mockResolvedValue(undefined) };
    const svc = makeLegacy(new DatabaseService(dbPool), {
      storage: storage as never,
      planLimits: planLimits as never,
      config: config as never
    });
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: projectId, organization_id: orgId } as never);
    const activity = jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const internals = svc as unknown as { enqueueEmbedding: (...args: unknown[]) => void; notifyKnowledgeItem: (...args: unknown[]) => Promise<void> };
    jest.spyOn(internals, "enqueueEmbedding").mockReturnValue(undefined);
    jest.spyOn(internals, "notifyKnowledgeItem").mockResolvedValue(undefined);
    return { svc, storage, planLimits, activity };
  }
  async function waitFor(check: () => Promise<boolean>, message: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${message}`);
  }
  async function seedMedia(options: {
    status: "pending" | "processing";
    claimedAt?: Date;
    deleted?: boolean;
    project?: string;
    folder?: string;
  }) {
    const key = `kb/${randomUUID()}.mp3`;
    const id = (await setup.query<{ id: string }>(
      `INSERT INTO knowledge_files (organization_id,project_id,folder_id,file_name,original_file_name,mime_type,file_extension,file_size,storage_key,uploaded_by,extraction_status,extraction_claimed_at,is_deleted)
       VALUES ($1,$2,$3,$4,$4,'audio/mpeg','mp3',12,$5,$6,$7,$8::timestamptz,$9) RETURNING id`,
      [
        orgId,
        options.project ?? projectId,
        options.folder ?? folderId,
        `meeting-${randomUUID()}.mp3`,
        key,
        actor,
        options.status,
        options.claimedAt ?? null,
        options.deleted ?? false
      ]
    )).rows[0].id;
    return { id, key };
  }
  async function seedFile(name = `file-${randomUUID()}.txt`, folder = folderId) {
    return (await setup.query<{ id: string }>(
      `INSERT INTO knowledge_files (organization_id,project_id,folder_id,file_name,original_file_name,mime_type,file_extension,file_size,storage_key,uploaded_by)
       VALUES ($1,$2,$3,$4,$4,'text/plain','txt',4,$5,$6) RETURNING id`,
      [orgId, projectId, folder, name, `kb/${randomUUID()}`, actor]
    )).rows[0].id;
  }
  const update = (svc: ReturnType<typeof service>["svc"], text = "Saved body") => svc.updateKnowledgeDocument(projectId, actor, documentId, { contentJson: json(text), contentHtml: `<p>${text}</p>`, contentText: text });

  it("preserves a provider-folder deletion after fan-out and mirrors the ticket only on the next sync", async () => {
    const db = new DatabaseService(pool);
    const { rows: [connection] } = await db.query<{ id: string }>(
      `INSERT INTO integration_connections (organization_id, provider, site_url, access_token, token_expires_at)
       VALUES ($1, 'jira', 'https://sync.invalid', '', now()) RETURNING id`, [orgId]
    );
    await db.query(
      `INSERT INTO jira_project_mappings (project_id, jira_connection_id, jira_project_id, jira_project_key, jira_project_name)
       VALUES ($1,$2,'remote-kb','KBP','KB pilot')`, [projectId, connection.id]
    );
    const ticket: RemoteTicket = {
      issueId: "remote-263", issueKey: "KBP-263", summary: "Verify placement", description: "One source ticket",
      issueType: "Task", status: "Open", priority: "", assignee: "", reporter: "", labels: "",
      createdAt: null, updatedAt: null, url: ""
    };
    const client = {
      loadConnection: async () => connection,
      fetchJiraTickets: async (_connection: unknown, _key: string, onPage: (page: RemoteTicket[]) => Promise<boolean>) => {
        await onPage([ticket]);
        return { truncated: false };
      },
      fetchComments: async () => []
    };
    // Capture what the real producer enqueues. The test controls dispatch so the deletion commits
    // strictly between coordinator and ticket. PostgreSQL, run accounting and both writers are real.
    type TicketJob = { name: string; data: SyncTicketJobPayload; opts: JobsOptions };
    const queue = {
      add: jest.fn<Promise<void>, [string, SyncRunJobPayload, JobsOptions]>().mockResolvedValue(undefined),
      addBulk: jest.fn<Promise<void>, [TicketJob[]]>().mockResolvedValue(undefined)
    };
    const limits = { checkStorageAvailable: async () => ({ allowed: true }) } as unknown as PlanLimitsService;
    const runs = new IntegrationSyncService(queue as unknown as Queue, db, limits);
    const enqueueEmbedding = jest.fn().mockResolvedValue(undefined);
    const processor = new IntegrationSyncProcessor(db, runs, client as unknown as IntegrationSyncClient,
      new IntegrationSyncDocumentBuilder(), {} as IntegrationSyncDecisions,
      { enqueueEmbedding } as unknown as RagIngestionService, limits);
    async function startAndFanOut() {
      queue.add.mockClear();
      queue.addBulk.mockClear();
      const { run, alreadyRunning } = await runs.startRun(orgId, projectId, "jira", actor, "KBP");
      expect(alreadyRunning).toBe(false);
      expect(queue.add).toHaveBeenCalledTimes(1);
      const [name, data] = queue.add.mock.calls[0];
      await processor.process({ name, data } as Job);
      expect(queue.addBulk).toHaveBeenCalledTimes(1);
      const [jobs] = queue.addBulk.mock.calls[0];
      expect(jobs).toHaveLength(1);
      expect(jobs[0].data).toMatchObject({ projectId, runId: run.id, issueId: ticket.issueId });
      return { job: jobs[0], runId: run.id };
    }
    const folders = async () => (await db.query<{ id: string; is_deleted: boolean }>(
      "SELECT id, is_deleted FROM knowledge_folders WHERE project_id=$1 AND source_provider='jira'", [projectId]
    )).rows;
    const mirrors = async () => (await db.query<{ id: string; folder_id: string; is_deleted: boolean }>(
      `SELECT id, folder_id, is_deleted FROM knowledge_documents
       WHERE project_id=$1 AND source_provider='jira' AND source_external_id=$2 AND source_role='mirror'`,
      [projectId, ticket.issueId]
    )).rows;
    const events = async (run: string) => (await db.query(
      "SELECT document_id, event_type FROM knowledge_document_sync_events WHERE run_id=$1", [run]
    )).rows;

    const first = await startAndFanOut();
    const before = await folders();
    expect(before).toHaveLength(1);
    expect(before[0].is_deleted).toBe(false);
    const oldId = before[0].id;
    await realService().deleteKnowledgeFolder(projectId, actor, oldId);
    const attempts = first.job.opts.attempts ?? 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const error = await processor.process(first.job as Job).then(() => null, (failure: Error) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain("folder was deleted or moved");
      await processor.onFailed({ ...first.job, attemptsMade: attempt, failedReason: error!.message } as Job);
    }
    expect(await runs.getRun(first.runId)).toMatchObject({
      status: "partial", totalTickets: 1, failedTickets: 1, documentsCreated: 0, documentsUpdated: 0
    });
    expect(await folders()).toEqual([{ id: oldId, is_deleted: true }]);
    expect(await mirrors()).toEqual([]);
    expect(await events(first.runId)).toEqual([]);
    expect(enqueueEmbedding).not.toHaveBeenCalled();

    const second = await startAndFanOut();
    expect(second.runId).not.toBe(first.runId);
    const current = await folders();
    expect(current).toHaveLength(2);
    expect(current).toContainEqual({ id: oldId, is_deleted: true });
    const active = current.filter(folder => !folder.is_deleted);
    expect(active).toHaveLength(1);
    await processor.process(second.job as Job);
    const saved = await mirrors();
    expect(saved).toEqual([{ id: expect.any(String), folder_id: active[0].id, is_deleted: false }]);
    expect(await events(second.runId)).toEqual([{ document_id: saved[0].id, event_type: "created" }]);
    expect(enqueueEmbedding).toHaveBeenCalledTimes(1);
    expect(enqueueEmbedding).toHaveBeenCalledWith(expect.objectContaining({ projectId, sourceId: saved[0].id }));
    expect(await runs.getRun(second.runId)).toMatchObject({
      status: "succeeded", totalTickets: 1, processedTickets: 1, failedTickets: 0, documentsCreated: 1
    });
  });

  it.each(["new snapshot", "coalesced diff", "restore"])("rolls back the complete %s and actual document UPDATE after a late native SQL fault", async (kind) => {
    const versionId = kind === "new snapshot" ? "" : await seedVersion();
    const before = await state();
    let completedUpdate = false, failed = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!failed && /UPDATE knowledge_documents SET title/.test(sql)) {
        completedUpdate = true; failed = true;
        await raw("SELECT 1 / 0"); // A real PG error AFTER the production row write completed.
      }
    });
    const f = service(observed);
    try {
      const call = () => kind === "restore" ? f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }) : update(f.svc);
      await expect(call()).rejects.toMatchObject({ code: "22012" });
      expect(completedUpdate).toBe(true);
      expect(await state()).toEqual(before); // Includes the prior diff, JSON and every timestamp.
      expect(f.activity).not.toHaveBeenCalled(); expect(f.embedding).not.toHaveBeenCalled(); expect(f.notice).not.toHaveBeenCalled();
      const result = await call();
      expect(result.contentText).toBe(kind === "restore" ? "Earlier body" : "Saved body");
      expect(f.activity).toHaveBeenCalledTimes(1);
      expect(f.embedding).toHaveBeenCalledTimes(1);
      expect(observed.idleCount).toBe(observed.totalCount);
    } finally { await observed.end(); }
  });

  it("keeps snapshot and live row invisible to independent readers until the same COMMIT, then starts effects", async () => {
    let reached!: () => void, resume!: () => void;
    const didWrite = new Promise<void>((resolve) => { reached = resolve; });
    const mayCommit = new Promise<void>((resolve) => { resume = resolve; });
    let paused = false;
    const observed = observedPool(async (sql) => {
      if (!paused && /UPDATE knowledge_documents SET title/.test(sql)) { paused = true; reached(); await mayCommit; }
    });
    const f = service(observed), before = await state();
    f.activity.mockImplementation(async () => {
      const committed = await state();
      expect(committed.doc.content_text).toBe("Saved body");
      expect(committed.versions).toHaveLength(1);
    });
    const writing = update(f.svc);
    try {
      await Promise.race([didWrite, writing.then(() => { throw new Error("No write barrier reached"); })]);
      expect(await state()).toEqual(before);
      expect(f.activity).not.toHaveBeenCalled(); expect(f.embedding).not.toHaveBeenCalled();
      resume(); await writing;
      expect(f.activity).toHaveBeenCalledTimes(1);
    } finally { resume(); await writing.catch(() => undefined); await observed.end(); }
  });

  it.each(["edit/edit", "edit/restore", "restore/edit", "restore/restore"])("serializes actual %s writers using fresh locked content and the existing version sequence", async (kind) => {
    const versionId = kind === "edit/edit" ? "" : await seedVersion();
    const [firstKind, secondKind] = kind.split("/");
    let reached!: () => void, resume!: () => void;
    const didLock = new Promise<void>((resolve) => { reached = resolve; });
    const mayWrite = new Promise<void>((resolve) => { resume = resolve; });
    let pid = 0, paused = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!paused && /FROM knowledge_documents/.test(sql) && /FOR UPDATE/.test(sql)) {
        paused = true; pid = Number((await raw("SELECT pg_backend_pid() AS pid")).rows[0].pid); reached(); await mayWrite;
      }
    });
    const f = service(observed), g = service(), before = await state();
    const first = firstKind === "restore" ? f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }) : update(f.svc, "First saved body");
    let second: Promise<unknown> | undefined;
    try {
      await Promise.race([didLock, first.then(() => { throw new Error("No lock barrier reached"); })]);
      second = secondKind === "restore" ? g.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }) : g.svc.updateKnowledgeDocument(projectId, actor, documentId, { title: "Latest title" });
      await waitForBlocker(pid);
      expect(await state()).toEqual(before);
      resume(); await first; await second;
      const after = await state();
      expect(after.other).toEqual(before.other);
      expect(after.doc.content_text).toBe(secondKind === "restore" || firstKind === "restore" ? "Earlier body" : "First saved body");
      expect(after.doc.title).toBe(secondKind === "restore" ? "Earlier title" : "Latest title");
      expect(after.versions.map((row) => row.version_number)).toEqual(kind === "edit/edit" ? [1] : [1, 2]);
      if (kind === "edit/edit") {
        expect(after.versions[0].content_text).toBe("Initial body");
        const diff = summarizeDocumentChange({ title: "Initial title", contentText: "Initial body" }, { title: "Latest title", contentText: "First saved body" });
        expect(after.versions[0]).toMatchObject({ changed_summary: diff.summary, changed_fields: diff.fields });
      }
      if (kind === "edit/restore") expect(after.versions[1].content_text).toBe("First saved body");
      if (kind === "restore/edit") expect(after.versions[1].content_text).toBe("Initial body");
      if (kind === "restore/restore") expect(g.embedding).not.toHaveBeenCalled();
    } finally { resume(); await first.catch(() => undefined); if (second) await second.catch(() => undefined); await observed.end(); }
  }, 15_000);

  it.each(["edit", "restore"])("refuses read-only mirrors for %s without changing document/history or emitting effects", async (kind) => {
    const versionId = await seedVersion();
    await setup.query("UPDATE knowledge_documents SET is_read_only = true, source_provider = 'notion' WHERE id = $1", [documentId]);
    const f = service(), before = await state();
    await expect(kind === "restore" ? f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }) : update(f.svc)).rejects.toBeInstanceOf(BadRequestException);
    expect(await state()).toEqual(before);
    expect(f.activity).not.toHaveBeenCalled(); expect(f.embedding).not.toHaveBeenCalled();
  });

  describe.each(["edit", "restore"])("locked %s policy", (kind) => {
    it.each(["read-only", "deleted", "changed author", "managed memory"])("rechecks %s after waiting on the real lock", async (policy) => {
      const versionId = await seedVersion();
      if (policy === "changed author") await setup.query("UPDATE project_members SET role = 'qa_engineer' WHERE project_id = $1 AND user_id = $2", [projectId, actor]);
      const blocker = new Client({ connectionString: url }); await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const f = service();
      const writing = (kind === "restore" ? f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }) : update(f.svc)).then(() => null, (error: unknown) => error);
      try {
        await waitForBlocker(pid);
        const assignments = policy === "read-only" ? "is_read_only = true" : policy === "deleted" ? "is_deleted = true" : policy === "managed memory" ? "title = 'Zyra AI Memory'" : "created_by = $2";
        await blocker.query(`UPDATE knowledge_documents SET ${assignments} WHERE id = $1`, policy === "changed author" ? [documentId, other] : [documentId]);
        const expected = (await blocker.query("SELECT * FROM knowledge_documents WHERE id = $1", [documentId])).rows[0];
        const before = await state();
        await blocker.query("COMMIT");
        expect(await writing).toBeInstanceOf(policy === "read-only" || policy === "managed memory" ? BadRequestException : policy === "deleted" ? NotFoundException : ForbiddenException);
        expect(await state()).toEqual({ ...before, doc: expected });
        expect(f.activity).not.toHaveBeenCalled(); expect(f.embedding).not.toHaveBeenCalled(); expect(f.notice).not.toHaveBeenCalled();
      } finally {
        await blocker.query("ROLLBACK"); await writing;
        // The committed out-of-band rename above is the evidence this test needs, but the title is
        // how Zyra identifies its memory document: leaving it in place would hand every later test
        // in this shared project a second, newer "Zyra AI Memory" holding this fixture's body.
        if (policy === "managed memory") await setup.query("UPDATE knowledge_documents SET title = 'Concurrent managed-memory control' WHERE id = $1", [documentId]);
        await blocker.end();
      }
    }, 15_000);
  });

  it.each(["workspace changed restore", "workspace no-op restore", "workspace missing target", "project withdrawal", "role downgrade other", "role downgrade missing target", "role downgrade own"] as const)(
    "requalifies historical restore after %s during a real document lock wait",
    async (scenario) => {
      const caller = randomUUID();
      await setup.query("INSERT INTO users (id,email,name,active_organization_id) VALUES ($1,$2,'Historical restore caller',$3)",
        [caller, `kb-restore-${caller}@tesbo.invalid`, orgId]);
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'member')", [orgId, caller]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'manager')", [projectId, caller]);
      const own = scenario === "role downgrade own";
      const noop = scenario === "workspace no-op restore";
      if (own) await setup.query("UPDATE knowledge_documents SET created_by=$2 WHERE id=$1", [documentId, caller]);
      const missing = scenario.endsWith("missing target");
      const versionId = missing ? randomUUID() : noop ? await seedVersion(documentId, "Initial title", "Initial body") : await seedVersion();
      const f = service(), before = await state();
      const restore = () => f.svc.restoreKnowledgeDocumentVersion(projectId, caller, documentId, { versionId });
      const blocker = new Client({ connectionString: url, statement_timeout: 3000 });
      await blocker.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
        const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const writing = restore().then(value => ({ value }), (error: unknown) => ({ error }));
        try {
          await waitForBlocker(pid);
          if (scenario.startsWith("workspace")) {
            expect((await blocker.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [caller])).rowCount).toBe(1);
            expect((await blocker.query("SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, caller])).rowCount).toBe(1);
            expect((await blocker.query("SELECT id FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, caller])).rowCount).toBe(1);
          } else if (scenario === "project withdrawal") {
            expect((await blocker.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, caller])).rowCount).toBe(1);
            expect((await blocker.query("SELECT id FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, caller])).rowCount).toBe(1);
          } else {
            expect((await blocker.query("UPDATE project_members SET role='qa_engineer' WHERE project_id=$1 AND user_id=$2", [projectId, caller])).rowCount).toBe(1);
          }
          await blocker.query("COMMIT");
          if (own) {
            expect(await writing).toMatchObject({ value: { contentText: "Earlier body" } });
            expect((await state()).versions).toHaveLength(2);
            expect(f.activity).toHaveBeenCalledTimes(1);
            expect(f.embedding).toHaveBeenCalledTimes(1);
          } else {
            expect(await writing).toMatchObject({ error: { status: 403 } });
            expect(await state()).toEqual(before);
            expect(f.activity).not.toHaveBeenCalled();
            expect(f.embedding).not.toHaveBeenCalled();
            expect(f.notice).not.toHaveBeenCalled();
          }
        } finally {
          await blocker.query("ROLLBACK");
          await writing;
        }
      } finally {
        await blocker.end();
        await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [caller, orgId]);
        await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'manager') ON CONFLICT (project_id,user_id) DO UPDATE SET role='manager'", [projectId, caller]);
      }
      if (missing) {
        await expect(restore()).rejects.toBeInstanceOf(NotFoundException);
        expect(await state()).toEqual(before);
        expect(f.activity).not.toHaveBeenCalled();
        expect(f.embedding).not.toHaveBeenCalled();
        expect(f.notice).not.toHaveBeenCalled();
      } else if (!own) {
        expect(await restore()).toMatchObject({ contentText: noop ? "Initial body" : "Earlier body" });
        const after = await state();
        expect(after.other).toEqual(before.other);
        expect(after.versions).toHaveLength(noop ? 1 : 2);
        expect(f.activity).toHaveBeenCalledTimes(1);
        expect(f.embedding).toHaveBeenCalledTimes(noop ? 0 : 1);
      }
    }, 15_000
  );

  it.each(["revoked changed", "revoked no-op", "revoked missing", "scope changed", "scope no-op", "scope missing"] as const)(
    "requalifies the exact ingress API token for %s historical restore after a real document lock wait",
    async (scenario) => {
      const f = service(), tokens = new ApiTokenService(new DatabaseService(pool));
      const credential = await tokens.issueToken(actor, projectId, "KB restore authority fixture", ["read", "write"]);
      const ingress = await tokens.authenticate(credential.token);
      expect(ingress).toMatchObject({ tokenId: credential.id, userId: actor, projectId, scopes: ["read", "write"] });
      const principal = { kind: "api_token" as const, tokenId: credential.id };
      const revoked = scenario.startsWith("revoked");
      const noop = scenario.endsWith("no-op");
      const missing = scenario.endsWith("missing");
      const versionId = missing ? randomUUID() : noop ? await seedVersion(documentId, "Initial title", "Initial body") : await seedVersion();
      const before = await state();
      const restore = (identity = principal) => f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId }, identity);
      const authority = async () => (await setup.query(
        `SELECT p.id, pm.id AS project_membership_id, om.id AS organization_membership_id, pm.role, u.active_organization_id
         FROM projects p JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2
         JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2
         JOIN users u ON u.id=$2 WHERE p.id=$1`, [projectId, actor])).rows;
      const beforeAuthority = await authority();
      expect(beforeAuthority).toHaveLength(1);
      const blocker = new Client({ connectionString: url, statement_timeout: 3000 });
      await blocker.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
        const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const writing = restore().then(value => ({ value }), (error: unknown) => ({ error }));
        try {
          await waitForBlocker(pid);
          const change = revoked
            ? await blocker.query("DELETE FROM api_tokens WHERE id=$1 AND project_id=$2", [credential.id, projectId])
            : await blocker.query("UPDATE api_tokens SET scopes='read' WHERE id=$1 AND project_id=$2", [credential.id, projectId]);
          expect(change.rowCount).toBe(1);
          await blocker.query("COMMIT");
          expect(await authority()).toEqual(beforeAuthority);
          expect(await writing).toMatchObject({ error: { status: 403 } });
          expect(await state()).toEqual(before);
          expect(f.activity).not.toHaveBeenCalled();
          expect(f.embedding).not.toHaveBeenCalled();
          expect(f.notice).not.toHaveBeenCalled();
        } finally {
          await blocker.query("ROLLBACK");
          await writing;
        }
      } finally {
        await blocker.end();
      }
      let current = principal;
      if (revoked) {
        expect(await tokens.authenticate(credential.token)).toBeNull();
        const replacement = await tokens.issueToken(actor, projectId, "Replacement restore fixture", ["read", "write"]);
        expect(replacement.id).not.toBe(credential.id);
        current = { kind: "api_token", tokenId: replacement.id };
      } else {
        expect(await tokens.authenticate(credential.token)).toMatchObject({ tokenId: credential.id, scopes: ["read"] });
        expect((await setup.query("UPDATE api_tokens SET scopes='read,write' WHERE id=$1", [credential.id])).rowCount).toBe(1);
      }
      if (missing) {
        await expect(restore(current)).rejects.toBeInstanceOf(NotFoundException);
        expect(await state()).toEqual(before);
        expect(f.activity).not.toHaveBeenCalled();
        expect(f.embedding).not.toHaveBeenCalled();
        expect(f.notice).not.toHaveBeenCalled();
      } else {
        expect(await restore(current)).toMatchObject({ contentText: noop ? "Initial body" : "Earlier body" });
        const after = await state();
        expect(after.other).toEqual(before.other);
        expect(after.versions).toHaveLength(noop ? 1 : 2);
        expect(f.activity).toHaveBeenCalledTimes(1);
        expect(f.embedding).toHaveBeenCalledTimes(noop ? 0 : 1);
      }
    }, 15_000
  );

  it.each(["malformed", "foreign"])("rejects a %s restore target with full persisted state unchanged", async (kind) => {
    const versionId = kind === "foreign" ? await seedVersion(otherDocumentId) : "not-a-uuid";
    const f = service(), before = await state();
    await expect(f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId })).rejects.toBeInstanceOf(NotFoundException);
    expect(await state()).toEqual(before); expect(f.activity).not.toHaveBeenCalled();
  });

  it("snapshots a JSON-only body edit and resets existing AI approval; key reordering alone does neither", async () => {
    await setup.query("UPDATE knowledge_documents SET document_type = 'ai_memory', content_json = $2::jsonb WHERE id = $1", [documentId, JSON.stringify({ type: "doc", content: [] })]);
    // Model a retained legacy review after the content exists. V155 correctly invalidates a
    // review if the same write also changes the content/type it purports to approve.
    await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [documentId, actor]);
    const f = service(), initial = await state();
    await f.svc.updateKnowledgeDocument(projectId, actor, documentId, { contentJson: { content: [], type: "doc" } });
    expect((await state()).versions).toHaveLength(0);
    expect((await state()).doc).toMatchObject({ status: "approved", reviewed_by: actor, reviewed_at: initial.doc.reviewed_at });
    await f.svc.updateKnowledgeDocument(projectId, actor, documentId, { contentJson: json("JSON-only change") });
    const changed = await state();
    expect(changed.doc).toMatchObject({ status: "draft", reviewed_by: null, reviewed_at: null, content_text: "Initial body" });
    expect(changed.versions).toHaveLength(1);
    expect(changed.versions[0].content_json).toEqual({ type: "doc", content: [] });
    expect(f.embedding).toHaveBeenCalledTimes(1);
  });

  it("applies the same approved-AI body-change rule to restores, while preserving explicit no-op restore behavior", async () => {
    const versionId = await seedVersion();
    await setup.query("UPDATE knowledge_documents SET document_type = 'ai_memory' WHERE id = $1", [documentId]);
    await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [documentId, actor]);
    const f = service();
    await f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId });
    expect((await state()).doc).toMatchObject({ status: "draft", reviewed_by: null, reviewed_at: null, content_text: "Earlier body" });
    await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [documentId, actor]);
    await f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId });
    expect((await state()).doc).toMatchObject({ status: "approved", reviewed_by: actor });
    expect((await state()).versions).toHaveLength(2);
    expect(f.embedding).toHaveBeenCalledTimes(1);
  });

  it("preserves existing JSON false values rather than silently replacing them with null", async () => {
    await setup.query("UPDATE knowledge_documents SET content_json = 'false'::jsonb WHERE id = $1", [documentId]);
    const f = service();
    await f.svc.updateKnowledgeDocument(projectId, actor, documentId, { title: "Renamed" });
    const first = await state();
    expect(first.doc.content_json).toBe(false); expect(first.versions[0].content_json).toBe(false);
    await update(f.svc);
    await f.svc.restoreKnowledgeDocumentVersion(projectId, actor, documentId, { versionId: first.versions[0].id });
    expect((await state()).doc.content_json).toBe(false);
  });

  it("retains the existing snapshot window and starts a new version only when that window is stale", async () => {
    const f = service(); await update(f.svc, "First edit");
    await update(f.svc, "Coalesced edit");
    expect((await state()).versions).toHaveLength(1);
    await setup.query("UPDATE knowledge_document_versions SET created_at = now() - interval '1 day' WHERE document_id = $1", [documentId]);
    await update(f.svc, "New window");
    const after = await state();
    expect(after.versions.map((row) => row.version_number)).toEqual([1, 2]);
    expect(after.versions[1].content_text).toBe("Coalesced edit");
  });

  describe("exact submitted and reviewed versions", () => {
    const human = { kind: "human_session" as const };
    let machine: { kind: "api_token"; tokenId: string };
    beforeEach(async () => {
      const tokens = new ApiTokenService(new DatabaseService(pool));
      const credential = await tokens.issueToken(actor, projectId, "Exact review fixture", ["read", "write"]);
      machine = { kind: "api_token", tokenId: credential.id };
    });
    async function detail(svc: ReturnType<typeof service>["svc"]) {
      return svc.getKnowledgeDocument(projectId, actor, documentId);
    }
    async function memory() {
      await setup.query("UPDATE knowledge_documents SET document_type = 'ai_memory' WHERE id = $1", [documentId]);
    }

    it("preserves two submitted bodies within the ordinary snapshot window and exactly replays an older submission", async () => {
      const f = service(), firstDoc = await detail(f.svc), submissionKey = randomUUID();
      const first = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, { expectedRevision: firstDoc.editRevision, submissionKey }, machine);
      await update(f.svc, "Second submission");
      const secondDoc = await detail(f.svc);
      const second = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, { expectedRevision: secondDoc.editRevision, submissionKey: randomUUID() }, machine);
      expect(first.id).not.toBe(second.id);
      expect(first.contentText).toBe("Initial body");
      expect(second.contentText).toBe("Second submission");
      expect(await f.svc.submitKnowledgeDocument(projectId, actor, documentId, { expectedRevision: firstDoc.editRevision, submissionKey }, machine)).toEqual(first);
      await expect(f.svc.submitKnowledgeDocument(projectId, actor, documentId, { expectedRevision: secondDoc.editRevision, submissionKey }, machine)).rejects.toBeInstanceOf(ConflictException);
      expect((await state()).versions.filter((v) => v.snapshot_kind === "submitted")).toHaveLength(2);
      expect((await state()).doc.status).toBe("draft");
    });


    it.each(["submission", "submission replay", "approval", "policy approval", "policy approval replay", "policy rejection", "policy rejection replay"] as const)(
      "refuses %s after the active workspace is withdrawn during the real document lock wait",
      async (operation) => {
        if (operation === "approval") await memory();
        const governed = operation.startsWith("policy ");
        const rejection = operation.startsWith("policy rejection");
        if (governed) {
          const metadata = { schemaVersion: "tesbo-governed-document/1", audience: "internal",
            subtype: "policy", confidentiality: "restricted", distribution: "withheld",
            sourceAuthority: { kind: "internal", label: "Fixture owner", reference: null },
            effectivity: { from: "2026-01-01", to: "2026-12-31" }, enforcementRefs: [] };
          await setup.query("UPDATE knowledge_documents SET document_type='policy', governed_metadata=$2::jsonb WHERE id=$1",
            [documentId, JSON.stringify(metadata)]);
        }
        const f = service(), current = await detail(f.svc);
        const body = { expectedRevision: current.editRevision, submissionKey: randomUUID() };
        const submit = () => f.svc.submitKnowledgeDocument(projectId, actor, documentId, body, governed ? human : machine);
        const submitted = governed ? await submit() : undefined;
        if (submitted) expect(submitted).toMatchObject({ snapshotKind: "submitted", contentText: "Initial body" });
        const run = () => submitted
          ? rejection
            ? f.svc.rejectGovernedKnowledgeDocument(projectId, actor, documentId, { versionId: submitted.id, reason: "Fixture rejection" }, human)
            : f.svc.approveGovernedKnowledgeDocument(projectId, actor, documentId, { versionId: submitted.id }, human)
          : operation === "approval"
            ? f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: current.editRevision }, human)
            : submit();
        const prior = operation.endsWith("replay") ? await run() : undefined;
        if (prior) {
          if (governed) expect(prior).toMatchObject({ status: rejection ? "rejected" : "approved", sourceVersionId: submitted!.id, replayed: false });
          else expect(prior).toMatchObject({ contentText: "Initial body" });
        }
        const before = await state();
        f.activity.mockClear(); f.embedding.mockClear(); f.notice.mockClear();
        const blocker = new Client({ connectionString: url, statement_timeout: 3000 });
        await blocker.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
          const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const decision = run().then(value => ({ value }), (error: unknown) => ({ error }));
          try {
            await waitForBlocker(pid);
            expect((await blocker.query("UPDATE users SET active_organization_id=NULL WHERE id=$1", [actor])).rowCount).toBe(1);
            await blocker.query("COMMIT");
            expect(await decision).toMatchObject({ error: { status: 403 } });
            expect(await state()).toEqual(before);
            expect(f.activity).not.toHaveBeenCalled();
            expect(f.embedding).not.toHaveBeenCalled();
            expect(f.notice).not.toHaveBeenCalled();
          } finally {
            await blocker.query("ROLLBACK");
            await decision;
          }
        } finally {
          await blocker.end();
          await setup.query("UPDATE users SET active_organization_id=$2 WHERE id=$1", [actor, orgId]);
        }
        const authorized = await run();
        if (prior) {
          if (governed) {
            expect(authorized).toEqual({ ...prior, replayed: true });
          } else expect(authorized).toEqual(prior);
          expect(await state()).toEqual(before);
        } else if (governed) {
          const decision = rejection ? "rejected" : "approved";
          expect(authorized).toMatchObject({ status: decision, sourceVersionId: submitted!.id, replayed: false });
          const after = await state();
          expect(after.versions.filter(v => v.snapshot_kind === decision)).toHaveLength(1);
          expect(after.doc.reviewed_version_id).toBe(authorized.decidedVersionId);
        } else if (operation === "approval") {
          expect(authorized).toMatchObject({ status: "approved" });
          expect((await state()).versions.filter(v => v.snapshot_kind === "approved")).toHaveLength(1);
        } else {
          expect(authorized).toMatchObject({ contentText: "Initial body" });
          expect((await state()).versions.filter(v => v.snapshot_kind === "submitted")).toHaveLength(1);
        }
      }
    );

    it("refuses absent or unknown authenticated token identity despite a valid body-supplied token ID", async () => {
      const f = service(), current = await detail(f.svc);
      const body = { expectedRevision: current.editRevision, submissionKey: randomUUID(), tokenId: machine.tokenId };
      const before = await state();
      for (const principal of [{ kind: "api_token" as const }, { kind: "api_token" as const, tokenId: randomUUID() }]) {
        await expect(f.svc.submitKnowledgeDocument(projectId, actor, documentId, body, principal)).rejects.toMatchObject({ status: 403 });
        expect(await state()).toEqual(before);
        expect(f.activity).not.toHaveBeenCalled();
      }
      const submitted = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, body, machine);
      expect(submitted).toMatchObject({ snapshotKind: "submitted", contentText: "Initial body" });
    });

    it.each(["revoked fresh", "revoked replay", "scope withdrawn fresh", "scope withdrawn replay"] as const)(
      "revalidates the exact ingress API token for %s submission after the real document lock wait",
      async (scenario) => {
        const f = service(), tokens = new ApiTokenService(new DatabaseService(pool));
        const credential = await tokens.issueToken(actor, projectId, "KB submission authority fixture", ["read", "write"]);
        const ingress = await tokens.authenticate(credential.token);
        expect(ingress).toMatchObject({ tokenId: credential.id, userId: actor, projectId, scopes: ["read", "write"] });
        // This is the server-authenticated principal, not a request-body token identifier.
        const principal = { kind: "api_token" as const, tokenId: credential.id };
        const current = await detail(f.svc);
        const body = { expectedRevision: current.editRevision, submissionKey: randomUUID() };
        const submit = () => f.svc.submitKnowledgeDocument(projectId, actor, documentId, body, principal);
        const replay = scenario.endsWith("replay");
        const revoked = scenario.startsWith("revoked");
        const prior = replay ? await submit() : undefined;
        if (prior) expect(prior).toMatchObject({ snapshotKind: "submitted", contentText: "Initial body" });
        const before = await state();
        const authority = async () => (await setup.query(
          `SELECT p.id, pm.id AS project_membership_id, om.id AS organization_membership_id, pm.role, u.active_organization_id
           FROM projects p JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2
           JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2
           JOIN users u ON u.id=$2 WHERE p.id=$1`, [projectId, actor])).rows;
        const beforeAuthority = await authority();
        expect(beforeAuthority).toHaveLength(1);
        f.activity.mockClear(); f.embedding.mockClear(); f.notice.mockClear();
        const blocker = new Client({ connectionString: url, statement_timeout: 3000 });
        await blocker.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
          const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const writing = submit().then(value => ({ value }), (error: unknown) => ({ error }));
          try {
            await waitForBlocker(pid);
            const change = revoked
              ? await blocker.query("DELETE FROM api_tokens WHERE id=$1 AND project_id=$2", [credential.id, projectId])
              : await blocker.query("UPDATE api_tokens SET scopes='read' WHERE id=$1 AND project_id=$2", [credential.id, projectId]);
            expect(change.rowCount).toBe(1);
            await blocker.query("COMMIT");
            expect(await authority()).toEqual(beforeAuthority);
            expect(await writing).toMatchObject({ error: { status: 403 } });
            expect(await state()).toEqual(before);
            expect(f.activity).not.toHaveBeenCalled();
            expect(f.embedding).not.toHaveBeenCalled();
            expect(f.notice).not.toHaveBeenCalled();
          } finally {
            await blocker.query("ROLLBACK");
            await writing;
          }
        } finally {
          await blocker.end();
        }
        if (revoked) {
          expect(await tokens.authenticate(credential.token)).toBeNull();
          const replacement = await tokens.issueToken(actor, projectId, "Replacement submission fixture", ["read", "write"]);
          expect(replacement.id).not.toBe(credential.id);
          const replacementPrincipal = { kind: "api_token" as const, tokenId: replacement.id };
          // A fresh operation avoids assuming whether another token may replay an actor-level receipt.
          const recovered = await f.svc.submitKnowledgeDocument(projectId, actor, documentId,
            { ...body, submissionKey: randomUUID() }, replacementPrincipal);
          expect(recovered).toMatchObject({ snapshotKind: "submitted", contentText: "Initial body" });
          expect((await state()).versions).toHaveLength(before.versions.length + 1);
        } else {
          expect(await tokens.authenticate(credential.token)).toMatchObject({ tokenId: credential.id, scopes: ["read"] });
          expect((await setup.query("UPDATE api_tokens SET scopes='read,write' WHERE id=$1", [credential.id])).rowCount).toBe(1);
          const recovered = await submit();
          if (prior) {
            expect(recovered).toEqual(prior);
            expect(await state()).toEqual(before);
          } else {
            expect(recovered).toMatchObject({ snapshotKind: "submitted", contentText: "Initial body" });
            expect((await state()).versions).toHaveLength(before.versions.length + 1);
          }
        }
      }, 15_000
    );

    it("reconciles exact persisted runtime candidate versions across service instances without promoting observations", async () => {
      await memory();
      const f = service();
      const hash = (c: string) => c.repeat(64);
      const first = {
        scope: { projectId, bindingId: "synthetic-target", bindingRevision: "r1", environmentId: "ci",
          adapterProfileId: "web", buildRevision: "b1", actorContextId: "editor", stateContextId: "draft" },
        subjectId: "record-submit", producerId: "fixture-runner", eventId: "event-1", evidenceId: "evidence-1",
        evidenceSha256: hash("a"), observedAt: "2026-12-01T10:00:00.000Z",
        fact: { kind: "observed", identityFingerprint: hash("b"), interactionFingerprint: hash("c"), effectFingerprint: hash("d") }
      };
      const body = (observation: unknown) => JSON.stringify({ schemaVersion: RUNTIME_CANDIDATE_SCHEMA, observation });
      const retain = async (observation: unknown) => {
        const current = await detail(f.svc);
        await f.svc.updateKnowledgeDocument(projectId, actor, documentId, {
          expectedRevision: current.editRevision, contentText: body(observation)
        }, machine);
        const saved = await detail(f.svc);
        const version = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, {
          expectedRevision: saved.editRevision, submissionKey: randomUUID()
        }, machine);
        expect(version).toMatchObject({ snapshotKind: "submitted", contentText: body(observation) });
        return { documentId, versionId: version.id };
      };
      const previous = await retain(first);
      const next = { ...first, eventId: "event-2", evidenceId: "evidence-2",
        observedAt: "2026-12-01T10:01:00.000Z", fact: { ...first.fact, effectFingerprint: hash("e") } };
      const incoming = await retain(next);
      const reader = () => new RuntimeObservationNativeReader(new DatabaseService(pool), service().svc);
      const initial = await reader().reviewForHuman(projectId, actor, human, incoming, [previous]);
      // The caller no longer needs to know the document or version IDs. Walk
      // bounded native pages, including empty-match pages, using exact context.

      // A separate native document carrying the same reported subject/context is
      // discoverable too. Its content is retained through the existing writer.
      const separateDocument=await seedDocument("Separate runtime candidate");
      await setup.query("UPDATE knowledge_documents SET document_type='ai_memory' WHERE id=$1",[separateDocument]);
      const separateDraft=await f.svc.getKnowledgeDocument(projectId,actor,separateDocument);
      await f.svc.updateKnowledgeDocument(projectId,actor,separateDocument,{
        expectedRevision:separateDraft.editRevision,
        contentText:body({...first,eventId:"separate-event",evidenceId:"separate-evidence"})
      },machine);
      const separateCurrent=await f.svc.getKnowledgeDocument(projectId,actor,separateDocument);
      const separateVersion=await f.svc.submitKnowledgeDocument(projectId,actor,separateDocument,{
        expectedRevision:separateCurrent.editRevision,submissionKey:randomUUID()
      },machine);
      const discovered: Array<{documentId:string;versionId:string}>=[];
      let cursor:string|null=null;
      let pages=0;
      do {
        const page=await reader().searchForHuman(projectId,actor,human,{
          subjectId:first.subjectId,bindingId:first.scope.bindingId,scanLimit:"2",...(cursor?{beforeVersionId:cursor}:{})
        });
        expect(page.historyCompleteness).toBe("unknown");
        expect(page.authorityAssertion).toBe("none");
        discovered.push(...page.candidates.filter(c=>c.documentId===documentId||c.documentId===separateDocument));
        if(page.nextCursor!==null&&cursor!==null) expect(page.nextCursor<cursor).toBe(true);
        cursor=page.nextCursor;
        expect(++pages).toBeLessThan(100);
      } while(cursor!==null);
      expect(discovered.map(r=>r.versionId).sort()).toEqual([previous.versionId,incoming.versionId,separateVersion.id].sort());

      // The derived index must not make an ordinary or malformed submission
      // fail, and the indexed consumer still rechecks native snapshot integrity.
      const extraction=await setup.query<{subject:string|null}>(
        "SELECT runtime_observation_candidate_subject_v1(payload) AS subject FROM unnest($1::text[]) WITH ORDINALITY AS x(payload,n) ORDER BY n",
        [[body(first),"plain knowledge note","{",JSON.stringify({schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation:{subjectId:123}}),
          JSON.stringify({schemaVersion:"future",observation:{subjectId:first.subjectId}}),
          JSON.stringify({schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation:{subjectId:"x".repeat(129)}}),
          " ".repeat(8193)+body(first),
          JSON.stringify({schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation:{subjectId:"Case.Sensitive"}})]]
      );
      expect(extraction.rows.map(r=>r.subject)).toEqual([first.subjectId,null,null,null,null,null,null,"Case.Sensitive"]);
      // Exercise actual native writes after index creation. Ordinary malformed
      // JSON is not indexed; an indexable subject with an invalid fact is
      // retained but cannot be returned as a validated candidate.
      const submitExtra=async(text:string)=>{
        const id=await seedDocument("Runtime index boundary fixture");
        await setup.query("UPDATE knowledge_documents SET document_type='ai_memory' WHERE id=$1",[id]);
        const before=await f.svc.getKnowledgeDocument(projectId,actor,id);
        await f.svc.updateKnowledgeDocument(projectId,actor,id,{expectedRevision:before.editRevision,contentText:text},machine);
        const saved=await f.svc.getKnowledgeDocument(projectId,actor,id);
        const submitted=await f.svc.submitKnowledgeDocument(projectId,actor,id,{
          expectedRevision:saved.editRevision,submissionKey:randomUUID()
        },machine);
        expect(submitted.contentText).toBe(text);
        return {documentId:id,versionId:submitted.id};
      };
      const malformed=await submitExtra("{not-json");
      const invalidFact=await submitExtra(body({...first,eventId:"invalid-fact",fact:{kind:"invalid"}}));
      const differentSubject=await submitExtra(body({...first,eventId:"other-subject",subjectId:"different-"+stamp}));
      const index=await setup.query("SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='idx_kb_runtime_subject_versions_v1'");
      expect(index.rows).toHaveLength(1);
      expect(index.rows[0].indexdef).toContain("runtime_observation_candidate_subject_v1");
      // Measure the actual production SELECT, not a simplified index probe.
      // The native writer retains valid subject decoys in the same project.
      // The observed population is deliberately synthetic and does not establish
      // a production-scale latency budget or require a particular planner choice.
      for (let i=0;i<64;i++) {
        await submitExtra(body({...first,subjectId:`decoy-${stamp}-${i}`,eventId:`decoy-event-${i}`}));
      }
      const orderedMatches=[previous.versionId,incoming.versionId,separateVersion.id,invalidFact.versionId]
        .sort().reverse();
      const planCases=[
        {name:"first",subject:first.subjectId,cursor:null,expected:3,versionIds:orderedMatches.slice(0,3)},
        {name:"continuation",subject:first.subjectId,cursor:orderedMatches[1],expected:2,versionIds:orderedMatches.slice(2)},
        {name:"absent",subject:"absent-"+stamp,cursor:null,expected:0,versionIds:[]}
      ];
      type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
      const nodesOf = (node:PlanNode):PlanNode[] => [node,...(node.Plans??[]).flatMap(nodesOf)];
      for (const mode of ["default","discourage-seqscan"] as const) {
        await setup.query("BEGIN");
        try {
          if (mode==="discourage-seqscan") await setup.query("SET LOCAL enable_seqscan=off");
          for (const probe of planCases) {
            const explained=await setup.query<{ "QUERY PLAN":Array<{Plan:PlanNode}> }>(
              "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+NATIVE_RUNTIME_SUBJECT_SCAN_SQL,
              [projectId,actor,probe.cursor,8192,65536,3,probe.subject]
            );
            const root=explained.rows[0]["QUERY PLAN"][0].Plan;
            const nodes=nodesOf(root);
            const eligible=nodes.find(n=>n["Subplan Name"]==="CTE eligible");
            const payload=nodes.find(n=>n["Subplan Name"]==="CTE versions");
            expect(eligible?.["Actual Rows"]).toBe(probe.expected);
            expect(payload?.["Actual Rows"]).toBe(probe.expected);
            // A chosen subject index must not be reprobed for each unrelated
            // document. Do not require the optimizer to choose that index.
            const subjectScans=nodes.filter(n=>n["Index Name"]==="idx_kb_runtime_subject_versions_v1");
            for (const scan of subjectScans) expect(Number(scan["Actual Loops"])).toBeLessThanOrEqual(1);
            const page=await setup.query<{ versions:Array<{versionId:string;documentId:string;projectId:string}> }>(
              NATIVE_RUNTIME_SUBJECT_SCAN_SQL,[projectId,actor,probe.cursor,8192,65536,3,probe.subject]);
            expect(page.rows).toHaveLength(1);
            expect(page.rows[0].versions.map(v=>v.versionId)).toEqual(probe.versionIds);
            expect(page.rows[0].versions.every(v=>v.projectId===projectId)).toBe(true);
            // Retain actual planner choice, work and buffer evidence, without
            // logging candidate text, project identities or parameter values.
            console.info("runtime candidate subject query plan",JSON.stringify({
              mode,probe:probe.name,fixtureDecoys:64,expectedEligible:probe.expected,
              eligibleRows:eligible?.["Actual Rows"],payloadRows:payload?.["Actual Rows"],
              totalCost:root["Total Cost"],sharedHitBlocks:root["Shared Hit Blocks"],
              sharedReadBlocks:root["Shared Read Blocks"],
              versionAccess:nodes.filter(n=>n["Relation Name"]==="knowledge_document_versions"||
                n["Index Name"]==="idx_kb_runtime_subject_versions_v1").map(n=>({
                  node:n["Node Type"],index:n["Index Name"],rows:n["Actual Rows"],
                  loops:n["Actual Loops"],removedByFilter:n["Rows Removed by Filter"],
                  removedByRecheck:n["Rows Removed by Index Recheck"]
                }))
            }));
          }
        } finally {
          await setup.query("ROLLBACK");
        }
      }
      // Use the native issuance owner; settings are explicitly arranged only
      // inside the existing disposable CI fixture. The real MCP pilot uses
      // the actual owner settings route rather than this fixture shortcut.
      const tokenService=new ApiTokenService(new DatabaseService(pool));
      const credential=await tokenService.issueToken(actor,projectId,"Runtime candidate index fixture",["read"]);
      const priorSettings=(await setup.query("SELECT settings FROM projects WHERE id=$1",[projectId])).rows[0].settings;
      try {
        await setup.query("UPDATE projects SET settings=$2::jsonb WHERE id=$1",[projectId,JSON.stringify({
          ...projectSettingsObject(priorSettings),externalMcpAccess:{enabled:true,revision:1,clients:[
            {tokenId:credential.id,clientName:"Indexed fixture",scopes:["read"],allowedTools:[RUNTIME_CANDIDATE_DISCOVERY_TOOL],expiresAt:null}
          ]}
        })]);
        const indexed:Array<{versionId:string;documentId:string}>=[];
        let indexCursor:string|null=null, indexPages=0, indexedScanned=0, invalidIndexed=0;
        do {
          const page=await reader().searchForMcpClient(projectId,actor,credential.id,{
            subjectId:first.subjectId,bindingId:first.scope.bindingId,scanLimit:"2",
            ...(indexCursor?{beforeVersionId:indexCursor}:{})
          });
          expect(page).toMatchObject({purpose:"delegated_candidate_discovery_only",
            population:"indexable_submitted_subject_candidates",historyCompleteness:"unknown",authorityAssertion:"none"});
          indexed.push(...page.candidates);
          indexedScanned+=page.scannedCount;
          invalidIndexed+=page.unrecognizedOrUnavailableCount;
          indexCursor=page.nextCursor;
          expect(++indexPages).toBeLessThan(100);
        }while(indexCursor!==null);
        expect(indexed.map(r=>r.versionId).sort()).toEqual(discovered.map(r=>r.versionId).sort());
        expect(indexedScanned).toBe(4);
        expect(invalidIndexed).toBe(1);
        for(const extra of [malformed,invalidFact,differentSubject]) expect(indexed.some(v=>v.versionId===extra.versionId)).toBe(false);
        expect(await reader().searchForMcpClient(projectId,actor,credential.id,{subjectId:"absent-"+stamp})).toMatchObject({
          candidates:[],scannedCount:0,nextCursor:null,historyCompleteness:"unknown",removalAssertion:"none"});
        await tokenService.revokeToken(projectId,credential.id);
        await expect(reader().searchForMcpClient(projectId,actor,credential.id,{subjectId:first.subjectId})).rejects.toMatchObject({status:403});
      }finally {
        await tokenService.revokeToken(projectId,credential.id);
        await setup.query("UPDATE projects SET settings=$2::jsonb WHERE id=$1",[projectId,JSON.stringify(priorSettings)]);
      }

      await expect(reader().searchForHuman(projectId,actor,machine,{subjectId:first.subjectId})).rejects.toMatchObject({status:403});


      expect(initial).toMatchObject({ status: "candidate_only", historyCompleteness: "unknown",
        disposition: "reported_identity_or_effect_conflict", authorityAssertion: "none",
        coverageAssertion: "none", repairAuthorization: "none", reportedEvidenceIds: ["evidence-1"],
        reportedRelatedSources: [{ ...previous, reportedEvidenceId: "evidence-1" }] });
      expect(await reader().reviewForHuman(projectId, actor, human, incoming, [])).toMatchObject({
        status: "candidate_only", disposition: "history_incomplete" });
      const discover = () => reader().reviewRetainedHistoryForHuman(projectId, actor, human, incoming);
      expect(await discover()).toEqual({ ...initial, retainedWindow: "bounded_prior_document_versions", windowTruncated: false });
      expect(await reader().reviewRetainedHistoryForHuman(projectId, actor, human, previous)).toMatchObject({
        status: "candidate_only", sources: [expect.objectContaining(previous)],
        historyCompleteness: "unknown", disposition: "history_incomplete", windowTruncated: false
      });
      // Ordinary unsubmitted edits must not replace historical candidate bytes.
      await update(f.svc, "A later unsubmitted draft");
      expect(await reader().reviewForHuman(projectId, actor, human, incoming, [previous])).toEqual(initial);
      expect((await detail(f.svc)).status).toBe("draft");
      expect(await discover()).toEqual({ ...initial, retainedWindow: "bounded_prior_document_versions", windowTruncated: false });
      const later = await retain({ ...next, eventId: "event-3", evidenceId: "evidence-3",
        observedAt: "2026-12-01T10:02:00.000Z" });
      // A later submitted native version cannot alter a review anchored to an earlier receipt.
      expect(later.versionId).not.toBe(incoming.versionId);
      expect(await discover()).toEqual({ ...initial, retainedWindow: "bounded_prior_document_versions", windowTruncated: false });
      // Historical digest uses the submission-time title and folder, not mutable
      // document metadata. The native writer must preserve both selected versions.
      const beforeMove = await detail(f.svc);
      const historical = await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, previous.versionId);
      const historicalIncoming = await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, incoming.versionId);
      const destination = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
        [orgId, projectId, `Runtime candidate destination ${randomUUID()}`, folderId]
      )).rows[0].id;
      await f.svc.updateKnowledgeDocument(projectId, actor, documentId, {
        title: "Renamed runtime candidate draft", expectedRevision: beforeMove.editRevision
      }, machine);
      await f.svc.moveKnowledgeDocument(projectId, actor, documentId, { folderId: destination });
      expect(await detail(f.svc)).toMatchObject({ title: "Renamed runtime candidate draft", folderId: destination, status: "draft" });
      expect(await reader().reviewForHuman(projectId, actor, human, incoming, [previous])).toEqual(initial);
      expect(await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, previous.versionId)).toEqual(historical);
      expect(await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, incoming.versionId)).toEqual(historicalIncoming);
      expect(await discover()).toEqual({ ...initial, retainedWindow: "bounded_prior_document_versions", windowTruncated: false });
      expect(await reader().reviewRetainedHistoryForHuman(projectId, actor, human,
        { documentId: otherDocumentId, versionId: incoming.versionId }))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });

      // A current selected body can be small while another historical representation field
      // exceeds the full snapshot budget. Native writer retains that submission; neither
      // explicit selection nor automatic history may silently drop it.
      const hugeObservation = { ...next, eventId: "event-4", evidenceId: "evidence-4",
        observedAt: "2026-12-01T10:03:00.000Z" };
      const hugeDraft = await detail(f.svc);
      await f.svc.updateKnowledgeDocument(projectId, actor, documentId, {
        expectedRevision: hugeDraft.editRevision, contentText: body(hugeObservation),
        contentHtml: "<p>" + "x".repeat(65_537) + "</p>"
      }, machine);
      const hugeSaved = await detail(f.svc);
      const hugeVersion = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, {
        expectedRevision: hugeSaved.editRevision, submissionKey: randomUUID()
      }, machine);
      const hugeRef = { documentId, versionId: hugeVersion.id };
      expect(hugeVersion.contentText).toBe(body(hugeObservation));
      expect(hugeVersion.contentHtml.length).toBeGreaterThan(65_536);
      const afterHuge = await detail(f.svc);
      const newestObservation = { ...next, eventId: "event-5", evidenceId: "evidence-5",
        observedAt: "2026-12-01T10:04:00.000Z" };
      await f.svc.updateKnowledgeDocument(projectId, actor, documentId, {
        expectedRevision: afterHuge.editRevision, contentText: body(newestObservation), contentHtml: "<p>Bounded</p>"
      }, machine);
      const newestSaved = await detail(f.svc);
      const newestVersion = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, {
        expectedRevision: newestSaved.editRevision, submissionKey: randomUUID()
      }, machine);
      const newestRef = { documentId, versionId: newestVersion.id };
      expect(await reader().reviewForHuman(projectId, actor, human, newestRef, [later])).toMatchObject({
        status: "candidate_only", historyCompleteness: "unknown" });
      expect(await reader().reviewForHuman(projectId, actor, human, newestRef, [hugeRef]))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });
      expect(await reader().reviewRetainedHistoryForHuman(projectId, actor, human, newestRef))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });
      expect(await reader().reviewRetainedHistoryForHuman(projectId, actor, human, hugeRef))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });
      expect(await discover()).toEqual({ ...initial, retainedWindow: "bounded_prior_document_versions", windowTruncated: false });
      await expect(reader().reviewRetainedHistoryForHuman(projectId, actor, machine, incoming)).rejects.toMatchObject({ status: 403 });
      expect(await reader().reviewForHuman(projectId, actor, human, incoming,
        [{ documentId: otherDocumentId, versionId: previous.versionId }]))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });
      await expect(reader().reviewForHuman(projectId, actor, machine, incoming, [previous])).rejects.toMatchObject({ status: 403 });
      await setup.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [projectId, actor]);
      try {
        await expect(reader().reviewForHuman(projectId, actor, human, incoming, [previous])).rejects.toMatchObject({ status: 403 });
        await expect(discover()).rejects.toMatchObject({ status: 403 });
      } finally {
        await setup.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')", [projectId, actor]);
      }
      // Fixture simulates the native archive state; historical bytes still exist
      // but this purpose must not return an archived document's candidate.
      await setup.query("UPDATE knowledge_documents SET is_deleted=true, deleted_at=now() WHERE id=$1", [documentId]);
      expect(await reader().reviewForHuman(projectId, actor, human, incoming, [previous]))
        .toEqual({ status: "unavailable", reason: "selection_unavailable" });
      expect(await discover()).toEqual({ status: "unavailable", reason: "selection_unavailable" });
      expect((await state()).versions.filter(v=>v.snapshot_kind==="submitted")).toHaveLength(5);
      // An archived version cannot be rediscovered through the new project scan.
      let archiveCursor:string|null=null;
      let archivePages=0;
      do {
        const page=await reader().searchForHuman(projectId,actor,human,{subjectId:first.subjectId,
          bindingId:first.scope.bindingId,scanLimit:"2",...(archiveCursor?{beforeVersionId:archiveCursor}:{})});
        expect(page.candidates.some(c=>c.documentId===documentId)).toBe(false);
        archiveCursor=page.nextCursor;
        expect(++archivePages).toBeLessThan(100);
      }while(archiveCursor!==null);
    });

    it("refuses semantic, diff and attribution mutation of a submitted native version", async () => {
      const f = service(), doc = await detail(f.svc);
      const snapshot = await f.svc.submitKnowledgeDocument(projectId, actor, documentId, { expectedRevision: doc.editRevision, submissionKey: randomUUID() }, machine);
      const before = await state();
      for (const assignment of ["content_text = 'rewritten'", "changed_summary = 'new meaning'", "snapshot_kind = 'autosave'", `created_by = '${other}'::uuid`]) {
        await expect(setup.query(`UPDATE knowledge_document_versions SET ${assignment} WHERE id = $1`, [snapshot.id])).rejects.toMatchObject({ code: "23514" });
      }
      expect(await state()).toEqual(before);
    });

    it("records an immutable human-reviewed version, and editing resets current reliance without rewriting history", async () => {
      await memory();
      const f = service(), before = await detail(f.svc);
      const approved = await f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: before.editRevision }, human);
      expect(approved.reviewedVersionId).toBeTruthy();
      const receipt = await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, approved.reviewedVersionId);
      expect(receipt).toMatchObject({ snapshotKind: "approved", contentText: "Initial body", createdBy: actor });
      expect(receipt.snapshotMetadata).toMatchObject({ expectedRevision: before.editRevision, actorKind: "human_session", authority: "ai_memory_review" });
      await update(f.svc, "New unreviewed content");
      expect((await state()).doc).toMatchObject({ status: "draft", reviewed_by: null, reviewed_at: null, reviewed_version_id: null });
      expect(await f.svc.getKnowledgeDocumentVersion(projectId, actor, documentId, approved.reviewedVersionId)).toEqual(receipt);
      const history = await f.svc.getKnowledgeDocumentHistory(projectId, actor, documentId);
      expect(history.events.some((entry) => /^Approved exact version /.test(entry.changedSummary ?? ""))).toBe(true);
    });

    it("uses one receipt and one mandatory audit for concurrent exact duplicate human decisions", async () => {
      await memory();
      const f = service(); f.activity.mockRestore();
      const before = await detail(f.svc);
      const decide = () => f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: before.editRevision }, human);
      const [first, second] = await Promise.all([decide(), decide()]);
      expect(second.reviewedVersionId).toBe(first.reviewedVersionId);
      expect((await state()).versions.filter((v) => v.snapshot_kind === "approved")).toHaveLength(1);
      const audits = await setup.query("SELECT diff FROM audit_logs WHERE project_id = $1 AND entity_id = $2 AND action = 'approved'", [projectId, documentId]);
      expect(audits.rows).toHaveLength(1);
      expect(audits.rows[0].diff.versionId).toBe(first.reviewedVersionId);
    });

    it("rejects a stale review and machine review with every native row unchanged", async () => {
      await memory();
      const f = service(), old = await detail(f.svc);
      await update(f.svc, "Changed before decision");
      const before = await state();
      await expect(f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: old.editRevision }, human)).rejects.toBeInstanceOf(ConflictException);
      await expect(f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: old.editRevision }, machine)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await state()).toEqual(before);
    });

    it("rolls back snapshot, current review and audit together if the mandatory audit fails", async () => {
      await memory();
      let reachedAudit = false;
      const observed = observedPool(async (sql, _values, _result, raw) => {
        if (/INSERT INTO audit_logs/.test(sql)) { reachedAudit = true; await raw("SELECT 1 / 0"); }
      });
      const f = service(observed); f.activity.mockRestore();
      const current = await detail(f.svc), before = await state();
      try {
        await expect(f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: current.editRevision }, human)).rejects.toMatchObject({ code: "22012" });
        expect(reachedAudit).toBe(true);
        expect(await state()).toEqual(before);
        expect((await setup.query("SELECT id FROM audit_logs WHERE entity_id = $1 AND action = 'approved'", [documentId])).rows).toHaveLength(0);
        expect(f.embedding).not.toHaveBeenCalled();
      } finally { await observed.end(); }
    });

    it("rechecks a revoked review role after waiting on the real document lock", async () => {
      await memory();
      const f = service(), current = await detail(f.svc), blocker = new Client({ connectionString: url });
      await blocker.connect(); await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`kb-doc-version:${documentId}`]);
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const decision = f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: current.editRevision }, human).then(() => null, (error: unknown) => error);
      try {
        await waitForBlocker(pid);
        await blocker.query("UPDATE project_members SET role = 'qa_engineer' WHERE project_id = $1 AND user_id = $2", [projectId, actor]);
        const before = await state();
        await blocker.query("COMMIT");
        expect(await decision).toBeInstanceOf(ForbiddenException);
        expect(await state()).toEqual(before);
      } finally { await blocker.query("ROLLBACK"); await decision; await blocker.end(); }
    });

    it("separates legacy approval provenance from exact snapshots and denies type/status bypass", async () => {
      await memory();
      await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [documentId, actor]);
      const f = service();
      expect(await detail(f.svc)).toMatchObject({ reviewBinding: "legacy_unverified", reviewedVersionId: null });
      await expect(f.svc.updateKnowledgeDocument(projectId, actor, documentId, { documentType: "general" })).rejects.toBeInstanceOf(BadRequestException);
      await expect(setup.query("UPDATE knowledge_documents SET document_type = 'general' WHERE id = $1", [documentId])).rejects.toMatchObject({ code: "23514" });
      const candidateId = await seedDocument("General candidate");
      await f.svc.updateKnowledgeDocument(projectId, actor, candidateId, { documentType: "ai_memory", status: "approved" });
      expect((await setup.query("SELECT document_type, status, reviewed_version_id FROM knowledge_documents WHERE id = $1", [candidateId])).rows[0]).toMatchObject({ document_type: "ai_memory", status: "draft", reviewed_version_id: null });
    });

    it("keeps legacy, candidate, foreign-bound and stale memory readable but excludes it from native and keyword AI context", async () => {
      const f = service();
      const marker = `governancereader${randomUUID().replace(/-/g, "")}`;
      // Control every member of the named folder, including the file that has no reviewed version.
      const folderName = `Review sources ${randomUUID()}`;
      const sourceFolder = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
        [orgId, projectId, folderName, folderId]
      )).rows[0].id;
      await setup.query("UPDATE knowledge_documents SET folder_id = $2 WHERE id = $1", [documentId, sourceFolder]);
      const fileId = await seedFile("supporting-note.txt", sourceFolder);
      await f.svc.updateKnowledgeDocument(projectId, actor, documentId, { contentText: marker });
      const rag = new RagRetrievalService(new DatabaseService(pool));
      const native = f.svc as unknown as {
        ragRetrieval: RagRetrievalService;
        knowledgeSnapshot(project: string, ids?: string[], query?: string): Promise<Array<{ citation: { sourceId: string } }>>;
        knowledgeFolderSnapshot(project: string, message: string, keys: string[]): Promise<Array<{ title: string; content: string; citation?: { sourceType: string; sourceId: string } }>>;
        zyraMemoryText(project: string): Promise<string>;
      };
      native.ragRetrieval = rag;
      async function newMemory(title: string) {
        const id = await seedDocument(title, sourceFolder);
        await setup.query("UPDATE knowledge_documents SET document_type = 'ai_memory', content_text = $2 WHERE id = $1", [id, marker]);
        return id;
      }
      async function approve(id: string) {
        const current = await f.svc.getKnowledgeDocument(projectId, actor, id);
        return f.svc.approveAiMemory(projectId, actor, id, { expectedRevision: current.editRevision }, human);
      }
      const legacyId = await newMemory("Zyra AI Memory");
      await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [legacyId, actor]);
      const candidateId = await newMemory("Submitted memory");
      const candidate = await f.svc.getKnowledgeDocument(projectId, actor, candidateId);
      const submission = await f.svc.submitKnowledgeDocument(projectId, actor, candidateId, { expectedRevision: candidate.editRevision, submissionKey: randomUUID() }, machine);
      // A corrupt historical flag/pointer is not a human approval, even with identical content.
      await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now(), reviewed_version_id = $3 WHERE id = $1", [candidateId, actor, submission.id]);
      const exactId = await newMemory("Exactly reviewed memory");
      const exact = await approve(exactId);
      const foreignBoundId = await newMemory("Wrong document binding");
      // V159's lineage constraint now makes the historical corrupt pointer impossible; a document
      // carrying an approval flag but no bound pointer is still readable-as-unverified and excluded.
      await expect(setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now(), reviewed_version_id = $3 WHERE id = $1", [foreignBoundId, actor, exact.reviewedVersionId]))
        .rejects.toMatchObject({ code: "23503" });
      await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1", [foreignBoundId, actor]);
      const staleId = await newMemory("Stale review binding");
      const stale = await approve(staleId);
      await f.svc.updateKnowledgeDocument(projectId, actor, staleId, { contentText: `${marker} changed after review` });
      await setup.query("UPDATE knowledge_documents SET status = 'approved', reviewed_by = $2, reviewed_at = now(), reviewed_version_id = $3 WHERE id = $1", [staleId, actor, stale.reviewedVersionId]);
      const ids = [documentId, legacyId, candidateId, exactId, foreignBoundId, staleId];
      const expected = [documentId, exactId].sort(); // The ordinary draft remains a contextual input.
      const selected = await native.knowledgeSnapshot(projectId, ids, marker);
      const folder = await native.knowledgeFolderSnapshot(projectId, `Read "${folderName}"`, []);
      const keyword = await (rag as unknown as {
        ftsSearch(project: string, table: "knowledge_documents", column: string, query: { terms: string[]; tsquery: string; minMatchedTerms: number }): Promise<Array<{ source_id: string }>>;
      }).ftsSearch(projectId, "knowledge_documents", "content_text", { terms: [marker], tsquery: `'${marker}'`, minMatchedTerms: 1 });
      expect(selected.map((row) => row.citation.sourceId).filter((id) => ids.includes(id)).sort()).toEqual(expected);
      // The folder reader deliberately starts with an id-less heading, not a source citation.
      // Assert that marker separately so a missing citation on an actual document still fails.
      expect(folder[0]).toEqual({ title: `Knowledge base folder: ${folderName}`, content: "" });
      const expectedDocuments = [
        { sourceType: "document", sourceId: exactId, versionId: exact.reviewedVersionId },
        { sourceType: "document", sourceId: documentId }
      ];
      expect(selected.map(row => row.citation)).toEqual(expect.arrayContaining(expectedDocuments));
      const folderSources = folder.slice(1).map(row => row.citation);
      expect(folderSources).toHaveLength(3);
      expect(folderSources).toEqual(expect.arrayContaining([...expectedDocuments, { sourceType: "file", sourceId: fileId }]));
      expect(keyword.find(row => row.source_id === exactId)).toMatchObject({ source_version_id: exact.reviewedVersionId });
      expect(keyword.find(row => row.source_id === documentId)).toMatchObject({ source_version_id: null });
      expect(keyword.map((row) => row.source_id).filter((id) => ids.includes(id)).sort()).toEqual(expected);
      expect(await native.zyraMemoryText(projectId)).toBe("");
      expect(await f.svc.getKnowledgeDocument(projectId, actor, legacyId)).toMatchObject({ contentText: marker, status: "approved", reviewBinding: "legacy_unverified" });
      expect(await f.svc.getKnowledgeDocument(projectId, actor, staleId)).toMatchObject({ contentText: `${marker} changed after review` });
    });

    it("rejects stale ANN chunks after a new exact approval and admits only the matching reviewed text hash", async () => {
      await memory();
      const f = service(), before = await detail(f.svc);
      await f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: before.editRevision }, human);
      const vector = Array.from({ length: RAG_EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
      const embed = jest.spyOn(ragAiAllocation, "embedTexts").mockResolvedValue([vector]);
      const rag = new RagRetrievalService(new DatabaseService(pool)) as unknown as {
        annSearch(project: string, allocation: ragAiAllocation.EmbeddingKeyAllocation, query: string): Promise<Array<{ source_id: string; content: string }>>;
      };
      const allocation: ragAiAllocation.EmbeddingKeyAllocation = { provider: "openai", api_key: "isolated-stub", base_url: null, auth_header_name: null, auth_scheme: null, model: "text-embedding-3-small", dimension: RAG_EMBEDDING_DIMENSION, sendDimensionParam: true };
      const ann = () => rag.annSearch(projectId, allocation, "current memory");
      const chunkId = randomUUID();
      const hash = (text: string) => createHash("sha256").update(text.trim()).digest("hex");
      try {
        await setup.query(`INSERT INTO knowledge_document_chunks (id,organization_id,project_id,source_type,source_id,chunk_index,content,token_count,content_hash,embedding_model,embedding)
          VALUES ($1,$2,$3,'document',$4,0,'Initial body',3,$5,'text-embedding-3-small',$6::vector)`, [chunkId, orgId, projectId, documentId, hash("Initial body"), `[${vector.join(",")}]`]);
        expect((await ann()).find((row) => row.source_id === documentId)?.content).toBe("Initial body");
        const newText = "\u00a0\nCurrent reviewed content\u2029\ufeff";
        await f.svc.updateKnowledgeDocument(projectId, actor, documentId, { contentText: newText });
        const changed = await detail(f.svc);
        expect(changed).toMatchObject({ status: "draft", reviewedVersionId: null });
        expect((await ann()).some((row) => row.source_id === documentId)).toBe(false);
        await f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: changed.editRevision }, human);
        expect((await ann()).some((row) => row.source_id === documentId)).toBe(false); // Index still carries the earlier bytes.
        await setup.query("UPDATE knowledge_document_chunks SET content = $2, content_hash = $3 WHERE id = $1 AND project_id = $4", [chunkId, newText.trim(), hash(newText), projectId]);
        expect((await ann()).find((row) => row.source_id === documentId)?.content).toBe(newText.trim());
      } finally { embed.mockRestore(); }
    });

    it("keeps the human edit/review revision stable across embedding bookkeeping but invalidates actual content changes", async () => {
      await memory();
      const f = service(), before = await detail(f.svc);
      await setup.query("UPDATE knowledge_documents SET embedding_status = 'processing', embedding_content_hash = 'operational-index-state' WHERE id = $1", [documentId]);
      expect((await detail(f.svc)).editRevision).toBe(before.editRevision);
      const approved = await f.svc.approveAiMemory(projectId, actor, documentId, { expectedRevision: before.editRevision }, human);
      await setup.query("UPDATE knowledge_documents SET embedding_status = 'ready', embedding_content_hash = 'new-operational-index-state' WHERE id = $1", [documentId]);
      expect(await detail(f.svc)).toMatchObject({ editRevision: approved.editRevision, status: "approved", reviewedVersionId: approved.reviewedVersionId });
      await update(f.svc, "Actually changed content");
      const changed = await detail(f.svc);
      expect(changed.editRevision).not.toBe(approved.editRevision);
      expect(changed).toMatchObject({ status: "draft", reviewedVersionId: null });
    });
  });


  it.each(["document", "file"] as const)("fences %s publication and delayed failures to the admitted native generation", async sourceType => {
    const db = new DatabaseService(pool);
    const jobs: EmbeddingJobPayload[] = [];
    const add = jest.fn(async (_name: string, payload: EmbeddingJobPayload) => { jobs.push(payload); });
    const producer = new RagIngestionService({ add } as unknown as Queue, db);
    const worker = new RagEmbeddingProcessor(db, new RagChunkingService());
    const sourceId = sourceType === "document" ? documentId : await seedFile();
    const table = sourceType === "document" ? "knowledge_documents" : "knowledge_files";
    const textColumn = sourceType === "document" ? "content_text" : "extracted_text";
    const text = "The unchanged source contains a sufficiently detailed acceptance rule for embedding.";
    await setup.query(`UPDATE ${table} SET ${textColumn}=$2 WHERE id=$1`, [sourceId, text]);
    const before = sourceType === "document" ? await service().svc.getKnowledgeDocument(projectId, actor, sourceId) : null;
    const allocation: ragAiAllocation.EmbeddingKeyAllocation = {
      provider: "openai", api_key: "isolated-stub", base_url: null, auth_header_name: null, auth_scheme: null,
      model: "text-embedding-3-small", dimension: RAG_EMBEDDING_DIMENSION, sendDimensionParam: true
    };
    const resolved = jest.spyOn(ragAiAllocation, "resolveEmbeddingAllocation").mockResolvedValue({ allocation, reason: "Synthetic allocation." });
    const vector = Array.from({ length: RAG_EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
    const embed = jest.spyOn(ragAiAllocation, "embedTexts").mockResolvedValue([vector]);
    const input = { organizationId: orgId, projectId, sourceType, sourceId, reason: "updated" as const };
    const job = (data: EmbeddingJobPayload) => ({ name: RAG_EMBEDDING_JOB_NAME, data, attemptsMade: 3, opts: { attempts: 3 } }) as Job<EmbeddingJobPayload>;
    const read = async () => (await setup.query(`SELECT embedding_status,embedding_content_hash,embedding_queued_at::text AS queued
      FROM ${table} WHERE id=$1 AND project_id=$2`, [sourceId, projectId])).rows[0];
    const index = async () => (await setup.query("SELECT * FROM knowledge_document_chunks WHERE project_id=$1 AND source_type=$2 AND source_id=$3 ORDER BY chunk_index", [projectId, sourceType, sourceId])).rows;
    let entered!: () => void, release!: (value: number[][]) => void;
    const enteredProvider = new Promise<void>(r => { entered = r; });
    const oldResponse = new Promise<number[][]>(r => { release = r; });
    let older: Promise<void> | undefined;
    try {
      await producer.enqueueEmbedding({ ...input, organizationId: randomUUID() });
      expect(add).not.toHaveBeenCalled();
      await producer.enqueueEmbedding(input);
      expect(jobs).toHaveLength(1);
      embed.mockImplementationOnce(async () => { entered(); return oldResponse; });
      older = worker.process(job(jobs[0]));
      await Promise.race([enteredProvider, older.then(() => { throw new Error("Old knowledge job never reached provider"); })]);
      const first = await read();
      expect(first.embedding_status).toBe("processing");
      await producer.enqueueEmbedding(input); // same bytes, a different admitted generation
      expect(jobs).toHaveLength(2);
      expect(jobs[1].generation).not.toBe(jobs[0].generation);
      expect((await read()).queued).not.toBe(first.queued);
      await worker.onFailed(job(jobs[0]));
      expect((await read()).embedding_status).toBe("queued");
      await worker.process(job(jobs[1]));
      const ready = await read(), stored = await index();
      expect(ready.embedding_status).toBe("ready");
      expect(stored).toHaveLength(1);
      release([vector]); await older;
      await worker.onFailed(job(jobs[0])); await worker.onFailed(job(jobs[1]));
      expect(await read()).toEqual(ready);
      expect(await index()).toEqual(stored);
      // Same text, compatible complete index: recover ready without another provider request.
      await producer.enqueueEmbedding(input);
      await worker.process(job(jobs[2]));
      expect(embed).toHaveBeenCalledTimes(2);
      expect((await read()).embedding_status).toBe("ready");
      expect(await index()).toEqual(stored);
      // Same text, incompatible model: explicit new admission regenerates its index.
      resolved.mockResolvedValue({ allocation: { ...allocation, provider: "mistral", model: "mistral-embed", sendDimensionParam: false }, reason: "Synthetic model switch." });
      await producer.enqueueEmbedding(input);
      await worker.process(job(jobs[3]));
      expect(embed).toHaveBeenCalledTimes(3);
      expect((await index()).map(row => row.embedding_model)).toEqual(["mistral-embed"]);
      if (before) expect((await service().svc.getKnowledgeDocument(projectId, actor, sourceId)).editRevision).toBe(before.editRevision);
    } finally {
      release([vector]);
      if (older) await older.catch(() => undefined);
      embed.mockRestore(); resolved.mockRestore();
      await setup.query("DELETE FROM knowledge_document_chunks WHERE project_id=$1 AND source_type=$2 AND source_id=$3", [projectId, sourceType, sourceId]);
    }
  }, 15000);

  it("requires explicit processing admission for every native or prospective knowledge document type", async () => {
    // A derived relation qualifies future/unknown types without weakening the installed
    // native document-type constraint or inserting an unadmitted document.
    const types = ["general", "requirement_note", "test_data_note", "api_note", "release_note", "skill",
      "ai_memory", "user_manual", "policy", "architecture", "security_control", "unknown_future_type", null];
    const rows = (await setup.query<{ document_type: string | null; embedding_allowed: boolean; ordinary_context_allowed: boolean }>(
      `SELECT d.document_type, COALESCE(${KNOWLEDGE_DOCUMENT_EMBEDDING_TYPE_SQL}, false) AS embedding_allowed,
        COALESCE(${knowledgeDocumentOrdinaryAiContextTypeSql("d")}, false) AS ordinary_context_allowed
        FROM unnest($1::text[]) WITH ORDINALITY AS d(document_type, ordinal) ORDER BY d.ordinal`, [types]
    )).rows;
    expect(rows).toEqual(types.map((document_type, i) => ({
      document_type, embedding_allowed: i < 7, ordinary_context_allowed: i < 6
    })));
    expect(types.map(isKnowledgeDocumentEmbeddingType)).toEqual(rows.map(row => row.embedding_allowed));
  });

  it("admits only current document/file ANN text and refuses mismatched project and organization identities", async () => {
    // Use the real existing source reader with only the query embedding provider stubbed.
    const vector = Array.from({ length: RAG_EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
    const embed = jest.spyOn(ragAiAllocation, "embedTexts").mockResolvedValue([vector]);
    const service = new RagRetrievalService(new DatabaseService(pool));
    const rag = service as unknown as {
      ftsSearch(...args: unknown[]): Promise<unknown[]>;
      annSearch(project: string, allocation: ragAiAllocation.EmbeddingKeyAllocation, query: string): Promise<Array<{ source_id: string; content: string }>>;
      annSearchTestcases(project: string, allocation: ragAiAllocation.EmbeddingKeyAllocation, query: string): Promise<Array<{ testcase_id: string }>>;
    };
    const allocation: ragAiAllocation.EmbeddingKeyAllocation = {
      provider: "openai", api_key: "isolated-stub", base_url: null, auth_header_name: null, auth_scheme: null,
      model: "text-embedding-3-small", dimension: RAG_EMBEDDING_DIMENSION, sendDimensionParam: true
    };
    const hash = (value: string) => createHash("sha256").update(value.trim()).digest("hex");
    const fileId = await seedFile();
    const foreignProject = (await setup.query<{ id: string }>(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'RAGFOREIGN','RAG foreign scope') RETURNING id", [orgId]
    )).rows[0].id;
    const foreignFolder = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders(organization_id,project_id,name,is_root) VALUES ($1,$2,'Foreign',true) RETURNING id",
      [orgId, foreignProject]
    )).rows[0].id;
    const foreignFile = (await seedMedia({ status: "pending", project: foreignProject, folder: foreignFolder })).id;
    const foreignCase = (await setup.query<{ id: string }>(
      "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'FOREIGN-RAG-1','Foreign case') RETURNING id",
      [foreignProject]
    )).rows[0].id;
    const chunkIds: string[] = [];
    async function chunk(sourceType: "document" | "file", sourceId: string, text: string, organizationId = orgId, index = 0) {
      const id = randomUUID();
      await setup.query(`INSERT INTO knowledge_document_chunks
        (id,organization_id,project_id,source_type,source_id,chunk_index,content,token_count,content_hash,embedding_model,embedding)
        VALUES ($1,$2,$3,$4,$5,$6,$7,3,$8,'text-embedding-3-small',$9::vector)`,
        [id, organizationId, projectId, sourceType, sourceId, index, text.trim(), hash(text), `[${vector.join(",")}]`]);
      chunkIds.push(id);
      return id;
    }
    const rows = () => rag.annSearch(projectId, allocation, "initial");
    const currentText = "\u00a0\nFresh changed content\u2029\ufeff";
    try {
      await setup.query("UPDATE knowledge_files SET extracted_text='Initial body' WHERE id=ANY($1::uuid[])", [[fileId, foreignFile]]);
      const docChunk = await chunk("document", documentId, "Initial body");
      const fileChunk = await chunk("file", fileId, "Initial body");
      await chunk("file", foreignFile, "Initial body");
      await chunk("document", documentId, "Initial body", randomUUID(), 1);
      const before = await rows();
      expect(before.filter(row => row.source_id === documentId)).toEqual([
        expect.objectContaining({ source_id: documentId, content: "Initial body" })
      ]);
      expect(before.find(row => row.source_id === fileId)?.content).toBe("Initial body");
      expect(before.some(row => row.source_id === foreignFile)).toBe(false);
      await setup.query("UPDATE knowledge_documents SET content_text=$2 WHERE id=$1", [documentId, currentText]);
      await setup.query("UPDATE knowledge_files SET extracted_text=$2 WHERE id=$1", [fileId, currentText]);
      // Even stale operational bookkeeping cannot make the earlier chunk current.
      await setup.query("UPDATE knowledge_documents SET embedding_content_hash=$2, embedding_status='ready' WHERE id=$1",
        [documentId, hash("Initial body")]);
      const stale = await rows();
      expect(stale.some(row => row.source_id === documentId || row.source_id === fileId)).toBe(false);
      // Refresh only the ordinary document. Leave the file stale and the foreign
      // parent deliberately mismatched while both keyword branches are unavailable.
      // The actual ANN SQL, fusion and diagnostic path must preserve current evidence only.
      await setup.query("UPDATE knowledge_document_chunks SET content=$3,content_hash=$4 WHERE project_id=$1 AND id=ANY($2::uuid[])",
        [projectId, [docChunk], currentText.trim(), hash(currentText)]);
      const resolved = jest.spyOn(ragAiAllocation, "resolveEmbeddingAllocation")
        .mockResolvedValue({ allocation, reason: "Synthetic allocation." });
      const fts = jest.spyOn(rag, "ftsSearch").mockRejectedValue(new Error("Synthetic keyword query failure."));
      try {
        const partial = await service.retrieveWithDiagnostics(projectId, "fresh changed content");
        expect(resolved).toHaveBeenCalledWith(expect.any(DatabaseService), projectId);
        expect(fts).toHaveBeenCalledTimes(2);
        expect(partial.semanticSearchRan).toBe(true);
        expect(partial.reason).toContain("Document keyword search unavailable.");
        expect(partial.reason).toContain("File keyword search unavailable.");
        expect(partial.reason).not.toContain("Synthetic keyword query failure.");
        const matching = partial.items.filter(item => item.citation.sourceId === documentId);
        expect(matching).toHaveLength(1);
        expect(matching[0].content).toContain(currentText.trim());
        expect(matching[0].content).not.toContain("Initial body");
        expect(partial.items.some(item => item.citation.sourceId === fileId ||
          item.citation.sourceId === foreignFile)).toBe(false);
      } finally {
        fts.mockRestore();
        resolved.mockRestore();
      }
      // Restore the valid file positive control independently of the fault.
      await setup.query("UPDATE knowledge_document_chunks SET content=$3,content_hash=$4 WHERE project_id=$1 AND id=ANY($2::uuid[])",
        [projectId, [fileChunk], currentText.trim(), hash(currentText)]);
      const refreshed = await rows();
      expect(refreshed.find(row => row.source_id === documentId)?.content).toBe(currentText.trim());
      expect(refreshed.find(row => row.source_id === fileId)?.content).toBe(currentText.trim());
      expect(refreshed.some(row => row.source_id === foreignFile)).toBe(false);
      // A model switch must not compare old model coordinates just because the dimensions
      // and current source text match. A same-model neighbor remains independently valid.
      await setup.query("UPDATE knowledge_document_chunks SET embedding_model='mistral-embed' WHERE project_id=$1 AND id=$2", [projectId, docChunk]);
      const switched = await rows();
      expect(switched.some(row => row.source_id === documentId)).toBe(false);
      expect(switched.find(row => row.source_id === fileId)?.content).toBe(currentText.trim());
      const otherModel = await rag.annSearch(projectId, { ...allocation, provider: "mistral", model: "mistral-embed", sendDimensionParam: false }, "initial");
      expect(otherModel.find(row => row.source_id === documentId)?.content).toBe(currentText.trim());
      expect(otherModel.some(row => row.source_id === fileId)).toBe(false);
      await setup.query(`INSERT INTO testcase_embeddings(project_id,testcase_id,content_hash,embedding_model,embedding)
        VALUES ($1,$2,$3,'text-embedding-3-small',$4::vector)`, [projectId, foreignCase, hash("Foreign case"), `[${vector.join(",")}]`]);
      expect((await rag.annSearchTestcases(projectId, allocation, "foreign")).some(row => row.testcase_id === foreignCase)).toBe(false);
      const ownCase = (await setup.query<{ id: string }>(
        "INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'OWN-RAG-MODEL-1','Own case') RETURNING id", [projectId]
      )).rows[0].id;
      try {
        await setup.query(`INSERT INTO testcase_embeddings(project_id,testcase_id,content_hash,embedding_model,embedding)
          VALUES ($1,$2,$3,'mistral-embed',$4::vector)`, [projectId, ownCase, hash("Own case"), `[${vector.join(",")}]`]);
        expect((await rag.annSearchTestcases(projectId, allocation, "own")).some(row => row.testcase_id === ownCase)).toBe(false);
        expect((await rag.annSearchTestcases(projectId, { ...allocation, provider: "mistral", model: "mistral-embed", sendDimensionParam: false }, "own")).some(row => row.testcase_id === ownCase)).toBe(true);
        await setup.query("UPDATE testcase_embeddings SET embedding_model=$3 WHERE project_id=$1 AND testcase_id=$2", [projectId, ownCase, allocation.model]);
        expect((await rag.annSearchTestcases(projectId, allocation, "own")).some(row => row.testcase_id === ownCase)).toBe(true);
      } finally {
        await setup.query("DELETE FROM testcases WHERE project_id=$1 AND id=$2", [projectId, ownCase]);
      }
    } finally {
      embed.mockRestore();
      await setup.query("DELETE FROM knowledge_document_chunks WHERE project_id=$1 AND id=ANY($2::uuid[])", [projectId, chunkIds]);
      await setup.query("DELETE FROM testcase_embeddings WHERE project_id=$1 AND testcase_id=$2", [projectId, foreignCase]);
    }
  });

  it("rechecks a folder under a lock so a concurrent delete cannot strand a newly created document", async () => {
    const target = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name) VALUES ($1,$2,$3) RETURNING id",
      [orgId, projectId, `Race folder ${randomUUID()}`]
    )).rows[0].id;
    const blocker = new Client({ connectionString: url });
    const f = service();
    // The fixture default returns `{}`; the create needs the real organization for its INSERT, and
    // with it the pre-fix INSERT blocks on the folder FK and then lands in the deleted folder.
    (f.svc.requireProjectAccess as unknown as jest.Mock).mockResolvedValue({ id: projectId, organization_id: orgId });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query("SELECT id FROM knowledge_folders WHERE id = $1 FOR UPDATE", [target]);
      // The preflight read has already passed; only the locked recheck in the create transaction
      // can see the folder being deleted underneath it. Attach the rejection handler immediately
      // so a failed wait cannot leave an unhandled rejection behind.
      const create = f.svc.createKnowledgeDocument(projectId, actor, {
        folderId: target, title: `Race create ${randomUUID()}`,
        contentText: "Body", contentHtml: "<p>Body</p>", contentJson: json("Body")
      }).then(() => null, (error) => error);
      await waitForBlocker(pid);
      await blocker.query("UPDATE knowledge_folders SET is_deleted = true WHERE id = $1", [target]);
      await blocker.query("COMMIT");
      expect(await create).toMatchObject({ status: 404 });
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_documents WHERE folder_id = $1", [target])).rows[0].n).toBe(0);
      expect(f.activity).not.toHaveBeenCalled();
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      await blocker.end();
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [target]);
    }
  });

  it("rolls back the created document when its audit insert fails", async () => {
    let failed = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!failed && /INSERT INTO audit_logs/.test(sql)) {
        failed = true;
        await raw("SELECT 1 / 0");
      }
    });
    const svc = makeLegacy(new DatabaseService(observed));
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: projectId, organization_id: orgId } as never);
    const title = `Audit failure ${randomUUID()}`;
    try {
      await expect(svc.createKnowledgeDocument(projectId, actor, { folderId, title, contentText: "Body" }))
        .rejects.toMatchObject({ code: "22012" });
      expect(failed).toBe(true);
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_documents WHERE project_id = $1 AND title = $2", [projectId, title])).rows[0].n).toBe(0);
    } finally {
      await observed.end();
    }
  });

  it("refuses a duplicate whose author loses project membership while waiting on the source", async () => {
    const title = `Duplicate source ${randomUUID()}`;
    await setup.query("UPDATE knowledge_documents SET title = $2 WHERE id = $1", [documentId, title]);
    const f = realService();
    const blocker = new Client({ connectionString: url });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query("SELECT id FROM knowledge_documents WHERE id = $1 FOR UPDATE", [documentId]);
      const duplicate = f.duplicateKnowledgeDocument(projectId, actor, documentId).then(() => null, (error) => error);
      await waitForBlocker(pid);
      await setup.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, actor]);
      await blocker.query("COMMIT");
      expect(await duplicate).toMatchObject({ status: 403 });
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_documents WHERE project_id = $1 AND title = $2", [projectId, `${title} (copy)`])).rows[0].n).toBe(0);
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      await blocker.end();
      await setup.query(
        "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner') ON CONFLICT (project_id,user_id) DO UPDATE SET role = 'owner'",
        [projectId, actor]
      );
      await setup.query("DELETE FROM knowledge_documents WHERE project_id = $1 AND title = $2", [projectId, `${title} (copy)`]);
    }
  });

  it.each(["move revoked", "move scope", "duplicate revoked", "duplicate scope"] as const)(
    "requalifies exact credential for %s after a real source row wait, including durable audit state",
    async scenario => {
      const moving = scenario.startsWith("move"), revoked = scenario.endsWith("revoked");
      const svc = realService(), tokens = new ApiTokenService(new DatabaseService(pool));
      const credential = await tokens.issueToken(actor, projectId, "KB placement authority fixture", ["read", "write"]);
      expect(await tokens.authenticate(credential.token)).toMatchObject({
        tokenId: credential.id, userId: actor, projectId, scopes: ["read", "write"]
      });
      const principal = { kind: "api_token" as const, tokenId: credential.id };
      const target = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
        [orgId, projectId, `Placement authority ${randomUUID()}`, folderId]
      )).rows[0].id;
      const versionId = await seedVersion();
      const documents = async () => (await setup.query(
        "SELECT * FROM knowledge_documents WHERE project_id=$1 ORDER BY id", [projectId])).rows;
      const audits = async () => (await setup.query(
        `SELECT * FROM audit_logs WHERE project_id=$1 AND actor_id=$2
          AND entity_type='knowledge_document' AND action IN ('moved','duplicated') ORDER BY id`,
        [projectId, actor])).rows;
      const authority = async () => (await setup.query(
        `SELECT pm.id AS project_membership_id, om.id AS organization_membership_id, pm.role, u.active_organization_id
          FROM projects p JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2
          JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id=$2
          JOIN users u ON u.id=$2 WHERE p.id=$1`, [projectId, actor])).rows;
      const before = await documents(), beforeState = await state(), beforeAudits = await audits(), beforeAuthority = await authority();
      expect(beforeAuthority).toHaveLength(1);
      expect(beforeState.versions).toMatchObject([{ id: versionId }]);
      const embedding = svc as unknown as { enqueueEmbedding: jest.Mock };
      const mutate = (identity = principal) => moving
        ? svc.moveKnowledgeDocument(projectId, actor, documentId, { folderId: target }, identity)
        : svc.duplicateKnowledgeDocument(projectId, actor, documentId, identity);
      const blocker = new Client({ connectionString: url, statement_timeout: 3000 });
      await blocker.connect();
      try {
        await blocker.query("BEGIN");
        const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await blocker.query("SELECT id FROM knowledge_documents WHERE id=$1 FOR UPDATE", [documentId]);
        const writing = mutate().then(value => ({ value }), (error: unknown) => ({ error }));
        try {
          await waitForBlocker(pid);
          const change = revoked
            ? await blocker.query("DELETE FROM api_tokens WHERE id=$1 AND project_id=$2", [credential.id, projectId])
            : await blocker.query("UPDATE api_tokens SET scopes='read' WHERE id=$1 AND project_id=$2", [credential.id, projectId]);
          expect(change.rowCount).toBe(1);
          await blocker.query("COMMIT");
          expect(await authority()).toEqual(beforeAuthority);
          expect(await writing).toMatchObject({ error: { status: 403 } });
          expect(await documents()).toEqual(before);
          expect(await state()).toEqual(beforeState);
          expect(await audits()).toEqual(beforeAudits);
          expect(embedding.enqueueEmbedding).not.toHaveBeenCalled();
        } finally {
          await blocker.query("ROLLBACK");
          await writing;
        }
      } finally {
        await blocker.end();
      }
      let current = principal;
      if (revoked) {
        expect(await tokens.authenticate(credential.token)).toBeNull();
        const replacement = await tokens.issueToken(actor, projectId, "Replacement placement fixture", ["read", "write"]);
        expect(replacement.id).not.toBe(credential.id);
        current = { kind: "api_token", tokenId: replacement.id };
      } else {
        expect(await tokens.authenticate(credential.token)).toMatchObject({ tokenId: credential.id, scopes: ["read"] });
        expect((await setup.query("UPDATE api_tokens SET scopes='read,write' WHERE id=$1", [credential.id])).rowCount).toBe(1);
      }
      const result = await mutate(current);
      const after = await documents();
      expect(result).toMatchObject({ folderId: moving ? target : folderId, contentText: beforeState.doc.content_text });
      expect((await state()).versions).toEqual(beforeState.versions);
      if (moving) {
        expect(result.id).toBe(documentId);
        expect(after).toHaveLength(before.length);
        expect(after.filter(row => row.id !== documentId)).toEqual(before.filter(row => row.id !== documentId));
        expect((await state()).doc.folder_id).toBe(target);
      } else {
        expect(result.id).not.toBe(documentId);
        expect(after.filter(row => row.id !== result.id)).toEqual(before);
        expect(after).toHaveLength(before.length + 1);
        expect(result.title).toBe(`${beforeState.doc.title} (copy)`);
      }
      expect((await audits()).filter(row => !beforeAudits.some(previous => previous.id === row.id)))
        .toMatchObject([{ entity_id: result.id, action: moving ? "moved" : "duplicated" }]);
      expect(embedding.enqueueEmbedding).toHaveBeenCalledTimes(moving ? 0 : 1);
    }, 15_000
  );

  it("rolls back a document move when its audit insert fails", async () => {
    const target = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Move audit ${randomUUID()}`, folderId]
    )).rows[0].id;
    let failed = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!failed && /INSERT INTO audit_logs/.test(sql)) {
        failed = true;
        await raw("SELECT 1 / 0");
      }
    });
    const svc = realService(observed);
    try {
      await expect(svc.moveKnowledgeDocument(projectId, actor, documentId, { folderId: target }))
        .rejects.toMatchObject({ code: "22012" });
      expect(failed).toBe(true);
      expect((await setup.query("SELECT folder_id FROM knowledge_documents WHERE id = $1", [documentId])).rows[0].folder_id).toBe(folderId);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [target]);
    }
  });

  it("rolls back a folder move when its audit insert fails", async () => {
    const source = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Move source ${randomUUID()}`, folderId]
    )).rows[0].id;
    const target = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Move parent ${randomUUID()}`, folderId]
    )).rows[0].id;
    let failed = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!failed && /INSERT INTO audit_logs/.test(sql)) {
        failed = true;
        await raw("SELECT 1 / 0");
      }
    });
    const svc = realService(observed);
    try {
      await expect(svc.moveKnowledgeFolder(projectId, actor, source, { parentFolderId: target }))
        .rejects.toMatchObject({ code: "22012" });
      expect(failed).toBe(true);
      expect((await setup.query("SELECT parent_folder_id FROM knowledge_folders WHERE id = $1", [source])).rows[0].parent_folder_id).toBe(folderId);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM knowledge_folders WHERE id = ANY($1::uuid[])", [[source, target]]);
    }
  });

  it("rolls back a duplicate when its audit insert fails", async () => {
    const title = `Duplicate audit ${randomUUID()}`;
    await setup.query("UPDATE knowledge_documents SET title = $2 WHERE id = $1", [documentId, title]);
    let failed = false;
    const observed = observedPool(async (sql, _values, _result, raw) => {
      if (!failed && /INSERT INTO audit_logs/.test(sql)) {
        failed = true;
        await raw("SELECT 1 / 0");
      }
    });
    const svc = realService(observed);
    try {
      await expect(svc.duplicateKnowledgeDocument(projectId, actor, documentId))
        .rejects.toMatchObject({ code: "22012" });
      expect(failed).toBe(true);
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_documents WHERE project_id = $1 AND title = $2", [projectId, `${title} (copy)`])).rows[0].n).toBe(0);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM knowledge_documents WHERE project_id = $1 AND title = $2", [projectId, `${title} (copy)`]);
    }
  });

  async function overlap<First, Second>(holdAfter: RegExp, first: (p: Pool) => Promise<First>, second: (p: Pool) => Promise<Second>) {
    let release!: () => void;
    let identify!: (pid: number) => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const paused = new Promise<number>(resolve => { identify = resolve; });
    let held = false;
    const holder = observedPool(async (sql, _values, _result, raw) => {
      if (held || !holdAfter.test(sql)) return;
      held = true;
      identify(Number((await raw("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      await released;
    });
    const application = `kb-waiter-${randomUUID()}`;
    const waiter = new Pool({ connectionString: url, application_name: application, max: 2, connectionTimeoutMillis: 3000 });
    try {
      const holding = first(holder);
      const pid = await Promise.race([paused, holding.then(() => { throw new Error("First writer finished before the pause"); })]);
      const waiting = second(waiter);
      await Promise.race([waitForBlocker(pid, application), waiting.then(() => { throw new Error("Second writer completed without waiting"); })]);
      release();
      return await Promise.all([holding, waiting] as const);
    } finally {
      release();
      await Promise.all([holder.end(), waiter.end()]);
    }
  }

  async function readFolders() {
    return (await setup.query(
      "SELECT id, parent_folder_id, name, is_deleted FROM knowledge_folders WHERE project_id=$1 ORDER BY id", [projectId]
    )).rows;
  }

  async function readCreatedFolderAudits(name: string) {
    return (await setup.query(
      `SELECT entity_id FROM audit_logs WHERE project_id=$1 AND actor_id=$2
       AND entity_type='knowledge_folder' AND action='created' AND entity_name=$3`, [projectId, actor, name]
    )).rows;
  }

  describe("WPB-04 knowledge writes and ancestor deletion", () => {
    const deletingEditor = randomUUID();
    let ancestor: string;
    let destination: string;
    let title: string;

    beforeAll(async () => {
      await setup.query("INSERT INTO users (id,email,name,active_organization_id) VALUES ($1,$2,'Folder editor',$3)",
        [deletingEditor, `kb-folder-${stamp}@tesbo.invalid`, orgId]);
      await setup.query("INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'member')", [orgId, deletingEditor]);
      await setup.query("INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'qa_engineer')", [projectId, deletingEditor]);
    });

    beforeEach(async () => {
      const folderInsert = "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id";
      title = `Race source ${randomUUID()}`;
      ancestor = (await setup.query<{ id: string }>(folderInsert, [orgId, projectId, title + " ancestor", folderId, deletingEditor])).rows[0].id;
      destination = (await setup.query<{ id: string }>(folderInsert, [orgId, projectId, title + " destination", ancestor, deletingEditor])).rows[0].id;
    });

    afterEach(async () => {
      await setup.query("DELETE FROM knowledge_documents WHERE project_id = $1 AND folder_id = $2", [projectId, destination]);
      await setup.query("DELETE FROM knowledge_folders WHERE project_id = $1 AND id = ANY($2::uuid[])", [projectId, [destination, ancestor]]);
    });

    async function prepareSource(operation: "move" | "duplicate") {
      // A copy lands next to the source. A move brings the source in from outside the subtree.
      const initialFolder = operation === "duplicate" ? destination : folderId;
      await setup.query("UPDATE knowledge_documents SET title = $2, folder_id = $3 WHERE id = $1", [documentId, title, initialFolder]);
      const documents = await readDocuments();
      expect(documents.find(doc => doc.id === documentId)).toMatchObject({ folder_id: initialFolder, is_deleted: false });
      expect(documents.find(doc => doc.id === otherDocumentId)).toMatchObject({ folder_id: folderId, is_deleted: false });
      return documents;
    }
    async function readDocuments() {
      return (await setup.query(
        `SELECT id, folder_id, title, content_json, content_html, content_text, is_deleted
         FROM knowledge_documents WHERE project_id = $1 ORDER BY id`, [projectId]
      )).rows;
    }
    async function expectSubtreeDeleted() {
      const result = await setup.query(
        "SELECT is_deleted FROM knowledge_folders WHERE project_id = $1 AND id = ANY($2::uuid[])", [projectId, [ancestor, destination]]
      );
      expect(result.rows).toEqual([{ is_deleted: true }, { is_deleted: true }]);
    }
    async function readAudits() {
      return (await setup.query(
        `SELECT id, entity_id, action FROM audit_logs WHERE project_id = $1 AND actor_id = $2
         AND entity_type = 'knowledge_document' AND action IN ('moved','duplicated') ORDER BY id`, [projectId, actor]
      )).rows;
    }
    function mutateDocument(operation: "move" | "duplicate", dbPool: Pool) {
      const svc = realService(dbPool);
      return operation === "move"
        ? svc.moveKnowledgeDocument(projectId, actor, documentId, { folderId: destination })
        : svc.duplicateKnowledgeDocument(projectId, actor, documentId);
    }
    function deleteAncestor(dbPool: Pool) {
      return realService(dbPool).deleteKnowledgeFolder(projectId, deletingEditor, ancestor);
    }

    it.each(["duplicate", "move"] as const)("refuses %s after a concurrent ancestor deletion without a document or audit write", async operation => {
      const before = await prepareSource(operation);
      const auditsBefore = await readAudits();
      await overlap(/UPDATE knowledge_folders SET is_deleted = true/, deleteAncestor,
        p => expect(mutateDocument(operation, p)).rejects.toMatchObject({ status: 404 }));

      await expectSubtreeDeleted();
      const expected = before.map(doc => doc.id === documentId && operation === "duplicate" ? { ...doc, is_deleted: true } : doc);
      expect(await readDocuments()).toEqual(expected);
      expect(await readAudits()).toEqual(auditsBefore);
    }, 30000);

    it.each(["duplicate", "move"] as const)("cascades the exact result of %s when the ancestor deletion waits", async operation => {
      const before = await prepareSource(operation);
      const [written] = await overlap(/FROM projects p JOIN project_members/, p => mutateDocument(operation, p), deleteAncestor);
      expect(written.folderId).toBe(destination);
      await expectSubtreeDeleted();
      const after = await readDocuments();
      const expectedExisting = before.map(doc => doc.id === documentId ? { ...doc, folder_id: destination, is_deleted: true } : doc);
      if (operation === "duplicate") {
        const source = before.find(doc => doc.id === documentId)!;
        expect(written.id).not.toBe(documentId);
        expect(written.title).toBe(`${title} (copy)`);
        expect(after.find(doc => doc.id === written.id)).toEqual({ ...source, id: written.id, title: written.title, is_deleted: true });
        expect(after.filter(doc => doc.id !== written.id)).toEqual(expectedExisting);
      } else {
        expect(written.id).toBe(documentId);
        expect(after).toEqual(expectedExisting);
      }
      const audits = (await readAudits()).filter(record => record.entity_id === written.id);
      expect(audits.map(record => record.action)).toEqual([operation === "duplicate" ? "duplicated" : "moved"]);
    }, 30000);

    it.each(["delete first", "create first"] as const)("serializes child-folder creation and ancestor deletion: %s", async order => {
      const name = `Child ${randomUUID()}`;
      const before = await readFolders();
      expect(before.find(row => row.id === folderId)).toMatchObject({ is_deleted: false });
      expect(before.find(row => row.id === ancestor)).toMatchObject({ parent_folder_id: folderId, is_deleted: false });
      expect(before.find(row => row.id === destination)).toMatchObject({ parent_folder_id: ancestor, is_deleted: false });
      const expected = before.map(row => row.id === ancestor || row.id === destination ? { ...row, is_deleted: true } : row);
      const create = (p: Pool) => realService(p).createKnowledgeFolder(projectId, actor, { parentFolderId: destination, name });
      if (order === "delete first") {
        await overlap(/UPDATE knowledge_folders SET is_deleted = true/, deleteAncestor, p => expect(create(p)).rejects.toMatchObject({ status: 404 }));
        expect(await readFolders()).toEqual(expected);
        expect(await readCreatedFolderAudits(name)).toEqual([]);
      } else {
        const [child] = await overlap(/INSERT INTO knowledge_folders/, create, deleteAncestor);
        expect(child).toMatchObject({ id: expect.any(String), parentFolderId: destination, name, isDeleted: false });
        expect(before.some(row => row.id === child.id)).toBe(false);
        const after = await readFolders();
        expect(after.find(row => row.id === child.id)).toEqual({ id: child.id, parent_folder_id: destination, name, is_deleted: true });
        expect(after.filter(row => row.id !== child.id)).toEqual(expected);
        expect(await readCreatedFolderAudits(name)).toEqual([{ entity_id: child.id }]);
      }
    }, 30000);
  });

  it("rolls back the created folder and its audit after a native SQL failure in the audit transaction", async () => {
    const name = `Folder audit ${randomUUID()}`;
    const before = await readFolders();
    let insertedId: unknown;
    let auditAttempted = false;
    const observed = observedPool(async (sql, _values, result, raw) => {
      if (/INSERT INTO knowledge_folders/.test(sql)) insertedId = result.rows[0]?.id;
      if (/INSERT INTO audit_logs/.test(sql)) {
        auditAttempted = true;
        await raw("SELECT 1 / 0");
      }
    });
    try {
      await expect(realService(observed).createKnowledgeFolder(projectId, actor, { parentFolderId: folderId, name }))
        .rejects.toMatchObject({ code: "22012" });
      expect(insertedId).toEqual(expect.any(String));
      expect(auditAttempted).toBe(true);
      expect(await readFolders()).toEqual(before);
      expect(await readCreatedFolderAudits(name)).toEqual([]);
    } finally {
      await observed.end();
    }
  });

  it("refuses a waiting folder create after a project owner archives the project", async () => {
    const name = `Archive ${randomUUID()}`;
    const before = await readFolders();
    const archiver = makeLegacy(new DatabaseService(pool));
    try {
      // An independent connection holds the parent row. The writer must pass real active-project
      // access and reach its parent lock before the owner archives through the normal service.
      await overlap(/FROM knowledge_folders WHERE id=\$1 FOR UPDATE/,
        p => new DatabaseService(p).transaction(async client => {
          await client.query("SELECT id FROM knowledge_folders WHERE id=$1 FOR UPDATE", [folderId]);
          await archiver.deleteProjectForUser(actor, projectId);
        }),
        p => expect(makeLegacy(new DatabaseService(p)).createKnowledgeFolder(projectId, actor, { parentFolderId: folderId, name }))
          .rejects.toBeInstanceOf(ForbiddenException));
      expect((await setup.query("SELECT archived_at IS NOT NULL AS archived FROM projects WHERE id=$1", [projectId])).rows)
        .toEqual([{ archived: true }]);
      expect(await readFolders()).toEqual(before);
      expect(await readCreatedFolderAudits(name)).toEqual([]);
    } finally {
      await setup.query("UPDATE projects SET archived_at=NULL WHERE id=$1", [projectId]);
    }
  }, 30000);

  it("preserves the submitted Zyra memory at the root when deletion of its preferred folder wins", async () => {
    // Earlier fixtures in this shared project may already hold a "Zyra AI Memory" document, which
    // would route this call into the append branch instead of the insert this regression targets.
    await setup.query("DELETE FROM knowledge_documents WHERE project_id = $1 AND title = 'Zyra AI Memory'", [projectId]);
    const memoryFolder = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,'AI Memory',$3) RETURNING id",
      [orgId, projectId, folderId]
    )).rows[0].id;
    try {
      const marker = `- Durable memory note ${randomUUID()}`;
      await overlap(/UPDATE knowledge_folders SET is_deleted = true/,
        p => realService(p).deleteKnowledgeFolder(projectId, actor, memoryFolder),
        p => {
          const svc = realService(p) as unknown as { rememberZyraMemory: (projectId: string, userId: string, entry: string) => Promise<void> };
          return svc.rememberZyraMemory(projectId, actor, marker);
        });
      expect((await setup.query("SELECT is_deleted FROM knowledge_folders WHERE id = $1", [memoryFolder])).rows)
        .toEqual([{ is_deleted: true }]);
      const live = await setup.query(
        "SELECT folder_id, content_text FROM knowledge_documents WHERE project_id = $1 AND title = 'Zyra AI Memory' AND is_deleted = false",
        [projectId]
      );
      expect(live.rows).toEqual([{ folder_id: folderId, content_text: expect.stringContaining(marker) }]);
    } finally {
      await setup.query("DELETE FROM knowledge_documents WHERE project_id = $1 AND title = 'Zyra AI Memory'", [projectId]);
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [memoryFolder]);
    }
  }, 30000);

  it("refuses to restore a child folder while its parent remains deleted", async () => {
    const parent = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Restore parent ${randomUUID()}`, folderId]
    )).rows[0].id;
    const child = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Restore child ${randomUUID()}`, parent]
    )).rows[0].id;
    const f = service();
    try {
      await f.svc.deleteKnowledgeFolder(projectId, actor, parent);
      const restore = f.svc.restoreKnowledgeFolder(projectId, actor, child).then(() => null, (error) => error);
      expect(await restore).toMatchObject({ status: 400 });
      expect((await setup.query("SELECT is_deleted FROM knowledge_folders WHERE id = $1", [child])).rows[0].is_deleted).toBe(true);
    } finally {
      await setup.query("DELETE FROM knowledge_folders WHERE id = ANY($1::uuid[])", [[child, parent]]);
    }
  });

  it("refuses to restore a file while its folder remains deleted", async () => {
    const folder = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `File restore folder ${randomUUID()}`, folderId]
    )).rows[0].id;
    const fileId = await seedFile(`restore-${randomUUID()}.txt`, folder);
    const f = fileService();
    try {
      await f.svc.deleteKnowledgeFolder(projectId, actor, folder);
      const restore = f.svc.restoreKnowledgeFile(projectId, actor, fileId).then(() => null, (error) => error);
      expect(await restore).toMatchObject({ status: 400 });
      expect((await setup.query("SELECT is_deleted FROM knowledge_files WHERE id = $1", [fileId])).rows[0].is_deleted).toBe(true);
    } finally {
      await setup.query("DELETE FROM knowledge_files WHERE id = $1", [fileId]);
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [folder]);
    }
  });

  it("rechecks a file move destination so a concurrent delete cannot strand the file", async () => {
    const target = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `File target ${randomUUID()}`, folderId]
    )).rows[0].id;
    const fileId = await seedFile();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const acquiring = new Promise<void>((resolve) => { acquired = resolve; });
    let paused = false;
    const observed = observedPool(async (sql) => {
      if (!paused && /UPDATE knowledge_folders SET is_deleted = true/.test(sql)) {
        paused = true;
        acquired();
        await released;
      }
    });
    const deleting = service(observed);
    const f = fileService();
    try {
      const deletion = deleting.svc.deleteKnowledgeFolder(projectId, actor, target).then(() => null, (error) => error);
      await acquiring;
      const move = f.svc.moveKnowledgeFile(projectId, actor, fileId, { folderId: target }).then(() => null, (error) => error);
      await waitForAnyLockWait();
      release();
      expect(await deletion).toBeNull();
      expect(await move).toMatchObject({ status: 404 });
      expect((await setup.query("SELECT folder_id FROM knowledge_files WHERE id = $1", [fileId])).rows[0].folder_id).toBe(folderId);
    } finally {
      release();
      await observed.end();
      await setup.query("DELETE FROM knowledge_files WHERE id = $1", [fileId]);
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [target]);
    }
  });

  it("never compensates a committed upload merely because COMMIT acknowledgement is lost", async () => {
    const name = `commit-ack-${randomUUID()}.txt`;
    let committed = false;
    // The real PostgreSQL COMMIT completes first; only delivery of its result to the
    // application is fault-injected. This is not a real network or storage outage.
    const observed = observedPool(async (sql) => {
      if (!committed && sql.trim().toUpperCase() === "COMMIT") {
        committed = true;
        throw new Error("Connection terminated unexpectedly");
      }
    });
    const f = fileService(observed);
    try {
      // Either a reconciled success or an explicit unknown/error response is acceptable
      // here. The persisted row and its referenced object must not diverge.
      await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [{
        buffer: Buffer.from("upload body"), originalname: name, mimetype: "text/plain", size: 11
      }]).then(() => null, () => null);
      expect(committed).toBe(true);
      const storedKey = f.storage.put.mock.calls[0]?.[0];
      expect(storedKey).toBeTruthy();
      const actual = await setup.query(
        "SELECT storage_key,is_deleted FROM knowledge_files WHERE project_id = $1 AND storage_key = $2",
        [projectId, storedKey]
      );
      expect(actual.rows).toEqual([{ storage_key: storedKey, is_deleted: false }]);
      expect(f.storage.delete).not.toHaveBeenCalledWith(storedKey);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM knowledge_files WHERE project_id = $1 AND original_file_name = $2", [projectId, name]);
    }
  });

  it("retains upload bytes even if an uncertain COMMIT is followed by an absent-row observation", async () => {
    const name = `unknown-commit-${randomUUID()}.txt`;
    let committed = false;
    const observed = observedPool(async (sql, _values, result) => {
      if (!committed && sql.trim().toUpperCase() === "COMMIT") {
        committed = true;
        throw new Error("Connection terminated unexpectedly");
      }
      // Model a reconciliation observation that cannot establish the final outcome:
      // the actual database has committed, but the application's observation is absent.
      // This masks only the lookup result; it is NOT a real PostgreSQL visibility race.
      if (committed && /SELECT id FROM knowledge_files WHERE project_id = \$1 AND storage_key = \$2/.test(sql)) {
        result.rows.length = 0;
        result.rowCount = 0;
      }
    });
    const f = fileService(observed);
    try {
      await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [{
        buffer: Buffer.from("upload body"), originalname: name, mimetype: "text/plain", size: 11
      }]).then(() => null, () => null);
      expect(committed).toBe(true);
      const key = f.storage.put.mock.calls[0]?.[0];
      expect(key).toBeTruthy();
      expect((await setup.query("SELECT storage_key FROM knowledge_files WHERE project_id = $1 AND storage_key = $2", [projectId, key])).rows).toEqual([{ storage_key: key }]);
      expect(f.storage.delete).not.toHaveBeenCalledWith(key);
    } finally {
      await observed.end();
      await setup.query("DELETE FROM knowledge_files WHERE project_id = $1 AND original_file_name = $2", [projectId, name]);
    }
  });

  it("compensates an upload when its transactional audit fails before COMMIT", async () => {
    const name = `precommit-audit-${randomUUID()}.txt`;
    const f = fileService();
    f.activity.mockRejectedValueOnce(new Error("injected audit fault"));
    try {
      await expect(f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [{
        buffer: Buffer.from("upload body"), originalname: name, mimetype: "text/plain", size: 11
      }])).rejects.toThrow("injected audit fault");
      const key = f.storage.put.mock.calls[0]?.[0];
      expect(key).toBeTruthy();
      expect(f.storage.delete).toHaveBeenCalledWith(key);
      expect((await setup.query("SELECT id FROM knowledge_files WHERE project_id = $1 AND storage_key = $2", [projectId, key])).rows).toEqual([]);
    } finally {
      await setup.query("DELETE FROM knowledge_files WHERE project_id = $1 AND original_file_name = $2", [projectId, name]);
    }
  });

  it("compensates a file upload when its destination is deleted before the insert", async () => {
    const target = (await setup.query<{ id: string }>(
      "INSERT INTO knowledge_folders (organization_id,project_id,name,parent_folder_id) VALUES ($1,$2,$3,$4) RETURNING id",
      [orgId, projectId, `Upload target ${randomUUID()}`, folderId]
    )).rows[0].id;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const acquiring = new Promise<void>((resolve) => { acquired = resolve; });
    let paused = false;
    const observed = observedPool(async (sql) => {
      if (!paused && /UPDATE knowledge_folders SET is_deleted = true/.test(sql)) {
        paused = true;
        acquired();
        await released;
      }
    });
    const deleting = service(observed);
    const f = fileService();
    try {
      const deletion = deleting.svc.deleteKnowledgeFolder(projectId, actor, target).then(() => null, (error) => error);
      await acquiring;
      const upload = f.svc.uploadKnowledgeFiles(projectId, actor, target, [{
        buffer: Buffer.from("upload body"), originalname: `upload-${randomUUID()}.txt`, mimetype: "text/plain", size: 11
      }]).then(() => null, (error) => error);
      await waitForAnyLockWait();
      release();
      expect(await deletion).toBeNull();
      expect(await upload).toMatchObject({ status: 404 });
      const storedKey = f.storage.put.mock.calls[0]?.[0];
      expect(storedKey).toBeTruthy();
      expect(f.storage.delete).toHaveBeenCalledWith(storedKey);
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_files WHERE folder_id = $1 AND is_deleted = false", [target])).rows[0].n).toBe(0);
    } finally {
      release();
      await observed.end();
      await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [target]);
    }
  });

  describe("upload request identity", () => {
    const file = (name: string, body = "upload body") => ({
      buffer: Buffer.from(body), originalname: name, mimetype: "text/plain", size: Buffer.byteLength(body)
    });
    const cleanup = (requestKey: string) => setup.query("DELETE FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey]);

    it("replays a fully committed request without writing storage or auditing it twice", async () => {
      const requestKey = randomUUID();
      const name = `replay-${randomUUID()}.txt`;
      const f = fileService();
      try {
        const first = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], requestKey);
        expect(first).toMatchObject({ total: 1, replayed: false });
        expect(f.storage.put).toHaveBeenCalledTimes(1);
        expect(f.activity).toHaveBeenCalledTimes(1);

        const second = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], requestKey);
        expect(second).toMatchObject({ total: 1, replayed: true });
        expect(second.list[0].id).toBe(first.list[0].id);
        expect(f.storage.put).toHaveBeenCalledTimes(1);
        expect(f.activity).toHaveBeenCalledTimes(1);
        expect((await setup.query(
          "SELECT COUNT(*)::int AS n FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2",
          [projectId, requestKey]
        )).rows[0].n).toBe(1);
      } finally {
        await cleanup(requestKey);
      }
    });

    it("refuses the same request key for different content and leaves the committed row untouched", async () => {
      const requestKey = randomUUID();
      const f = fileService();
      try {
        const first = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(`original-${randomUUID()}.txt`)], requestKey);
        const changed = file(`changed-${randomUUID()}.txt`, "different body");
        await expect(f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [changed], requestKey))
          .rejects.toMatchObject({ status: 409, response: { code: "UPLOAD_REQUEST_CONFLICT" } });
        expect(f.storage.put).toHaveBeenCalledTimes(1);
        expect((await setup.query("SELECT id FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey])).rows)
          .toEqual([{ id: first.list[0].id }]);
      } finally {
        await cleanup(requestKey);
      }
    });

    it("treats an identical file under a new request key as a deliberate second upload", async () => {
      const firstKey = randomUUID();
      const secondKey = randomUUID();
      const f = fileService();
      const name = `same-${randomUUID()}.txt`;
      try {
        const first = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], firstKey);
        const second = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], secondKey);
        expect(second).toMatchObject({ total: 1, replayed: false });
        expect(second.list[0].id).not.toBe(first.list[0].id);
        expect(f.storage.put).toHaveBeenCalledTimes(2);
        expect((await setup.query(
          "SELECT COUNT(*)::int AS n FROM knowledge_files WHERE project_id = $1 AND upload_request_key IN ($2,$3)",
          [projectId, firstKey, secondKey]
        )).rows[0].n).toBe(2);
      } finally {
        await cleanup(firstKey);
        await cleanup(secondKey);
      }
    });

    it("resumes a partially committed batch without rewriting its committed position", async () => {
      const requestKey = randomUUID();
      const first = file(`partial-first-${randomUUID()}.txt`);
      const second = file(`partial-second-${randomUUID()}.txt`);
      const f = fileService();
      f.activity.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("injected second-file audit fault"));
      try {
        await expect(f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [first, second], requestKey))
          .rejects.toThrow("injected second-file audit fault");
        const committed = (await setup.query<{ id: string; upload_request_file_index: number }>(
          "SELECT id, upload_request_file_index FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2 ORDER BY upload_request_file_index",
          [projectId, requestKey]
        )).rows;
        expect(committed.map((row) => row.upload_request_file_index)).toEqual([0]);

        const retried = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [first, second], requestKey);
        expect(retried).toMatchObject({ total: 2, replayed: false });
        expect(retried.list[0].id).toBe(committed[0].id);
        expect(retried.list[0].id).not.toBe(retried.list[1].id);
        expect((await setup.query("SELECT id FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2 ORDER BY upload_request_file_index", [projectId, requestKey])).rows)
          .toEqual([{ id: retried.list[0].id }, { id: retried.list[1].id }]);
        // Two initial object writes, one compensated for the refused second file, and only the
        // missing position written on retry.
        expect(f.storage.put).toHaveBeenCalledTimes(3);
        expect(f.storage.delete).toHaveBeenCalledTimes(1);
      } finally {
        await cleanup(requestKey);
      }
    });

    it("retries an upload whose COMMIT acknowledgement was lost without creating a second row", async () => {
      const requestKey = randomUUID();
      const name = `uncertain-retry-${randomUUID()}.txt`;
      let committed = false;
      const observed = observedPool(async (sql) => {
        if (!committed && sql.trim().toUpperCase() === "COMMIT") {
          committed = true;
          throw new Error("Connection terminated unexpectedly");
        }
      });
      const uncertain = fileService(observed);
      try {
        await uncertain.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], requestKey).then(() => null, () => null);
        expect(committed).toBe(true);
        const stored = (await setup.query<{ id: string; storage_key: string }>(
          "SELECT id, storage_key FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2",
          [projectId, requestKey]
        )).rows;
        expect(stored).toHaveLength(1);

        const retry = fileService();
        const replayed = await retry.svc.uploadKnowledgeFiles(projectId, actor, folderId, [file(name)], requestKey);
        expect(replayed).toMatchObject({ total: 1, replayed: true });
        expect(replayed.list[0].id).toBe(stored[0].id);
        expect(retry.storage.put).not.toHaveBeenCalled();
        expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey])).rows[0].n).toBe(1);
      } finally {
        await observed.end();
        await cleanup(requestKey);
      }
    });

    it("refuses to replay a request whose committed file was later deleted", async () => {
      const requestKey = randomUUID();
      const uploaded = file(`deleted-${randomUUID()}.txt`);
      const f = fileService();
      try {
        await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [uploaded], requestKey);
        await setup.query("UPDATE knowledge_files SET is_deleted = true WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey]);
        await expect(f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [uploaded], requestKey))
          .rejects.toMatchObject({ status: 409, response: { code: "UPLOAD_REQUEST_CLOSED" } });
      } finally {
        await cleanup(requestKey);
      }
    });
  });

  it("lets only one of two concurrent same-key uploads create a row", async () => {
    const requestKey = randomUUID();
    const name = `concurrent-${randomUUID()}.txt`;
    const body = { buffer: Buffer.from("upload body"), originalname: name, mimetype: "text/plain", size: 11 };
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const acquiring = new Promise<void>((resolve) => { acquired = resolve; });
    let paused = false;
    const observed = observedPool(async (sql) => {
      if (!paused && /INSERT INTO knowledge_files/.test(sql)) {
        paused = true;
        acquired();
        await released;
      }
    });
    const winner = fileService(observed);
    const loser = fileService();
    try {
      const first = winner.svc.uploadKnowledgeFiles(projectId, actor, folderId, [body], requestKey);
      await acquiring;
      const second = loser.svc.uploadKnowledgeFiles(projectId, actor, folderId, [{ ...body, buffer: Buffer.from("upload body") }], requestKey);
      await waitForAnyLockWait();
      release();
      const [one, two] = await Promise.all([first, second]);
      expect(one.list[0].id).toBe(two.list[0].id);
      expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
      expect((await setup.query("SELECT COUNT(*)::int AS n FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey])).rows[0].n).toBe(1);
      expect(winner.storage.put).toHaveBeenCalledTimes(1);
      expect(loser.storage.put).toHaveBeenCalledTimes(1);
      expect(loser.storage.delete).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await observed.end();
      await setup.query("DELETE FROM knowledge_files WHERE project_id = $1 AND upload_request_key = $2", [projectId, requestKey]);
    }
  });

  describe("knowledge transcription recovery", () => {
    function transcriptionService() {
      const f = fileService();
      jest.spyOn(f.svc as unknown as { zyraAiAllocation: () => Promise<unknown> }, "zyraAiAllocation").mockResolvedValue({
        key: {
          provider: "openai", api_key: "test-key", is_active: true,
          base_url: "https://api.openai.com/v1/audio/transcriptions", auth_header_name: "Authorization", auth_scheme: "Bearer"
        },
        reason: "test allocation"
      });
      const fetchProvider = jest.spyOn(
        f.svc as unknown as { fetchAiProvider: () => Promise<Response> },
        "fetchAiProvider"
      ).mockResolvedValue({ ok: true } as Response);
      jest.spyOn(
        f.svc as unknown as { readAiProviderJson: () => Promise<Record<string, unknown>> },
        "readAiProviderJson"
      ).mockResolvedValue({ text: "recovered transcript" });
      const sweep = (projectIdFilter?: string) => (f.svc as unknown as { resumeInterruptedKnowledgeTranscriptions: (id?: string) => Promise<void> })
        .resumeInterruptedKnowledgeTranscriptions(projectIdFilter);
      const transcribe = (projectId: string, fileId: string, token: string) => (
        f.svc as unknown as {
          transcribeKnowledgeFile: (p: string, f: string, b: Buffer, e: string, m: string, n: string, claimed: boolean, token: string) => Promise<void>
        }
      ).transcribeKnowledgeFile(projectId, fileId, Buffer.from("audio"), "mp3", "audio/mpeg", "meeting.mp3", true, token);
      const embedding = (f.svc as unknown as { enqueueEmbedding: jest.Mock }).enqueueEmbedding;
      return { ...f, fetchProvider, sweep, transcribe, embedding };
    }
    const statuses = async (ids: string[]) => (await setup.query<{ id: string; extraction_status: string; extracted_text: string | null }>(
      "SELECT id, extraction_status, extracted_text FROM knowledge_files WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)",
      [ids]
    )).rows;

    it("claims and finishes pending and abandoned transcriptions exactly once, leaving a live claim alone", async () => {
      const deletedPending = await seedMedia({ status: "pending", deleted: true });
      const abandoned = await seedMedia({ status: "processing", claimedAt: new Date(Date.now() - 60 * 60 * 1000) });
      const live = await seedMedia({ status: "processing", claimedAt: new Date() });
      const liveBefore = (await setup.query("SELECT extraction_claimed_at FROM knowledge_files WHERE id = $1", [live.id])).rows[0];
      const f = transcriptionService();
      try {
        // A deleted pending row is not recovered. Two concurrent sweeps must not both dispatch.
        await Promise.all([f.sweep(projectId), f.sweep(projectId)]);
        await waitFor(async () => (await statuses([abandoned.id])).every((row) => row.extraction_status === "ready"), "abandoned transcription");
        expect(await statuses([deletedPending.id, abandoned.id, live.id])).toEqual([
          { id: deletedPending.id, extraction_status: "pending", extracted_text: null },
          { id: abandoned.id, extraction_status: "ready", extracted_text: "recovered transcript" },
          { id: live.id, extraction_status: "processing", extracted_text: null }
        ]);
        expect(f.fetchProvider).toHaveBeenCalledTimes(1);
        expect(f.storage.getBuffer).toHaveBeenCalledTimes(1);
        expect(f.storage.getBuffer).toHaveBeenCalledWith(abandoned.key);
        expect(f.embedding).toHaveBeenCalledTimes(1);
        expect(f.embedding).toHaveBeenCalledWith(orgId, projectId, "file", abandoned.id, "transcribed");
        expect((await setup.query("SELECT extraction_claimed_at FROM knowledge_files WHERE id = $1", [live.id])).rows[0])
          .toEqual(liveBefore);

        await f.sweep(projectId);
        expect(f.fetchProvider).toHaveBeenCalledTimes(1);
        expect((await setup.query("SELECT extraction_claim_token FROM knowledge_files WHERE id = $1", [abandoned.id])).rows[0].extraction_claim_token).toBeNull();
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = ANY($1::uuid[])", [[deletedPending.id, abandoned.id, live.id]]);
      }
    });

    it("project-scoped recovery cannot claim, read or process another project's file", async () => {
      const otherProject = (await setup.query<{ id: string }>(
        "INSERT INTO projects (organization_id, key, name) VALUES ($1,$2,'Other KB recovery CI') RETURNING id",
        [orgId, `KBO${randomUUID().slice(0, 6)}`.toUpperCase()]
      )).rows[0].id;
      const otherFolder = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,is_root) VALUES ($1,$2,'Knowledge base',true) RETURNING id",
        [orgId, otherProject]
      )).rows[0].id;
      const own = await seedMedia({ status: "pending" });
      const foreign = await seedMedia({ status: "pending", project: otherProject, folder: otherFolder });
      const f = transcriptionService();
      try {
        await f.sweep(projectId);
        await waitFor(async () => (await statuses([own.id])).every((row) => row.extraction_status === "ready"), "own transcription");
        expect(await statuses([foreign.id])).toEqual([{ id: foreign.id, extraction_status: "pending", extracted_text: null }]);
        expect((await setup.query("SELECT extraction_claim_token FROM knowledge_files WHERE id = $1", [foreign.id])).rows[0].extraction_claim_token).toBeNull();
        expect(f.storage.getBuffer).toHaveBeenCalledTimes(1);
        expect(f.storage.getBuffer).toHaveBeenCalledWith(own.key);
        expect(f.storage.getBuffer).not.toHaveBeenCalledWith(foreign.key);
        expect(f.fetchProvider).toHaveBeenCalledTimes(1);
        expect(f.embedding).toHaveBeenCalledWith(orgId, projectId, "file", own.id, "transcribed");
        expect(f.embedding).not.toHaveBeenCalledWith(orgId, otherProject, "file", foreign.id, "transcribed");
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = ANY($1::uuid[])", [[own.id, foreign.id]]);
        await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [otherFolder]);
        await setup.query("DELETE FROM projects WHERE id = $1", [otherProject]);
      }
    });

    it("global recovery with no filter processes eligible files from both projects", async () => {
      const otherProject = (await setup.query<{ id: string }>(
        "INSERT INTO projects (organization_id, key, name) VALUES ($1,$2,'Global KB recovery CI') RETURNING id",
        [orgId, `KBG${randomUUID().slice(0, 6)}`.toUpperCase()]
      )).rows[0].id;
      const otherFolder = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,is_root) VALUES ($1,$2,'Knowledge base',true) RETURNING id",
        [orgId, otherProject]
      )).rows[0].id;
      const own = await seedMedia({ status: "pending" });
      const other = await seedMedia({ status: "pending", project: otherProject, folder: otherFolder });
      const f = transcriptionService();
      try {
        await f.sweep();
        await waitFor(
          async () => (await statuses([own.id, other.id])).every((row) => row.extraction_status === "ready"),
          "global transcriptions"
        );
        // The no-filter sweep is global by contract; assert our two rows are reached rather than
        // assuming the shared CI database contains no other eligible row.
        expect(f.fetchProvider.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(f.storage.getBuffer).toHaveBeenCalledWith(own.key);
        expect(f.storage.getBuffer).toHaveBeenCalledWith(other.key);
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = ANY($1::uuid[])", [[own.id, other.id]]);
        await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [otherFolder]);
        await setup.query("DELETE FROM projects WHERE id = $1", [otherProject]);
      }
    });

    it("off recovery mode does not gate request-triggered upload transcription", async () => {
      const f = fileService(pool, { kbTranscriptionRecoveryMode: "off" });
      const transcribe = jest.spyOn(
        f.svc as unknown as { transcribeKnowledgeFile: (...args: unknown[]) => Promise<void> },
        "transcribeKnowledgeFile"
      ).mockResolvedValue(undefined);
      let fileId = "";
      try {
        const uploaded = await f.svc.uploadKnowledgeFiles(projectId, actor, folderId, [{
          buffer: Buffer.from("audio"), originalname: `upload-${randomUUID()}.mp3`, mimetype: "audio/mpeg", size: 5
        }]);
        fileId = uploaded.list[0].id;
        expect(transcribe).toHaveBeenCalledTimes(1);
        expect(transcribe.mock.calls[0][0]).toBe(projectId);
        expect(transcribe.mock.calls[0][1]).toBe(fileId);
      } finally {
        if (fileId) await setup.query("DELETE FROM knowledge_files WHERE id = $1", [fileId]);
      }
    });

    it("does not recover transcriptions for a deleted file or an archived project", async () => {
      const deleted = await seedMedia({ status: "pending", deleted: true });
      const archivedProject = (await setup.query<{ id: string }>(
        "INSERT INTO projects (organization_id, key, name, archived_at) VALUES ($1,$2,'Archived KB CI',now()) RETURNING id",
        [orgId, `KBA${randomUUID().slice(0, 6)}`.toUpperCase()]
      )).rows[0].id;
      const archivedFolder = (await setup.query<{ id: string }>(
        "INSERT INTO knowledge_folders (organization_id,project_id,name,is_root) VALUES ($1,$2,'Knowledge base',true) RETURNING id",
        [orgId, archivedProject]
      )).rows[0].id;
      const archived = await seedMedia({ status: "pending", project: archivedProject, folder: archivedFolder });
      const f = transcriptionService();
      try {
        await Promise.all([f.sweep(projectId), f.sweep(archivedProject)]);
        expect(f.storage.getBuffer).not.toHaveBeenCalledWith(deleted.key);
        expect(f.storage.getBuffer).not.toHaveBeenCalledWith(archived.key);
        expect(f.fetchProvider).not.toHaveBeenCalled();
        expect(await statuses([deleted.id, archived.id])).toEqual([
          { id: deleted.id, extraction_status: "pending", extracted_text: null },
          { id: archived.id, extraction_status: "pending", extracted_text: null }
        ]);
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = ANY($1::uuid[])", [[deleted.id, archived.id]]);
        await setup.query("DELETE FROM knowledge_folders WHERE id = $1", [archivedFolder]);
        await setup.query("DELETE FROM projects WHERE id = $1", [archivedProject]);
      }
    });

    it("marks a claimed transcription failed when its stored bytes cannot be read", async () => {
      const row = await seedMedia({ status: "pending" });
      const f = transcriptionService();
      f.storage.getBuffer.mockRejectedValueOnce(Object.assign(new Error("object missing"), { code: "ENOENT" }));
      try {
        await f.sweep(projectId);
        expect(await statuses([row.id])).toEqual([{ id: row.id, extraction_status: "failed", extracted_text: null }]);
        expect(f.fetchProvider).not.toHaveBeenCalled();
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = $1", [row.id]);
      }
    });

    it("releases a transient byte-read failure to pending so the next sweep can recover it", async () => {
      const row = await seedMedia({ status: "pending" });
      const f = transcriptionService();
      f.storage.getBuffer.mockRejectedValueOnce(new Error("storage timeout"));
      try {
        await f.sweep(projectId);
        expect(await statuses([row.id])).toEqual([{ id: row.id, extraction_status: "pending", extracted_text: null }]);
        expect(f.fetchProvider).not.toHaveBeenCalled();

        await f.sweep(projectId);
        await waitFor(async () => (await statuses([row.id])).every((item) => item.extraction_status === "ready"), "retried transcription");
        expect(f.fetchProvider).toHaveBeenCalledTimes(1);
        expect((await statuses([row.id]))[0].extracted_text).toBe("recovered transcript");
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = $1", [row.id]);
      }
    });

    it("describes an in-flight transcription as in progress rather than as an unsupported type", () => {
      const f = fileService();
      const content = (f.svc as unknown as { knowledgeFileFallbackContent: (ext: string, status: string) => string })
        .knowledgeFileFallbackContent("mp3", "processing");
      expect(content).toContain("in progress");
      expect(content).not.toContain("no extractable text");
    });

    it("does not record a stale claim owner's failure after a takeover", async () => {
      const row = await seedMedia({ status: "processing", claimedAt: new Date() });
      const staleToken = randomUUID();
      const currentToken = randomUUID();
      await setup.query("UPDATE knowledge_files SET extraction_claim_token = $2 WHERE id = $1", [row.id, currentToken]);
      const recorded = jest.spyOn(aiTrace, "recordStandaloneGeneration").mockResolvedValue(undefined);
      const f = transcriptionService();
      f.fetchProvider.mockRejectedValueOnce(new Error("synthetic provider failure"));
      try {
        await f.transcribe(projectId, row.id, staleToken);
        expect(recorded).not.toHaveBeenCalled();
        expect((await setup.query("SELECT extraction_status, extraction_claim_token FROM knowledge_files WHERE id = $1", [row.id])).rows[0])
          .toEqual({ extraction_status: "processing", extraction_claim_token: currentToken });
      } finally {
        recorded.mockRestore();
        await setup.query("DELETE FROM knowledge_files WHERE id = $1", [row.id]);
      }
    });

    it("does not let a stale claim owner overwrite the row after a takeover", async () => {
      const row = await seedMedia({ status: "processing", claimedAt: new Date() });
      const staleToken = randomUUID();
      const currentToken = randomUUID();
      await setup.query(
        "UPDATE knowledge_files SET extraction_status = 'processing', extraction_claim_token = $2, extraction_claimed_at = now() WHERE id = $1",
        [row.id, staleToken]
      );
      // A later claim owns the row before the stale worker finishes its provider call.
      await setup.query("UPDATE knowledge_files SET extraction_claim_token = $2 WHERE id = $1", [row.id, currentToken]);
      const f = transcriptionService();
      try {
        await f.transcribe(projectId, row.id, staleToken);
        expect(f.fetchProvider).toHaveBeenCalledTimes(1);
        expect(f.embedding).not.toHaveBeenCalled();
        const state = (await setup.query(
          "SELECT extraction_status, extracted_text, extraction_claim_token FROM knowledge_files WHERE id = $1",
          [row.id]
        )).rows[0];
        expect(state).toEqual({ extraction_status: "processing", extracted_text: null, extraction_claim_token: currentToken });
      } finally {
        await setup.query("DELETE FROM knowledge_files WHERE id = $1", [row.id]);
      }
    });
  });
});
