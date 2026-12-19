import { createHash } from "node:crypto";
import { proposalReviewPreviewEnabled } from "../common/testcase-publication.policy";
import { ForbiddenException } from "@nestjs/common";
import { ModelStudioPreview } from "../behavior-graph/model-studio-preview";
import { previewDraftModel } from "../behavior-graph/model-studio-preview.core";
import { hasApprovedMcpToolPermission, onlyReducesMcpAccess, readMcpAccess, validateMcpAccess, RUNTIME_CANDIDATE_DISCOVERY_TOOL, type ProjectMcpAccess } from "./mcp-access";
import { McpController } from "./mcp.controller";
import { McpService } from "./mcp.service";
import { DatabaseService } from "../database/database.service";
import { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import type { ApiTokenContext } from "../common/request.types";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_INSTRUCTIONS, MCP_SERVER_NAME, RpcCode } from "./mcp.types";

/** Minimal LegacyService test double — only the methods the MCP tools call. */
function makeLegacy(overrides: Partial<Record<string, jest.Mock>> = {}) {
  return {
    getProject: jest.fn().mockResolvedValue({ id: "proj-1", name: "Demo" }),
    requireProjectAccess: jest.fn().mockResolvedValue({ id: "proj-1", organization_id: "org-1" }),
    listTestCases: jest.fn().mockResolvedValue({ rows: [{ id: "tc-1" }], total: 1 }),
    createTestCase: jest.fn().mockResolvedValue({ id: "tc-new" }),
    updateTestCase: jest.fn().mockResolvedValue(undefined),
    getTestCase: jest.fn().mockResolvedValue({ id: "tc-1", title: "Updated", suiteId: "suite-current", ownerId: "user-current" }),
    duplicateTestCase: jest.fn().mockResolvedValue({ id: "tc-copy", title: "Original (copy)", suiteId: "suite-1" }),
    bulkUpdateTestCases: jest.fn().mockResolvedValue(undefined),
    executionReport: jest.fn().mockResolvedValue({ filterBy: "overall", filterValue: null, rows: [] }),
    listSuites: jest
      .fn()
      .mockResolvedValue([{ id: "suite-1", parentId: "suite-root", name: "Suite 1", position: 0, testCaseCount: 2, recursiveTestCaseCount: 2 }]),
    createSuite: jest.fn().mockResolvedValue({ id: "suite-new" }),
    updateSuite: jest.fn().mockResolvedValue(undefined),
    listCycles: jest
      .fn()
      .mockResolvedValue([{ id: "cycle-1", name: "Cycle 1", planId: "plan-1", passed: 1, failed: 0, blocked: 0, skipped: 0, untested: 1 }]),
    createCycle: jest.fn().mockResolvedValue({ id: "cycle-new" }),
    createCycleWithTestcasesForUser: jest.fn().mockResolvedValue({
      cycle: { id: "cycle-new" }, requested: 1, added: 1, skipped: 0
    }),
    addCycleTestCases: jest.fn().mockResolvedValue({ requested: 1, added: 1, skipped: 0 }),
    getPlan: jest.fn().mockResolvedValue({ id: "plan-1", projectId: "proj-1", name: "Plan 1" }),
    executions: jest
      .fn()
      .mockResolvedValue([{ id: "ex-1", status: "Untested", title: "Case 1", suiteId: "suite-1" }]),
    updateExecution: jest.fn().mockResolvedValue(undefined),
    testcaseExecutions: jest
      .fn()
      .mockResolvedValue([{ id: "ex-1", status: "Untested", cycleId: "cycle-1", cycleName: "Cycle 1" }]),
    listBugs: jest.fn().mockResolvedValue([{ id: "bug-1", title: "Bug 1" }]),
    getBug: jest.fn().mockResolvedValue({ id: "bug-1", title: "Bug 1", links: [], attachments: [] }),
    createBug: jest.fn().mockResolvedValue({ id: "bug-new" }),
    updateBug: jest.fn().mockResolvedValue({ id: "bug-1", title: "Updated bug", links: [], attachments: [] }),
    addBugLink: jest.fn().mockResolvedValue({ id: "bug-1", title: "Bug 1", links: [{ id: "link-1", testcaseId: "tc-1", cycleId: null }] }),
    removeBugLink: jest.fn().mockResolvedValue({ id: "bug-1", title: "Bug 1", links: [] }),
    requirementMatrix: jest.fn().mockResolvedValue({ rows: [] }),
    searchKnowledgeBase: jest.fn().mockResolvedValue({ list: [], total: 0 }),
    listKnowledgeDocuments: jest.fn().mockResolvedValue({ list: [{ id: "kb-doc-1", title: "Doc 1" }], total: 1 }),
    getKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-1", title: "Doc 1", breadcrumb: [] }),
    createKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-new" }),
    updateKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-1" }),
    moveKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-1" }),
    deleteKnowledgeDocument: jest.fn().mockResolvedValue({ success: true }),
    restoreKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-1", title: "Doc 1", isDeleted: false }),
    getKnowledgeFolderTree: jest.fn().mockResolvedValue({ id: "folder-root", name: "Root", isRoot: true, children: [] }),
    getKnowledgeFolder: jest.fn().mockResolvedValue({ id: "kb-folder-1", name: "Folder 1", breadcrumb: [] }),
    createKnowledgeFolder: jest.fn().mockResolvedValue({ id: "kb-folder-new" }),
    updateKnowledgeFolder: jest.fn().mockResolvedValue({ id: "kb-folder-1" }),
    moveKnowledgeFolder: jest.fn().mockResolvedValue({ id: "kb-folder-1" }),
    ...overrides
  } as unknown as LegacyService;
}

function approvedMcpRow() {
  return { settings: { externalMcpAccess: {
    enabled: true, revision: 1,
    clients: [{ tokenId: "00000000-0000-4000-8000-000000000001", clientName: "Unit test client", scopes: ["read", "write"], allowedTools: null, expiresAt: null }]
  } }, scopes: "read,write" };
}

/**
 * DB double. Routes the queries the engine and the tool handlers make:
 *  - MCP agent actor lookup -> configurable actor id
 *  - execution -> cycle/project lookup (requireExecutionOwner) -> configurable owning cycle+project (or none)
 *  - testcase/suite/bug/cycle -> project lookup (requireProjectOwnedRow) -> configurable owning project (or none)
 */
function makeDb(
  opts: {
    mcpActorId?: string | null;
    mcpAccess?: ProjectMcpAccess | null;
    executionProject?: string | null | undefined;
    executionCycleId?: string;
    testcaseProject?: string | null | undefined;
    suiteProject?: string | null | undefined;
    bugProject?: string | null | undefined;
    cycleProject?: string | null | undefined;
    planProject?: string | null | undefined;
    /** ids partitionOwnedIds should treat as belonging to the token's project. */
    ownedTestcaseIds?: string[];
  } = {}
) {
  const query = jest.fn((sql: string) => {
    if (sql.includes("SELECT p.settings, t.scopes")) {
      const access = opts.mcpAccess === undefined ? {
        enabled: true, revision: 1,
        clients: [{ tokenId: "00000000-0000-4000-8000-000000000001", clientName: "Unit test client", scopes: ["read", "write"], allowedTools: null, expiresAt: null }]
      } : opts.mcpAccess;
      return Promise.resolve({ rows: access ? [{ settings: { externalMcpAccess: access }, scopes: "read,write" }] : [] });
    }
    if (sql.includes("FROM actors a JOIN agents g")) {
      return Promise.resolve({ rows: opts.mcpActorId ? [{ id: opts.mcpActorId }] : [] });
    }
    if (sql.includes("FROM executions e")) {
      return Promise.resolve({
        rows:
          opts.executionProject === undefined
            ? []
            : [{ project_id: opts.executionProject, cycle_id: opts.executionCycleId ?? "cycle-1" }]
      });
    }
    // partitionOwnedIds's query (`id = ANY($1::uuid[])`) is checked before the single-id
    // requireProjectOwnedRow query below — both match "FROM testcases WHERE id", but only this
    // one returns `{id}` rows instead of `{project_id}` rows.
    if (sql.includes("FROM testcases WHERE id = ANY")) {
      return Promise.resolve({ rows: (opts.ownedTestcaseIds || []).map((id) => ({ id })) });
    }
    if (sql.includes("FROM testcases WHERE id")) {
      return Promise.resolve({
        rows: opts.testcaseProject === undefined ? [] : [{ project_id: opts.testcaseProject }]
      });
    }
    if (sql.includes("FROM suites WHERE id")) {
      return Promise.resolve({
        rows: opts.suiteProject === undefined ? [] : [{ project_id: opts.suiteProject }]
      });
    }
    if (sql.includes("FROM bugs WHERE id")) {
      return Promise.resolve({
        rows: opts.bugProject === undefined ? [] : [{ project_id: opts.bugProject }]
      });
    }
    if (sql.includes("FROM cycles WHERE id")) {
      return Promise.resolve({
        rows: opts.cycleProject === undefined ? [] : [{ project_id: opts.cycleProject }]
      });
    }
    if (sql.includes("FROM plans WHERE id")) {
      return Promise.resolve({
        rows: opts.planProject === undefined ? [] : [{ project_id: opts.planProject }]
      });
    }
    return Promise.resolve({ rows: [] });
  });
  return { db: { query } as unknown as DatabaseService, query };
}

// Existing contract cases use an explicitly writable entitlement collaborator. Billing-enabled
// route/registry/state coverage lives in the selected migrated-PostgreSQL suite, not this double.
const writableLimits = { assertProjectWritable: jest.fn().mockResolvedValue(undefined) } as unknown as PlanLimitsService;

function principal(over: Partial<ApiTokenContext> = {}): ApiTokenContext {
  return { tokenId: "00000000-0000-4000-8000-000000000001", userId: "user-1", projectId: "proj-1", scopes: ["read", "write"], ...over };
}

const rpc = (method: string, params?: Record<string, unknown>, id: number | string = 1) => ({
  jsonrpc: "2.0" as const,
  id,
  method,
  params
});

describe("McpService", () => {
  describe("protocol handshake & discovery", () => {
    it("initialize advertises protocol version, capabilities and server info", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("initialize"), principal(), "proj-1");
      expect(res.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
      expect(res.result.serverInfo.name).toBe(MCP_SERVER_NAME);
      expect(res.result.capabilities).toHaveProperty("tools");
      expect(res.result.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
      // These instructions reach remote MCP clients even when no repository AGENTS.md is loaded.
      // Missing read/grant/Skill authority must be stated rather than inferred or bypassed.
      const guidance = String(res.result.instructions);
      for (const tool of ["list_testcases", "list_suites", "get_testcase",
        "stage_testcase_changes", "stage_requirement_change_bundle",
        "get_requirement_proposal_task"]) {
        expect(guidance).toContain(tool);
      }
      // Proactive decision discovery reaches an external coding agent through MCP initialize;
      // presentation of a question remains separate from discovering that one is needed.
      expect(guidance).toContain("Independently generate potential missing consequential product decisions");
      expect(guidance).toContain("ALREADY_DECIDED");
      expect(guidance).toContain("DELEGATED");
      expect(guidance).toContain("HUMAN_REQUIRED");
      expect(guidance).toContain("EVIDENCE_BLOCKED");
      expect(guidance).toContain("If this client cannot ask the user interactively");
      expect(guidance).toContain("unpublished proposals are not approved requirements");
      expect(guidance).toContain("Only if stage_requirement_change_bundle is actually advertised");
      expect(guidance).toContain("A successful repository unit/E2E test does not mean a Tesbo Run executed");
      expect(guidance).toContain("re-approval of a changed definition is a separate human decision");
      expect(guidance).toContain("not permission to publish official records");
      expect(guidance).toContain("observable expectedResult on each applicable step");
      expect(guidance).toContain("sourceRefs and automationRepo/automationPath");
      expect(res.id).toBe(1);
    });

    it("initialize echoes a supported client protocol version and falls back to the default otherwise", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const version = async (protocolVersion?: string) =>
        ((await svc.handleRequest(rpc("initialize", protocolVersion ? { protocolVersion } : {}), principal(), "proj-1")) as any).result.protocolVersion;
      expect(await version("2025-06-18")).toBe("2025-06-18");
      expect(await version("2024-11-05")).toBe("2024-11-05");
      // Requires JSON-RPC batch support, which this server does not have — answered as before.
      expect(await version("2025-03-26")).toBe(MCP_PROTOCOL_VERSION);
      expect(await version("1999-01-01")).toBe(MCP_PROTOCOL_VERSION);
      expect(await version()).toBe(MCP_PROTOCOL_VERSION);
    });

    it("serverInfo.version binds the deploy to the actual credential-visible tool catalog", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("initialize"), principal(), "proj-1");
      const catalog: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
      expect(svc.serverVersion).toMatch(/^0\.1\.0\+[^.]+\.[0-9a-f]{16}$/);
      const prefix = svc.serverVersion.replace(/\.[0-9a-f]{16}$/, "");
      const fingerprint = (tools: unknown) => createHash("sha256")
        .update(JSON.stringify({ tools, instructions: MCP_SERVER_INSTRUCTIONS }))
        .digest("hex").slice(0, 16);
      const allTools = svc.listTools()
        .filter(tool => !tool.hiddenFromDiscovery && (!tool.proposalPreviewOnly || proposalReviewPreviewEnabled()))
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      expect(svc.serverVersion).toBe(prefix + "." + fingerprint(allTools));
      expect(catalog.result.tools.map((tool: any) => tool.name)).not.toContain(RUNTIME_CANDIDATE_DISCOVERY_TOOL);
      expect(res.result.serverInfo.version).toBe(prefix + "." + fingerprint(catalog.result.tools));
      expect(res.result.serverInfo.version).not.toBe(svc.serverVersion);
    });

    it("a session id is current only for the tool set it was issued against", () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const id = svc.newSessionId();
      expect(svc.isCurrentSession(id)).toBe(true);
      // Each initialize gets its own id.
      expect(svc.newSessionId()).not.toBe(id);
      // Another process built from the same code (the other blue/green color, a replica) must
      // accept it — the fingerprint is derived from the tools, not from the process.
      expect(new McpService(makeLegacy(), db, writableLimits).isCurrentSession(id)).toBe(true);
      // Issued by a build whose tools differed: stale, so the client is told to re-initialize.
      expect(svc.isCurrentSession(`0000000000000000.${id.split(".")[1]}`)).toBe(false);
      expect(svc.isCurrentSession("not-a-tesbo-session")).toBe(false);
      expect(svc.isCurrentSession("")).toBe(false);
    });

    it("recognises JSON-RPC notifications, which get no response", () => {
      expect(McpService.isNotification({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe(true);
      expect(McpService.isNotification({ jsonrpc: "2.0", id: 1, method: "notifications/initialized" })).toBe(false);
      expect(McpService.isNotification({ jsonrpc: "2.0", method: "tools/list" })).toBe(false);
      expect(McpService.isNotification(null)).toBe(false);
      expect(McpService.isNotification("notifications/initialized")).toBe(false);
    });

    it("ping returns an empty result", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("ping"), principal(), "proj-1");
      expect(res.result).toEqual({});
    });

    it("tools/list returns callable tools with a name, description and inputSchema", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
      const names = res.result.tools.map((t: any) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "preview_behavior_model_draft",
          "list_qa_graph_changes",
          "capture_qa_graph_change",
          "list_projects",
          "list_testcases",
          "get_testcase",
          "get_testcase_bugs",
          "get_testcase_executions",
          "list_suites",
          "get_suite",
          "list_test_cycles",
          "get_test_cycle",
          "create_cycle_from_plan",
          "create_cycle_from_testcases",
          "record_execution_result",
          "list_executions",
          "get_execution",
          "update_execution_result",
          "bulk_record_execution_results",
          "get_test_execution_summary",
          "list_bugs",
          "get_bug",
          "create_bug",
          "update_bug",
          "link_testcase_to_bug",
          "unlink_testcase_from_bug",
          "get_requirement_matrix",
          "search_knowledge_base",
          "list_knowledge_documents",
          "get_knowledge_document",
          "create_knowledge_document",
          "update_knowledge_document",
          "move_knowledge_document",
          "archive_knowledge_document",
          "restore_knowledge_document",
          "list_knowledge_folders",
          "get_knowledge_folder",
          "create_knowledge_folder",
          "update_knowledge_folder",
          "move_knowledge_folder"
        ])
      );
      for (const t of res.result.tools) {
        expect(typeof t.description).toBe("string");
        expect(t.inputSchema).toBeDefined();
      }
    });

    it("advertises decision-discovery guidance on both staging tools only when proposal preview is enabled", async () => {
      const previous = process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED;
      const stagingNames = ["stage_testcase_changes", "stage_requirement_change_bundle"];
      try {
        const { db } = makeDb();
        const svc = new McpService(makeLegacy(), db, writableLimits);
        const list = async () => {
          const response: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
          return response.result.tools;
        };

        delete process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED;
        const disabled = await list();
        for (const name of stagingNames) {
          expect(disabled.some((tool: any) => tool.name === name)).toBe(false);
        }

        process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED = "1";
        const enabled = await list();
        for (const name of stagingNames) {
          const entries = enabled.filter((tool: any) => tool.name === name);
          expect(entries).toHaveLength(1);
          expect(entries[0].description).toContain("independently");
          expect(entries[0].description).toContain("staging");
          expect(entries[0].description).toMatch(/(?:does not|cannot) certify/);
        }
      } finally {
        if (previous === undefined) delete process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED;
        else process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED = previous;
      }
    });
  });

  describe("request validation", () => {
    it("rejects a non-2.0 payload with InvalidRequest", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest({ method: "ping" }, principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.InvalidRequest);
    });

    it("returns MethodNotFound for an unknown method", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("resources/list"), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.MethodNotFound);
    });

    it("echoes back the request id on errors", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("nope", {}, 99), principal(), "proj-1");
      expect(res.id).toBe(99);
    });
  });

  describe("project scope enforcement", () => {
    it("denies when the token's project differs from the URL project", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/list"), principal({ projectId: "proj-1" }), "proj-2");
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
    });

    it("denies when the token carries no project scope", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/list"), principal({ projectId: null }), "proj-1");
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
    });
  });

  describe("current issuer membership", () => {
    it("checks project membership for MCP discovery", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
      expect(legacy.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1");
    });

    it("denies a revoked issuer before invoking the tool", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        requireProjectAccess: jest.fn().mockRejectedValue(new (require("@nestjs/common").NotFoundException)("revoked"))
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_testcases", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect(legacy.listTestCases).not.toHaveBeenCalled();
    });
  });

  describe("tool scope enforcement", () => {
    it("blocks a write tool when the token only has read scope", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_bug", arguments: { title: "S" } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ScopeDenied);
      expect((legacy as any).createBug).not.toHaveBeenCalled();
    });

    it("allows a read tool for a read-only token", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_testcases", arguments: {} }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
    });
  });

  describe("tools/call dispatch & result shape", () => {
    it("returns MethodNotFound for an unknown tool name", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "delete_everything" }), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.MethodNotFound);
    });

    it("wraps a read result as an MCP text content part", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "list_projects" }), principal(), "proj-1");
      expect((legacy as any).getProject).toHaveBeenCalledWith("proj-1");
      expect(res.result.isError).toBe(false);
      expect(res.result.content[0].type).toBe("text");
      expect(JSON.parse(res.result.content[0].text)).toEqual({ projects: [{ id: "proj-1", name: "Demo" }] });
    });

    it("passes the token's project (not a client-supplied one) into list_testcases", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "list_testcases", arguments: { status: "Active" } }),
        principal(),
        "proj-1"
      );
      expect((legacy as any).listTestCases).toHaveBeenCalledWith("proj-1", { status: "Active" });
    });

    it("passes the token's project and user into search_knowledge_base", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "search_knowledge_base", arguments: { q: "login" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).searchKnowledgeBase).toHaveBeenCalledWith("proj-1", "user-7", { q: "login" });
    });
  });

  describe("Knowledge Base write tools", () => {
    it("attributes create_knowledge_document to the token's user, not the agent actor", async () => {
      // The engine resolves an MCP actor for every write-scope tool regardless of whether the
      // handler uses it (mcp.service.ts callTool) — the assertion that matters here is which id
      // Knowledge Base's created_by/updated_by columns actually receive: the human user, per the
      // module doc comment, since those columns reference users(id) rather than actors(id).
      const { db } = makeDb({ mcpActorId: "mcp-actor-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "create_knowledge_document", arguments: { title: "Runbook", folderId: "folder-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).createKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", {
        title: "Runbook",
        folderId: "folder-1"
      }, { kind: "api_token" });
    });

    it("rejects create_knowledge_document without folderId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_knowledge_document", arguments: { title: "Runbook" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"folderId"/i);
    });

    it("passes documentId and args through to update_knowledge_document", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_document", arguments: { documentId: "doc-1", title: "New title" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).updateKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "doc-1", {
        documentId: "doc-1",
        title: "New title"
      }, { kind: "api_token" });
    });


    it("advertises and forwards the existing Knowledge Base edit precondition", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const catalog: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
      const tool = catalog.result.tools.find((item: any) => item.name === "update_knowledge_document");
      expect(tool.inputSchema.properties.expectedRevision).toMatchObject({ type: "string", pattern: "^[a-f0-9]{64}$" });
      expect(tool.inputSchema.required).toEqual(["documentId"]);
      const args = { documentId: "doc-1", contentText: "Reconciled observation", expectedRevision: "a".repeat(64) };
      const result: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_document", arguments: args }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(result.error).toBeUndefined();
      expect((legacy as any).updateKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "doc-1", args, { kind: "api_token" });
    });

    it("rejects a malformed supplied knowledge revision before the native writer", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      for (const expectedRevision of [null, "", "not-a-revision", 7, true, [], {}, "A".repeat(64)]) {
        const result: any = await svc.handleRequest(
          rpc("tools/call", { name: "update_knowledge_document", arguments: { documentId: "doc-1", contentText: "Do not write", expectedRevision } }),
          principal(),
          "proj-1"
        );
        expect(result.error.code).toBe(RpcCode.ToolExecutionError);
        expect(result.error.message).toContain("expectedRevision");
      }
      expect((legacy as any).updateKnowledgeDocument).not.toHaveBeenCalled();
    });

    it("rejects update_knowledge_document without documentId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_document", arguments: { title: "New title" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"documentId"/i);
    });

    it("surfaces the read-only-mirror rejection from updateKnowledgeDocument as a ToolExecutionError", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        updateKnowledgeDocument: jest.fn().mockRejectedValue({
          getResponse: () => ({ error: "synced from Jira and its body can't be edited" })
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_document", arguments: { documentId: "doc-1", title: "x" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/synced from Jira/i);
    });

    it("passes documentId and folderId through to move_knowledge_document", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "move_knowledge_document", arguments: { documentId: "doc-1", folderId: "folder-2" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).moveKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "doc-1", {
        documentId: "doc-1",
        folderId: "folder-2"
      }, { kind: "api_token", tokenId: principal().tokenId });
    });

    it("rejects move_knowledge_document without folderId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "move_knowledge_document", arguments: { documentId: "doc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"folderId"/i);
    });

    it("stages a manual document candidate through the shared proposal owner", async () => {
      const previous = process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED;
      process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED = "1";
      try {
        const stageManagedDocumentProposal = jest.fn().mockResolvedValue({ id: "task-doc-1", skillContext: { status: "resolved" } });
        const legacy = makeLegacy({ stageManagedDocumentProposal });
        const svc = new McpService(legacy, makeDb().db, writableLimits);
        const body = {
          requestKey: "agent-manual-1", operation: "update", documentId: "doc-1",
          expectedRevision: "a".repeat(64),
          document: { title: "Revised manual", contentText: "Body", governedMetadata: { schemaVersion: "tesbo-governed-document/1" } },
          reason: "Security update",
        };
        const res: any = await svc.handleRequest(
          rpc("tools/call", { name: "propose_manual_revision", arguments: body }),
          principal(),
          "proj-1"
        );
        expect(res.error).toBeUndefined();
        expect(stageManagedDocumentProposal).toHaveBeenCalledWith("proj-1", "user-1",
          expect.objectContaining({ ...body, documentType: "user_manual" }),
          expect.objectContaining({ kind: "api_token", transport: "mcp", tokenId: expect.any(String) }),
          "user_manual");
      } finally {
        if (previous === undefined) delete process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED;
        else process.env.TESBO_PROPOSAL_REVIEW_PREVIEW_ENABLED = previous;
      }
    });

    it("passes the token's user through to create_knowledge_folder", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "create_knowledge_folder", arguments: { name: "Release Notes 2" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).createKnowledgeFolder).toHaveBeenCalledWith("proj-1", "user-7", {
        name: "Release Notes 2"
      });
    });

    it("rejects create_knowledge_folder without name", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_knowledge_folder", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"name"/i);
    });

    it("passes folderId and args through to update_knowledge_folder", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_folder", arguments: { folderId: "folder-1", name: "Renamed" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).updateKnowledgeFolder).toHaveBeenCalledWith("proj-1", "user-7", "folder-1", {
        folderId: "folder-1",
        name: "Renamed"
      });
    });

    it("rejects update_knowledge_folder without folderId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_knowledge_folder", arguments: { name: "Renamed" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"folderId"/i);
    });

    it("passes folderId and parentFolderId through to move_knowledge_folder", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "move_knowledge_folder", arguments: { folderId: "folder-1", parentFolderId: "folder-2" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).moveKnowledgeFolder).toHaveBeenCalledWith("proj-1", "user-7", "folder-1", {
        folderId: "folder-1",
        parentFolderId: "folder-2"
      }, { kind: "api_token" });
    });

    it("rejects move_knowledge_folder without parentFolderId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "move_knowledge_folder", arguments: { folderId: "folder-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"parentFolderId"/i);
    });

    it("surfaces a role/ownership rejection (Forbidden) from a KB mutate method as a ToolExecutionError", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        moveKnowledgeFolder: jest.fn().mockRejectedValue({
          getResponse: () => ({ error: "You can only modify items you created" })
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "move_knowledge_folder", arguments: { folderId: "folder-1", parentFolderId: "folder-2" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/only modify items you created/i);
    });
  });

  describe("Knowledge Base read/archive/restore tools", () => {
    it("lists and gets a Knowledge Base document, passing the token's project and user through", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const listRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_knowledge_documents", arguments: { documentType: "general" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(listRes.result.isError).toBe(false);
      expect((legacy as any).listKnowledgeDocuments).toHaveBeenCalledWith("proj-1", "user-7", { documentType: "general" });

      const getRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(getRes.result.isError).toBe(false);
      expect((legacy as any).getKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "kb-doc-1", { kind: "api_token", tokenId: principal().tokenId });
    });

    it("rejects get_knowledge_document without documentId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_document", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"documentId"/i);
    });

    it("surfaces a not-found rejection from getKnowledgeDocument as a ToolExecutionError", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        getKnowledgeDocument: jest.fn().mockRejectedValue({ getResponse: () => ({ error: "Document not found" }) })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_document", arguments: { documentId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/document not found/i);
    });

    it("surfaces a cross-project rejection from getKnowledgeDocument/getKnowledgeFolder (kbDocument/kbFolder are project-scoped internally)", async () => {
      // Unlike testcases/suites/bugs/cycles, the KB legacy methods already filter by project_id
      // inside kbDocument()/kbFolder() themselves (WHERE id = $1 AND project_id = $2), so these
      // MCP tools need no extra ownership pre-check of their own — a foreign-project id simply
      // 404s from inside the legacy call, exactly like the REST GET routes that share it.
      const { db } = makeDb();
      const legacy = makeLegacy({
        getKnowledgeDocument: jest.fn().mockRejectedValue({ getResponse: () => ({ error: "Document not found" }) }),
        getKnowledgeFolder: jest.fn().mockRejectedValue({ getResponse: () => ({ error: "Folder not found" }) })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const docRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_document", arguments: { documentId: "foreign-doc" } }),
        principal(),
        "proj-1"
      );
      expect(docRes.error.code).toBe(RpcCode.ToolExecutionError);
      expect(docRes.error.message).toMatch(/document not found/i);

      const folderRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_folder", arguments: { folderId: "foreign-folder" } }),
        principal(),
        "proj-1"
      );
      expect(folderRes.error.code).toBe(RpcCode.ToolExecutionError);
      expect(folderRes.error.message).toMatch(/folder not found/i);
    });

    it("lists the folder tree and gets one folder, passing the token's project and user through", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const treeRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_knowledge_folders", arguments: {} }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(treeRes.result.isError).toBe(false);
      expect((legacy as any).getKnowledgeFolderTree).toHaveBeenCalledWith("proj-1", "user-7");
      expect(JSON.parse(treeRes.result.content[0].text).isRoot).toBe(true);

      const folderRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_folder", arguments: { folderId: "kb-folder-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(folderRes.result.isError).toBe(false);
      expect((legacy as any).getKnowledgeFolder).toHaveBeenCalledWith("proj-1", "user-7", "kb-folder-1");
    });

    it("rejects get_knowledge_folder without folderId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_knowledge_folder", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"folderId"/i);
    });

    it("archives a Knowledge Base document, passing the token's project and user through", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "archive_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).deleteKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "kb-doc-1", { kind: "api_token" });
    });

    it("rejects archive_knowledge_document without documentId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "archive_knowledge_document", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"documentId"/i);
    });

    it("surfaces an already-archived (not found) rejection from deleteKnowledgeDocument as a ToolExecutionError", async () => {
      // deleteKnowledgeDocument's own kbDocument() lookup excludes already-deleted rows, so
      // archiving twice is NOT a silent no-op — it 404s the same as a nonexistent id. This test
      // documents that real (asymmetric-with-restore) behavior rather than inventing a softer one.
      const { db } = makeDb();
      const legacy = makeLegacy({
        deleteKnowledgeDocument: jest.fn().mockRejectedValue({ getResponse: () => ({ error: "Document not found" }) })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "archive_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/document not found/i);
    });

    it("surfaces the Zyra AI Memory guard from deleteKnowledgeDocument as a ToolExecutionError", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        deleteKnowledgeDocument: jest.fn().mockRejectedValue({
          getResponse: () => ({ error: '"Zyra AI Memory" is managed by Zyra and can\'t be deleted' })
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "archive_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/managed by Zyra/i);
    });

    it("restores a Knowledge Base document, passing the token's project and user through", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "restore_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).restoreKnowledgeDocument).toHaveBeenCalledWith("proj-1", "user-7", "kb-doc-1", { kind: "api_token" });
    });

    it("rejects restore_knowledge_document without documentId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "restore_knowledge_document", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"documentId"/i);
    });

    it("restoring a document that is not currently archived succeeds as a no-op (matching restoreKnowledgeDocument's own idempotent contract)", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        restoreKnowledgeDocument: jest.fn().mockResolvedValue({ id: "kb-doc-1", title: "Doc 1", isDeleted: false, deletedAt: null })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "restore_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect(JSON.parse(res.result.content[0].text).isDeleted).toBe(false);
    });

    it("surfaces the owner/manager-only rejection from restoreKnowledgeDocument as a ToolExecutionError", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        restoreKnowledgeDocument: jest.fn().mockRejectedValue({
          getResponse: () => ({ error: "Only owners and managers can perform this action" })
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "restore_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/only owners and managers/i);
    });

    it("blocks archive_knowledge_document/restore_knowledge_document for a read-scoped token", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const archiveRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "archive_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(archiveRes.error.code).toBe(RpcCode.ScopeDenied);
      expect((legacy as any).deleteKnowledgeDocument).not.toHaveBeenCalled();

      const restoreRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "restore_knowledge_document", arguments: { documentId: "kb-doc-1" } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(restoreRes.error.code).toBe(RpcCode.ScopeDenied);
      expect((legacy as any).restoreKnowledgeDocument).not.toHaveBeenCalled();
    });
  });

  describe("actor attribution", () => {

    it("does not resolve an actor for read tools", async () => {
      const { db, query } = makeDb({ mcpActorId: "mcp-actor-1" });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      await svc.handleRequest(rpc("tools/call", { name: "get_requirement_matrix" }), principal(), "proj-1");
      const actorLookups = query.mock.calls.filter((c) => String(c[0]).includes("FROM actors a JOIN agents g"));
      expect(actorLookups).toHaveLength(0);
    });

    it("caches the MCP actor lookup across calls", async () => {
      const { db, query } = makeDb({ mcpActorId: "mcp-actor-1" });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      await svc.handleRequest(rpc("tools/call", { name: "create_bug", arguments: { title: "A" } }), principal(), "proj-1");
      await svc.handleRequest(rpc("tools/call", { name: "create_bug", arguments: { title: "B" } }), principal(), "proj-1");
      const actorLookups = query.mock.calls.filter((c) => String(c[0]).includes("FROM actors a JOIN agents g"));
      expect(actorLookups).toHaveLength(1);
    });

    it("reports bugs under the token's user, not the agent actor", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "create_bug", arguments: { title: "Broken" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect((legacy as any).createBug).toHaveBeenCalledWith("proj-1", "user-7", { title: "Broken" });
    });
  });

  describe("record_execution_result project scoping", () => {
    it("records a result when the execution belongs to the token's project", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", executionProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "record_execution_result", arguments: { executionId: "ex-1", status: "Passed" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      // Attributed to the token's user (ctx.userId), NOT the mcp-actor-1 agent actor resolved by
      // makeDb's mcpActorId — updateExecution stores this as executions.executed_by, which
      // references users(id), and the agent actor has no organization_members row to satisfy
      // requireProjectAccess. See mcp.tools.ts's record_execution_result handler comment.
      expect((legacy as any).updateExecution).toHaveBeenCalledWith("ex-1", "user-1", {
        executionId: "ex-1",
        status: "Passed"
      });
    });

    it("denies recording a result for an execution in another project", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", executionProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "record_execution_result", arguments: { executionId: "ex-1", status: "Passed" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).updateExecution).not.toHaveBeenCalled();
    });

    it("returns a tool error when the execution does not exist", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", executionProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "record_execution_result", arguments: { executionId: "ghost", status: "Passed" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/not found/i);
    });
  });

  describe("get_testcase project scoping", () => {
    it("returns a test case when it belongs to the token's project", async () => {
      const { db } = makeDb({ testcaseProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).getTestCase).toHaveBeenCalledWith("tc-1");
    });

    it("denies reading a test case that belongs to another project", async () => {
      const { db } = makeDb({ testcaseProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).getTestCase).not.toHaveBeenCalled();
    });

    it("returns a tool error when the test case does not exist", async () => {
      const { db } = makeDb({ testcaseProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase", arguments: { testcaseId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/not found/i);
    });

    it("rejects get_testcase without testcaseId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_testcase", arguments: {} }), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"testcaseId"/i);
    });
  });

  describe("committed QA graph changes via read-only MCP", () => {
    it("advertises source-change history as read-only with no case mutation or fake coverage", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const catalog: any = await svc.handleRequest(rpc("tools/list"), principal({ scopes: ["read"] }), "proj-1");
      const entry = catalog.result.tools.find((item: any) => item.name === "list_qa_graph_changes");
      expect(entry).toBeDefined();
      expect(entry.inputSchema.properties.beforeId.type).toBe("string");
      expect(entry.inputSchema.additionalProperties).toBe(false);
      expect(entry.description).toMatch(/do not establish coverage/i);
    });

    it("passes project and current member identity to the existing scoped history query", async () => {
      const { db, query } = makeDb();
      const isHistoryQuery = (sql: string) =>
        sql.includes("FROM graph_capture_history h") && sql.includes("AS entries") && sql.includes("AS authorized");
      (query as jest.Mock).mockImplementation((sql: string, _params: unknown[]) =>
        sql.includes("SELECT p.settings, t.scopes") ? Promise.resolve({ rows: [approvedMcpRow()] }) :
        isHistoryQuery(sql)
          ? Promise.resolve({ rows: [{ authorized: true, entries: [{
              id: "18", revision: "rev", capturedAt: "2026-11-15T00:00:00Z",
              reviewReceipt: null, changeState: "source_scope_changed"
            }] }] })
          : Promise.resolve({ rows: [] }));
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const reply: any = await svc.handleRequest(rpc("tools/call", {
        name: "list_qa_graph_changes", arguments: { limit: 1 }
      }), principal({ scopes: ["read"] }), "proj-1");
      expect(reply.error).toBeUndefined();
      const content = JSON.parse(reply.result.content[0].text);
      expect(content.entries).toHaveLength(1);
      expect(content.entries[0].changeState).toBe("source_scope_changed");
      expect(content.nextBeforeId).toBe("18");
      const call = (query.mock.calls as unknown as Array<[string, unknown[]]>)
        .find((item) => isHistoryQuery(item[0]));
      expect(call?.[1]).toEqual(["proj-1", "user-1", null, 1, principal().tokenId]);
      const paged: any = await svc.handleRequest(rpc("tools/call", {
        name: "list_qa_graph_changes", arguments: { limit: 1, beforeId: "19" }
      }), principal({ scopes: ["read"] }), "proj-1");
      expect(paged.error).toBeUndefined();
      expect(JSON.parse(paged.result.content[0].text).entries[0].id).toBe("18");
      const pageCalls = (query.mock.calls as unknown as Array<[string, unknown[]]>)
        .filter((item) => isHistoryQuery(item[0]));
      expect(pageCalls.map(item=>item[1])).toEqual([
        ["proj-1", "user-1", null, 1, principal().tokenId], ["proj-1", "user-1", "19", 1, principal().tokenId]
      ]);
      expect(legacy.createTestCase).not.toHaveBeenCalled();
      expect(legacy.updateTestCase).not.toHaveBeenCalled();
    });

    it("refuses malformed limits and cursors before touching storage", async () => {
      const { db, query } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      for (const args of [
        { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: "4" },
        { beforeId: "0 OR TRUE" }, { beforeId: null }, { beforeId: -1 }
      ]) {
        const reply: any = await svc.handleRequest(rpc("tools/call", {
          name: "list_qa_graph_changes", arguments: args
        }), principal(), "proj-1");
        expect(reply.error.code).toBe(RpcCode.ToolExecutionError);
      }
      expect(query.mock.calls.every(([sql]) => sql.includes("SELECT p.settings, t.scopes"))).toBe(true);
    });

    it("rejects write-only scoped tokens and cross-project MCP URLs before reading graph history", async () => {
      const { db, query } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const args = rpc("tools/call", { name: "list_qa_graph_changes", arguments: {} });
      const scope: any = await svc.handleRequest(args, principal({ scopes: ["write"] }), "proj-1");
      expect(scope.error.code).toBe(RpcCode.ScopeDenied);
      const foreign: any = await svc.handleRequest(args, principal({ scopes: ["read"] }), "proj-2");
      expect(foreign.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect(query.mock.calls.every(([sql]) => sql.includes("SELECT p.settings, t.scopes"))).toBe(true);
    });
  });

  describe("authorized source-change capture from MCP", () => {
    it("requires a write-scoped token and refuses client-authored source assertions", async () => {
      const { db, query } = makeDb();
      const capture = { captureForUser: jest.fn() };
      const notify = { deliverForUser: jest.fn() };
      const svc = new McpService(makeLegacy(), db, writableLimits, capture as never, notify as never);
      const args = rpc("tools/call", { name: "capture_qa_graph_change", arguments: {} });
      const readonly: any = await svc.handleRequest(args, principal({ scopes: ["read"] }), "proj-1");
      expect(readonly.error.code).toBe(RpcCode.ScopeDenied);
      const otherProject: any = await svc.handleRequest(args, principal(), "other-project");
      expect(otherProject.error.code).toBe(RpcCode.ProjectScopeDenied);
      for (const forbidden of [{ repositoryRoot: "/unsafe" }, { executionAssertion: "passed" },
                               { source: [] }, { approved: true }]) {
        const res: any = await svc.handleRequest(rpc("tools/call", {
          name: "capture_qa_graph_change", arguments: forbidden
        }), principal(), "proj-1");
        expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      }
      expect(capture.captureForUser).not.toHaveBeenCalled();
      expect(notify.deliverForUser).not.toHaveBeenCalled();
      // Actor resolution for a write tool is unrelated to source integrity.
      expect(query.mock.calls.some(([sql]) => sql.includes("graph_capture_history"))).toBe(false);
    });

    it("calls the existing project coordinator and notifies only for a committed review receipt", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1" });
      const receipt = { id: "sha", status: "needs_qa_triage" };
      const capture = { captureForUser: jest.fn().mockResolvedValue({
        id: "18", revision: "r1", stored: true, reviewReceipt: receipt
      }) };
      const notify = { deliverForUser: jest.fn().mockResolvedValue({
        status: "pending", recipientCount: 2, pendingCount: 1
      }) };
      const svc = new McpService(makeLegacy(), db, writableLimits, capture as never, notify as never);
      const response: any = await svc.handleRequest(rpc("tools/call", {
        name: "capture_qa_graph_change", arguments: {}
      }), principal(), "proj-1");
      expect(response.error).toBeUndefined();
      expect(JSON.parse(response.result.content[0].text)).toMatchObject({
        id: "18", stored: true, delivery: { status: "pending", pendingCount: 1 }
      });
      expect(capture.captureForUser).toHaveBeenCalledWith("user-1", "proj-1");
      expect(notify.deliverForUser).toHaveBeenCalledWith("user-1", "proj-1", "18");
      capture.captureForUser.mockResolvedValueOnce({
        id: "18", revision: "r1", stored: false, reviewReceipt: null
      });
      const same: any = await svc.handleRequest(rpc("tools/call", {
        name: "capture_qa_graph_change", arguments: {}
      }), principal(), "proj-1");
      expect(JSON.parse(same.result.content[0].text).delivery).toBeNull();
      expect(notify.deliverForUser).toHaveBeenCalledTimes(1);
    });

    it("refuses source capture if no approved server coordinator is connected", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1" });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const response: any = await svc.handleRequest(rpc("tools/call", {
        name: "capture_qa_graph_change", arguments: {}
      }), principal(), "proj-1");
      expect(response.error.code).toBe(RpcCode.ToolExecutionError);
      expect(response.error.message).toMatch(/not configured/);
    });
  });

  describe("get_testcase_bugs / get_testcase_executions project scoping", () => {
    it("lists bugs and executions for a test case that belongs to the token's project", async () => {
      const { db } = makeDb({ testcaseProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const bugsRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase_bugs", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(bugsRes.result.isError).toBe(false);
      expect((legacy as any).listBugs).toHaveBeenCalledWith("proj-1", { testcaseId: "tc-1" });
      expect(JSON.parse(bugsRes.result.content[0].text).bugs).toHaveLength(1);

      const executionsRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase_executions", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(executionsRes.result.isError).toBe(false);
      expect((legacy as any).testcaseExecutions).toHaveBeenCalledWith("proj-1", "tc-1");
      expect(JSON.parse(executionsRes.result.content[0].text).executions).toHaveLength(1);
    });

    it("denies get_testcase_bugs/get_testcase_executions for a test case belonging to another project", async () => {
      const { db } = makeDb({ testcaseProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const bugsRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase_bugs", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(bugsRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).listBugs).not.toHaveBeenCalled();

      const executionsRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase_executions", arguments: { testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(executionsRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).testcaseExecutions).not.toHaveBeenCalled();
    });

    it("returns a tool error for get_testcase_bugs/get_testcase_executions when the test case does not exist", async () => {
      const { db } = makeDb({ testcaseProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const bugsRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_testcase_bugs", arguments: { testcaseId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(bugsRes.error.code).toBe(RpcCode.ToolExecutionError);
      expect(bugsRes.error.message).toMatch(/not found/i);
    });

    it("rejects get_testcase_bugs and get_testcase_executions without testcaseId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "get_testcase_bugs", arguments: {} }), principal(), "proj-1") as any).error
          .message
      ).toMatch(/"testcaseId"/i);
      expect(
        (
          await svc.handleRequest(rpc("tools/call", { name: "get_testcase_executions", arguments: {} }), principal(), "proj-1") as any
        ).error.message
      ).toMatch(/"testcaseId"/i);
    });
  });

  describe("suite reads and retired suite publication", () => {
    it("lists suites scoped to the token's project", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "list_suites", arguments: {} }), principal(), "proj-1");
      expect(res.result.isError).toBe(false);
      expect((legacy as any).listSuites).toHaveBeenCalledWith("proj-1");
      expect(JSON.parse(res.result.content[0].text).suites).toHaveLength(1);
    });

    it("returns a suite by id when it belongs to the token's project", async () => {
      const { db } = makeDb({ suiteProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_suite", arguments: { suiteId: "suite-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect(JSON.parse(res.result.content[0].text).id).toBe("suite-1");
    });

    it("denies a foreign suite read and refuses retired publication without exposing ownership", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", suiteProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const getRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_suite", arguments: { suiteId: "suite-1" } }),
        principal(),
        "proj-1"
      );
      expect(getRes.error.code).toBe(RpcCode.ProjectScopeDenied);

      const updateRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_suite", arguments: { suiteId: "suite-1", name: "Renamed" } }),
        principal(),
        "proj-1"
      );
      expect(updateRes.error).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
      expect((legacy as any).updateSuite).not.toHaveBeenCalled();
    });

    it("returns a tool error for get_suite when the suite does not exist", async () => {
      const { db } = makeDb({ suiteProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const getRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_suite", arguments: { suiteId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(getRes.error.code).toBe(RpcCode.ToolExecutionError);
      expect(getRes.error.message).toMatch(/not found/i);
    });

    it("validates the suite read ID and refuses a retired update even without an ID", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "get_suite", arguments: {} }), principal(), "proj-1") as any).error.message
      ).toMatch(/"suiteId"/i);
      const update: any = await svc.handleRequest(rpc("tools/call", { name: "update_suite", arguments: {} }), principal(), "proj-1");
      expect(update.error).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
    });

    it("refuses a cached suite rename even when the issuer owns the project", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", suiteProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_suite", arguments: { suiteId: "suite-1", name: "Renamed" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.error).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
      expect((legacy as any).updateSuite).not.toHaveBeenCalled();
      expect((legacy as any).listSuites).not.toHaveBeenCalled();
    });

    it("refuses a cached suite reparent without invoking the native owner", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", suiteProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const result: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_suite", arguments: { suiteId: "suite-1", parentId: null } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(result.error).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "HUMAN_PUBLICATION_REQUIRED" } });
      expect((legacy as any).updateSuite).not.toHaveBeenCalled();
    });
  });

  describe("list_bugs / get_bug / update_bug project scoping", () => {
    it.each([null, ""])("forwards explicit metadata clears (%j) without adding omitted fields or reading a stale bug", async (value) => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", bugProject: "proj-1" });
      const legacy = makeLegacy(), svc = new McpService(legacy, db, writableLimits);
      const body = { description: value, externalUrl: value, integrationProvider: value, integrationIssueKey: value, betterbugsUrl: value };
      const response: any = await svc.handleRequest(rpc("tools/call", { name: "update_bug", arguments: { bugId: "bug-1", ...body } }), principal({ userId: "user-7" }), "proj-1");
      expect(response.result.isError).toBe(false);
      expect((legacy as any).updateBug).toHaveBeenCalledWith("user-7", "bug-1", body);
      expect((legacy as any).getBug).not.toHaveBeenCalled();
    });
    it("lists bugs scoped to the token's project with filters forwarded", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_bugs", arguments: { status: "Open" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).listBugs).toHaveBeenCalledWith("proj-1", { status: "Open" });
      expect(JSON.parse(res.result.content[0].text).bugs).toHaveLength(1);
    });

    it("returns a bug by id when it belongs to the token's project", async () => {
      const { db } = makeDb({ bugProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_bug", arguments: { bugId: "bug-1" } }), principal(), "proj-1");
      expect(res.result.isError).toBe(false);
      expect((legacy as any).getBug).toHaveBeenCalledWith("bug-1");
    });

    it("denies get_bug/update_bug for a bug belonging to another project", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", bugProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const getRes: any = await svc.handleRequest(rpc("tools/call", { name: "get_bug", arguments: { bugId: "bug-1" } }), principal(), "proj-1");
      expect(getRes.error.code).toBe(RpcCode.ProjectScopeDenied);

      const updateRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_bug", arguments: { bugId: "bug-1", status: "Closed" } }),
        principal(),
        "proj-1"
      );
      expect(updateRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).updateBug).not.toHaveBeenCalled();
    });

    it("returns a tool error for get_bug/update_bug when the bug does not exist", async () => {
      const { db } = makeDb({ bugProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_bug", arguments: { bugId: "ghost" } }), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/not found/i);
    });

    it("rejects get_bug and update_bug without bugId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "get_bug", arguments: {} }), principal(), "proj-1") as any).error.message
      ).toMatch(/"bugId"/i);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "update_bug", arguments: {} }), principal(), "proj-1") as any).error.message
      ).toMatch(/"bugId"/i);
    });

    it("updates a bug, attributed to the token's user (not the agent actor)", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", bugProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_bug", arguments: { bugId: "bug-1", status: "Closed", severity: "High" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).updateBug).toHaveBeenCalledWith("user-7", "bug-1", { status: "Closed", severity: "High" });
    });
  });

  describe("link_testcase_to_bug / unlink_testcase_from_bug project scoping", () => {
    it("links a test case to a bug, attributed to the token's user", async () => {
      const { db } = makeDb({ bugProject: "proj-1", testcaseProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).addBugLink).toHaveBeenCalledWith("user-7", "bug-1", {
        testcaseId: "tc-1",
        cycleId: undefined,
        executionId: undefined
      });
    });

    it("is idempotent: linking the same test case to the same bug twice does not error", async () => {
      const { db } = makeDb({ bugProject: "proj-1", testcaseProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const call = () =>
        svc.handleRequest(
          rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
          principal(),
          "proj-1"
        );
      const first: any = await call();
      const second: any = await call();
      expect(first.result.isError).toBe(false);
      expect(second.result.isError).toBe(false);
      expect((legacy as any).addBugLink).toHaveBeenCalledTimes(2);
    });

    it("unlinks a linked test case from a bug", async () => {
      const { db } = makeDb({ bugProject: "proj-1", testcaseProject: "proj-1" });
      const legacy = makeLegacy({
        getBug: jest.fn().mockResolvedValue({ id: "bug-1", links: [{ id: "link-1", testcaseId: "tc-1", cycleId: null }] })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "unlink_testcase_from_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).removeBugLink).toHaveBeenCalledWith("user-7", "bug-1", "link-1");
      expect(JSON.parse(res.result.content[0].text)).toEqual({ ok: true, bugId: "bug-1", testcaseId: "tc-1", wasLinked: true });
    });

    it("unlinking a test case that isn't linked to the bug is a graceful no-op, not an error", async () => {
      const { db } = makeDb({ bugProject: "proj-1", testcaseProject: "proj-1" });
      const legacy = makeLegacy({ getBug: jest.fn().mockResolvedValue({ id: "bug-1", links: [] }) });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "unlink_testcase_from_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).removeBugLink).not.toHaveBeenCalled();
      expect(JSON.parse(res.result.content[0].text)).toEqual({ ok: true, bugId: "bug-1", testcaseId: "tc-1", wasLinked: false });
    });

    it("denies link_testcase_to_bug/unlink_testcase_from_bug when the test case belongs to another project", async () => {
      const { db } = makeDb({ bugProject: "proj-1", testcaseProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const linkRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(linkRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).addBugLink).not.toHaveBeenCalled();

      const unlinkRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "unlink_testcase_from_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(unlinkRes.error.code).toBe(RpcCode.ProjectScopeDenied);
    });

    it("denies link_testcase_to_bug/unlink_testcase_from_bug when the bug belongs to another project", async () => {
      const { db } = makeDb({ bugProject: "proj-OTHER", testcaseProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const linkRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "bug-1", testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(linkRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).addBugLink).not.toHaveBeenCalled();
    });

    it("rejects link_testcase_to_bug/unlink_testcase_from_bug on ids that do not exist, and without required arguments", async () => {
      const { db } = makeDb({ bugProject: undefined, testcaseProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const notFound: any = await svc.handleRequest(
        rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "ghost", testcaseId: "tc-1" } }),
        principal(),
        "proj-1"
      );
      expect(notFound.error.code).toBe(RpcCode.ToolExecutionError);

      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "link_testcase_to_bug", arguments: { testcaseId: "tc-1" } }), principal(), "proj-1") as any)
          .error.message
      ).toMatch(/"bugId"/i);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "link_testcase_to_bug", arguments: { bugId: "bug-1" } }), principal(), "proj-1") as any)
          .error.message
      ).toMatch(/"testcaseId"/i);
      expect(
        (
          await svc.handleRequest(
            rpc("tools/call", { name: "unlink_testcase_from_bug", arguments: { testcaseId: "tc-1" } }),
            principal(),
            "proj-1"
          ) as any
        ).error.message
      ).toMatch(/"bugId"/i);
    });
  });

  describe("list_test_cycles / get_test_cycle project scoping", () => {
    it("lists cycles scoped to the token's project", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "list_test_cycles", arguments: {} }), principal(), "proj-1");
      expect(res.result.isError).toBe(false);
      expect((legacy as any).listCycles).toHaveBeenCalledWith("proj-1");
      expect(JSON.parse(res.result.content[0].text).cycles).toHaveLength(1);
    });

    it("returns a cycle by id with its linked plan attached", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_cycle", arguments: { cycleId: "cycle-1" } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      const body = JSON.parse(res.result.content[0].text);
      expect(body.id).toBe("cycle-1");
      expect((legacy as any).getPlan).toHaveBeenCalledWith("user-7", "plan-1");
      expect(body.plan).toEqual({ id: "plan-1", projectId: "proj-1", name: "Plan 1" });
    });

    it("does not enrich a legacy inconsistent cycle with another project's Plan even if its issuer can read that Plan", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy({ getPlan: jest.fn().mockResolvedValue({ id: "plan-1", projectId: "proj-OTHER", name: "Private foreign Plan" }) });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_test_cycle", arguments: { cycleId: "cycle-1" } }), principal(), "proj-1");
      expect(res.result.isError).toBe(false);
      expect(JSON.parse(res.result.content[0].text).plan).toBeNull();
      expect(JSON.stringify(res)).not.toContain("Private foreign Plan");
    });

    it("omits plan rather than failing get_test_cycle when getPlan rejects", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy({ getPlan: jest.fn().mockRejectedValue(new Error("Plan not found")) });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_cycle", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect(JSON.parse(res.result.content[0].text).plan).toBeNull();
    });

    it("denies get_test_cycle for a cycle belonging to another project", async () => {
      const { db } = makeDb({ cycleProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_cycle", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
    });

    it("returns a tool error for get_test_cycle when the cycle does not exist", async () => {
      const { db } = makeDb({ cycleProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_cycle", arguments: { cycleId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/not found/i);
    });

    it("rejects get_test_cycle without cycleId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_test_cycle", arguments: {} }), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"cycleId"/i);
    });
  });

  describe("create_cycle_from_testcases", () => {
    it("creates a cycle and adds only the valid test cases, reporting invalid ids separately", async () => {
      const { db } = makeDb({ ownedTestcaseIds: ["tc-1", "tc-2"] });
      const legacy = makeLegacy({
        createCycleWithTestcasesForUser: jest.fn().mockResolvedValue({
          cycle: { id: "cycle-new", name: "Sprint 12 Run" },
          requested: 2, added: 2, skipped: 0
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", {
          name: "create_cycle_from_testcases",
          arguments: { name: "Sprint 12 Run", testcaseIds: ["tc-1", "tc-2", "tc-ghost"] }
        }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).createCycleWithTestcasesForUser).toHaveBeenCalledWith(
        "user-7", "proj-1", expect.objectContaining({
          name: "Sprint 12 Run", testcaseIds: ["tc-1", "tc-2"]
        })
      );
      expect((legacy as any).createCycle).not.toHaveBeenCalled();
      expect((legacy as any).addCycleTestCases).not.toHaveBeenCalled();
      const body = JSON.parse(res.result.content[0].text);
      expect(body.cycle.id).toBe("cycle-new");
      expect(body.testcasesRequested).toBe(3);
      expect(body.testcasesAdded).toBe(2);
      expect(body.invalidTestcaseIds).toEqual(["tc-ghost"]);
    });

    it("deduplicates repeated testcaseIds before adding", async () => {
      const { db } = makeDb({ ownedTestcaseIds: ["tc-1"] });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { name: "Run", testcaseIds: ["tc-1", "tc-1"] } }),
        principal(),
        "proj-1"
      );
      expect((legacy as any).createCycleWithTestcasesForUser).toHaveBeenCalledWith(
        "user-1", "proj-1", expect.objectContaining({ testcaseIds: ["tc-1"] })
      );
    });

    it("creates an empty cycle through the atomic native writer when every id is invalid", async () => {
      const { db } = makeDb({ ownedTestcaseIds: [] });
      const legacy = makeLegacy({
        createCycleWithTestcasesForUser: jest.fn().mockResolvedValue({
          cycle: { id: "cycle-new" }, requested: 0, added: 0, skipped: 0
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { name: "Run", testcaseIds: ["tc-ghost"] } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).createCycleWithTestcasesForUser).toHaveBeenCalledWith(
        "user-1", "proj-1", expect.objectContaining({ testcaseIds: [] })
      );
      expect((legacy as any).addCycleTestCases).not.toHaveBeenCalled();
      const body = JSON.parse(res.result.content[0].text);
      expect(body.testcasesAdded).toBe(0);
      expect(body.invalidTestcaseIds).toEqual(["tc-ghost"]);
    });

    it("denies create_cycle_from_testcases when planId belongs to another project", async () => {
      const { db } = makeDb({ planProject: "proj-OTHER", ownedTestcaseIds: ["tc-1"] });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { name: "Run", testcaseIds: ["tc-1"], planId: "plan-x" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).createCycleWithTestcasesForUser).not.toHaveBeenCalled();
    });

    it("fails a rejected non-Approved selection before returning any cycle", async () => {
      const { db } = makeDb({ ownedTestcaseIds: ["tc-1"] });
      const legacy = makeLegacy({
        createCycleWithTestcasesForUser: jest.fn().mockRejectedValue(
          new Error("Only Approved test cases can be added to a test run")
        )
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases",
          arguments: { name: "Unapproved Run", testcaseIds: ["tc-1"] } }),
        principal(), "proj-1"
      );
      expect(res.error).toBeDefined();
      expect((legacy as any).createCycleWithTestcasesForUser).toHaveBeenCalledTimes(1);
      expect((legacy as any).createCycle).not.toHaveBeenCalled();
    });

    it("rejects create_cycle_from_testcases missing name or testcaseIds, and for a read-scoped token", async () => {
      const { db } = makeDb({ ownedTestcaseIds: ["tc-1"] });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const missingName: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { testcaseIds: ["tc-1"] } }),
        principal(),
        "proj-1"
      );
      expect(missingName.error.message).toMatch(/"name"/i);

      const missingIds: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { name: "Run" } }),
        principal(),
        "proj-1"
      );
      expect(missingIds.error.message).toMatch(/non-empty array/i);

      const scopeRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_cycle_from_testcases", arguments: { name: "Run", testcaseIds: ["tc-1"] } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(scopeRes.error.code).toBe(RpcCode.ScopeDenied);
    });
  });

  describe("list_executions / get_execution / update_execution_result project scoping", () => {
    it("lists executions for a cycle that belongs to the token's project", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_executions", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).executions).toHaveBeenCalledWith("cycle-1");
      expect(JSON.parse(res.result.content[0].text).executions).toHaveLength(1);
    });

    it("denies list_executions for a cycle belonging to another project", async () => {
      const { db } = makeDb({ cycleProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "list_executions", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).executions).not.toHaveBeenCalled();
    });

    it("rejects list_executions without cycleId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "list_executions", arguments: {} }), principal(), "proj-1");
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"cycleId"/i);
    });

    it("returns an execution by id when it belongs to the token's project", async () => {
      const { db } = makeDb({ executionProject: "proj-1", executionCycleId: "cycle-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_execution", arguments: { executionId: "ex-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).executions).toHaveBeenCalledWith("cycle-1");
      expect(JSON.parse(res.result.content[0].text).id).toBe("ex-1");
    });

    it("denies get_execution/update_execution_result for an execution belonging to another project", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", executionProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);

      const getRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_execution", arguments: { executionId: "ex-1" } }),
        principal(),
        "proj-1"
      );
      expect(getRes.error.code).toBe(RpcCode.ProjectScopeDenied);

      const updateRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_execution_result", arguments: { executionId: "ex-1", status: "Passed" } }),
        principal(),
        "proj-1"
      );
      expect(updateRes.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).updateExecution).not.toHaveBeenCalled();
    });

    it("returns a tool error for get_execution/update_execution_result when the execution does not exist", async () => {
      const { db } = makeDb({ executionProject: undefined });
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const getRes: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_execution", arguments: { executionId: "ghost" } }),
        principal(),
        "proj-1"
      );
      expect(getRes.error.code).toBe(RpcCode.ToolExecutionError);
      expect(getRes.error.message).toMatch(/not found/i);
    });

    it("rejects get_execution and update_execution_result without executionId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "get_execution", arguments: {} }), principal(), "proj-1") as any).error.message
      ).toMatch(/"executionId"/i);
      expect(
        (await svc.handleRequest(rpc("tools/call", { name: "update_execution_result", arguments: {} }), principal(), "proj-1") as any)
          .error.message
      ).toMatch(/"executionId"/i);
    });

    it("updates an execution's result, attributed to the token's user (not the agent actor)", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1", executionProject: "proj-1", executionCycleId: "cycle-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_execution_result", arguments: { executionId: "ex-1", status: "Passed", assigneeId: null } }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).updateExecution).toHaveBeenCalledWith("ex-1", "user-7", { status: "Passed", assigneeId: null });
      expect((legacy as any).executions).toHaveBeenCalledWith("cycle-1");
    });

    it("rejects update_execution_result for a read-scoped token", async () => {
      const { db } = makeDb({ executionProject: "proj-1", executionCycleId: "cycle-1" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "update_execution_result", arguments: { executionId: "ex-1", status: "Passed" } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ScopeDenied);
      expect((legacy as any).updateExecution).not.toHaveBeenCalled();
    });
  });

  describe("bulk_record_execution_results", () => {
    it("records every valid item and reports a per-item failure without stopping the batch", async () => {
      const { db, query } = makeDb({ executionProject: "proj-1", executionCycleId: "cycle-1" });
      // Route ex-1/ex-2 as owned, ex-ghost as not found, without disturbing the default
      // makeDb("FROM executions e") single-shape mock — override the query fn directly since
      // requireExecutionOwner is called per item with different ids.
      query.mockImplementation((sql: string, params?: unknown[]) => {
        if (sql.includes("SELECT p.settings, t.scopes")) return Promise.resolve({ rows: [approvedMcpRow()] });
        if (sql.includes("FROM actors a JOIN agents g")) return Promise.resolve({ rows: [] });
        if (sql.includes("FROM executions e")) {
          const id = (params as string[])?.[0];
          if (id === "ex-ghost") return Promise.resolve({ rows: [] });
          return Promise.resolve({ rows: [{ project_id: "proj-1", cycle_id: "cycle-1" }] });
        }
        return Promise.resolve({ rows: [] });
      });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", {
          name: "bulk_record_execution_results",
          arguments: {
            results: [
              { executionId: "ex-1", status: "Passed" },
              { executionId: "ex-ghost", status: "Failed" },
              { executionId: "ex-2", status: "Blocked", assigneeId: null }
            ]
          }
        }),
        principal({ userId: "user-7" }),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      const body = JSON.parse(res.result.content[0].text);
      expect(body.total).toBe(3);
      expect(body.succeeded).toBe(2);
      expect(body.failed).toBe(1);
      expect(body.results[1]).toEqual({ index: 1, executionId: "ex-ghost", ok: false, error: "Execution not found" });
      expect((legacy as any).updateExecution).toHaveBeenCalledTimes(2);
      // Attributed to the token's user, exactly like update_execution_result/record_execution_result.
      expect((legacy as any).updateExecution).toHaveBeenNthCalledWith(1, "ex-1", "user-7", { status: "Passed" });
      expect((legacy as any).updateExecution).toHaveBeenNthCalledWith(2, "ex-2", "user-7", { status: "Blocked", assigneeId: null });
    });

    it("reports a per-item failure for an execution in another project without touching it", async () => {
      const { db, query } = makeDb();
      query.mockImplementation((sql: string, params?: unknown[]) => {
        if (sql.includes("SELECT p.settings, t.scopes")) return Promise.resolve({ rows: [approvedMcpRow()] });
        if (sql.includes("FROM actors a JOIN agents g")) return Promise.resolve({ rows: [] });
        if (sql.includes("FROM executions e")) {
          const id = (params as string[])?.[0];
          return Promise.resolve({ rows: [{ project_id: id === "ex-foreign" ? "proj-OTHER" : "proj-1", cycle_id: "cycle-1" }] });
        }
        return Promise.resolve({ rows: [] });
      });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", {
          name: "bulk_record_execution_results",
          arguments: { results: [{ executionId: "ex-foreign", status: "Passed" }, { executionId: "ex-1", status: "Passed" }] }
        }),
        principal(),
        "proj-1"
      );
      const body = JSON.parse(res.result.content[0].text);
      expect(body.results[0]).toEqual({
        index: 0,
        executionId: "ex-foreign",
        ok: false,
        error: "Execution belongs to a different project than this token"
      });
      expect(body.results[1].ok).toBe(true);
      expect((legacy as any).updateExecution).toHaveBeenCalledTimes(1);
      expect((legacy as any).updateExecution).toHaveBeenCalledWith("ex-1", "user-1", { status: "Passed" });
    });

    it("rejects an empty results array, an over-limit batch, and items missing executionId", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const empty: any = await svc.handleRequest(
        rpc("tools/call", { name: "bulk_record_execution_results", arguments: { results: [] } }),
        principal(),
        "proj-1"
      );
      expect(empty.error.message).toMatch(/non-empty array/i);

      const tooMany: any = await svc.handleRequest(
        rpc("tools/call", {
          name: "bulk_record_execution_results",
          arguments: { results: Array.from({ length: 201 }, (_, i) => ({ executionId: `ex-${i}`, status: "Passed" })) }
        }),
        principal(),
        "proj-1"
      );
      expect(tooMany.error.message).toMatch(/limited to 200/i);

      const missingId: any = await svc.handleRequest(
        rpc("tools/call", { name: "bulk_record_execution_results", arguments: { results: [{ status: "Passed" }] } }),
        principal(),
        "proj-1"
      );
      const missingBody = JSON.parse(missingId.result.content[0].text);
      expect(missingBody.results[0].ok).toBe(false);
      expect(missingBody.results[0].error).toMatch(/"executionId"/i);
    });

    it("rejects bulk_record_execution_results for a read-scoped token", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "bulk_record_execution_results", arguments: { results: [{ executionId: "ex-1", status: "Passed" }] } }),
        principal({ scopes: ["read"] }),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ScopeDenied);
      expect((legacy as any).updateExecution).not.toHaveBeenCalled();
    });
  });

  describe("get_test_execution_summary", () => {
    it("summarizes a single cycle by reusing executionReport with a run filter", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy({
        executionReport: jest.fn().mockResolvedValue({
          filterBy: "run",
          filterValue: "cycle-1",
          rows: [{ groupId: "cycle-1", groupName: "Cycle 1", Passed: 3, Failed: 1, Blocked: 0, Skipped: 0, Untested: 2, Retest: 0, total: 6 }]
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_execution_summary", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.result.isError).toBe(false);
      expect((legacy as any).executionReport).toHaveBeenCalledWith("proj-1", { filterBy: "run", filterValue: "cycle-1" });
      const body = JSON.parse(res.result.content[0].text);
      expect(body.scope).toBe("cycle");
      expect(body).toMatchObject({ Passed: 3, Failed: 1, Blocked: 0, Skipped: 0, Untested: 2, Retest: 0, total: 6 });
    });

    it("returns all zeros for a cycle with no executions yet, rather than erroring", async () => {
      const { db } = makeDb({ cycleProject: "proj-1" });
      const legacy = makeLegacy({ executionReport: jest.fn().mockResolvedValue({ filterBy: "run", filterValue: "cycle-1", rows: [] }) });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_execution_summary", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      const body = JSON.parse(res.result.content[0].text);
      expect(body).toMatchObject({ Passed: 0, Failed: 0, Blocked: 0, Skipped: 0, Untested: 0, Retest: 0, total: 0 });
    });

    it("aggregates across every cycle in the project when cycleId is omitted", async () => {
      const { db } = makeDb();
      const legacy = makeLegacy({
        executionReport: jest.fn().mockResolvedValue({
          filterBy: "overall",
          filterValue: null,
          rows: [
            { groupId: "cycle-1", groupName: "Cycle 1", Passed: 3, Failed: 1, Blocked: 0, Skipped: 0, Untested: 2, Retest: 0, total: 6 },
            { groupId: "cycle-2", groupName: "Cycle 2", Passed: 1, Failed: 0, Blocked: 1, Skipped: 0, Untested: 0, Retest: 0, total: 2 }
          ]
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(rpc("tools/call", { name: "get_test_execution_summary", arguments: {} }), principal(), "proj-1");
      expect((legacy as any).executionReport).toHaveBeenCalledWith("proj-1", { filterBy: "overall" });
      const body = JSON.parse(res.result.content[0].text);
      expect(body.scope).toBe("project");
      expect(body.cycleCount).toBe(2);
      expect(body).toMatchObject({ Passed: 4, Failed: 1, Blocked: 1, Skipped: 0, Untested: 2, Retest: 0, total: 8 });
    });

    it("denies get_test_execution_summary for a cycle belonging to another project, and rejects one that does not exist", async () => {
      const { db } = makeDb({ cycleProject: "proj-OTHER" });
      const legacy = makeLegacy();
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "get_test_execution_summary", arguments: { cycleId: "cycle-1" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ProjectScopeDenied);
      expect((legacy as any).executionReport).not.toHaveBeenCalled();
    });
  });

  describe("argument validation & error mapping", () => {

    it("rejects search_knowledge_base without q", async () => {
      const { db } = makeDb();
      const svc = new McpService(makeLegacy(), db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "search_knowledge_base", arguments: {} }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toMatch(/"q"/i);
    });

    it("maps an underlying service exception onto a ToolExecutionError", async () => {
      const { db } = makeDb({ mcpActorId: "mcp-actor-1" });
      const legacy = makeLegacy({
        createBug: jest.fn().mockRejectedValue({
          getResponse: () => ({ error: "title is required" })
        })
      });
      const svc = new McpService(legacy, db, writableLimits);
      const res: any = await svc.handleRequest(
        rpc("tools/call", { name: "create_bug", arguments: { title: "x" } }),
        principal(),
        "proj-1"
      );
      expect(res.error.code).toBe(RpcCode.ToolExecutionError);
      expect(res.error.message).toBe("title is required");
    });
  });
});


describe("MCP native model draft preview", () => {
  const savedFlag = process.env.TESBO_MODEL_PREVIEW_ENABLED;
  const draft = () => ({ schemaVersion: "tesbo-fsm-draft/1", semantics: "SEQUENTIAL_FSM", initialStateId: "draft",
    states: [{ id: "draft", label: "Draft" }, { id: "approved", label: "Approved" }],
    transitions: [{ id: "approve", from: "draft", to: "approved", action: "Approve", expectedObservation: "Approval recorded" }] });
  const call = (args: unknown = { model: draft() }) => rpc("tools/call", { name: "preview_behavior_model_draft", arguments: args });
  function setup(limits: PlanLimitsService = writableLimits) {
    const legacy = makeLegacy();
    const query = jest.fn(async (sql: string) => ({ rows: sql.includes("SELECT p.settings, t.scopes") ? [approvedMcpRow()] : [{ allowed: true }] }));
    const db = { query } as unknown as DatabaseService;
    const preview = new ModelStudioPreview(db, legacy as unknown as LegacyService);
    const invoked = jest.spyOn(preview, "previewForUser");
    const svc = new McpService(legacy, db, limits, undefined, undefined, preview);
    return { legacy, query, invoked, svc };
  }
  beforeEach(() => { process.env.TESBO_MODEL_PREVIEW_ENABLED = "1"; });
  afterEach(() => {
    if (savedFlag === undefined) delete process.env.TESBO_MODEL_PREVIEW_ENABLED;
    else process.env.TESBO_MODEL_PREVIEW_ENABLED = savedFlag;
  });
  it("advertises a bounded exact schema and returns the shared native result without writes", async () => {
    const { svc, query } = setup();
    const list: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
    expect(list.result.tools).toHaveLength(proposalReviewPreviewEnabled() ? 56 : 46);
    expect(new Set(list.result.tools.map((tool: any) => tool.name)).size).toBe(proposalReviewPreviewEnabled() ? 56 : 46);
    const tool = list.result.tools.find((t: any) => t.name === "preview_behavior_model_draft");
    expect(tool.inputSchema).toMatchObject({ additionalProperties: false, required: ["model"],
      properties: { model: { additionalProperties: false, properties: { states: { maxItems: 32 }, transitions: { maxItems: 64 } } } } });
    const result: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.result.content[0].text)).toEqual(previewDraftModel(draft()));
    expect(query.mock.calls.every(([sql]) => /^SELECT\b/i.test(String(sql).trim()))).toBe(true);
  });
  it.each([{}, [], null, { model: draft(), projectId: "foreign" }, { model: { ...draft(), approved: true } }])("refuses invalid arguments %#", async args => {
    const { svc } = setup();
    const result: any = await svc.handleRequest(call(args), principal(), "proj-1");
    expect(result.error).toMatchObject({ code: RpcCode.ToolExecutionError, data: { code: "INVALID_MODEL", httpStatus: 400 } });
  });
  it("preserves explicit unsupported and disabled codes", async () => {
    const { svc } = setup();
    const unsupported: any = await svc.handleRequest(call({ model: { ...draft(), semantics: "CONCURRENT" } }), principal(), "proj-1");
    expect(unsupported.error.data).toEqual({ code: "UNSUPPORTED_SEMANTICS", httpStatus: 422 });
    delete process.env.TESBO_MODEL_PREVIEW_ENABLED;
    const disabled: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(disabled.error.data).toEqual({ code: "MODEL_PREVIEW_DISABLED", httpStatus: 503 });
  });
  it("fails closed if the native service is missing", async () => {
    const { db } = makeDb();
    const svc = new McpService(makeLegacy(), db, writableLimits);
    const result: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(result.error.data).toEqual({ code: "MODEL_PREVIEW_UNAVAILABLE", httpStatus: 503 });
  });
  it("blocks read scope, cross-project and a write lock before the native validator", async () => {
    const limits = { assertProjectWritable: jest.fn().mockRejectedValue(new ForbiddenException({ error: "Project locked" })) } as unknown as PlanLimitsService;
    const { svc, invoked } = setup(limits);
    const read: any = await svc.handleRequest(call(), principal({ scopes: ["read"] }), "proj-1");
    expect(read.error.code).toBe(RpcCode.ScopeDenied);
    const foreign: any = await svc.handleRequest(call(), principal(), "foreign");
    expect(foreign.error.code).toBe(RpcCode.ProjectScopeDenied);
    const locked: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(locked.error.message).toBe("Project locked");
    expect(invoked).not.toHaveBeenCalled();
  });
  it("blocks revoked membership at dispatch and at the native completion fence", async () => {
    const { svc, legacy, invoked, query } = setup();
    jest.spyOn(legacy, "requireProjectAccess").mockRejectedValueOnce(new ForbiddenException("Removed"));
    const revoked: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(revoked.error.code).toBe(RpcCode.ProjectScopeDenied);
    expect(invoked).not.toHaveBeenCalled();
    query.mockImplementation(async (sql: string) => ({ rows: sql.includes("SELECT p.settings, t.scopes") ? [approvedMcpRow()] : sql.includes("AS allowed") ? [{ allowed: false }] : [] }));
    const raced: any = await svc.handleRequest(call(), principal(), "proj-1");
    expect(raced.error.message).toContain("Project access changed");
    expect(raced.result).toBeUndefined();
  });
});


describe("MCP project consent and named credential grants", () => {
  it.each(["initialize", "tools/list", "ping", "tools/call"])("denies %s when the project has not opted in", async method => {
    const { db } = makeDb({ mcpAccess: { enabled: false, revision: 0, clients: [] } });
    const legacy = makeLegacy();
    const result: any = await new McpService(legacy, db, writableLimits).handleRequest(rpc(method, { name: "list_projects" }), principal(), "proj-1");
    expect(result.error.code).toBe(RpcCode.ProjectScopeDenied);
    expect(result.result).toBeUndefined();
    expect(legacy.getProject).not.toHaveBeenCalled();
  });
  it.each(["missing", "expired", "unapproved"])("denies a %s credential without returning project metadata", async reason => {
    const access = approvedMcpRow().settings.externalMcpAccess as ProjectMcpAccess;
    if (reason === "expired") access.clients[0].expiresAt = "2000-01-01T00:00:00.000Z";
    if (reason === "unapproved") access.clients = [];
    const { db } = makeDb({ mcpAccess: reason === "missing" ? null : access });
    const result: any = await new McpService(makeLegacy(), db, writableLimits).handleRequest(rpc("tools/list"), principal(), "proj-1");
    expect(result.error.code).toBe(RpcCode.ProjectScopeDenied);
    expect(result.result).toBeUndefined();
  });
  it("filters discovery and refuses cached tools outside the approved client grant", async () => {
    const access = approvedMcpRow().settings.externalMcpAccess as ProjectMcpAccess;
    access.clients[0].allowedTools = ["list_projects"];
    const { db } = makeDb({ mcpAccess: access });
    const legacy = makeLegacy();
    const svc = new McpService(legacy, db, writableLimits);
    const list: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
    expect(list.result.tools.map((tool: any) => tool.name)).toEqual(["list_projects"]);
    const refused: any = await svc.handleRequest(rpc("tools/call", { name: "create_testcase", arguments: { title: "Forbidden" } }), principal(), "proj-1");
    expect(refused.error.code).toBe(RpcCode.ScopeDenied);
    expect(legacy.createTestCase).not.toHaveBeenCalled();
  });
  it("checks consent again on the next call after an already successful request", async () => {
    const access = approvedMcpRow().settings.externalMcpAccess as ProjectMcpAccess;
    const { db } = makeDb({ mcpAccess: access });
    const svc = new McpService(makeLegacy(), db, writableLimits);
    expect((await svc.handleRequest(rpc("initialize"), principal(), "proj-1") as any).result).toBeDefined();
    access.enabled = false;
    const refused: any = await svc.handleRequest(rpc("tools/list"), principal(), "proj-1");
    expect(refused.error.code).toBe(RpcCode.ProjectScopeDenied);
  });
});


describe("MCP consent validation and transport bypass regression", () => {
  it("leaves legacy projects off and fails closed on malformed persisted consent", () => {
    expect(readMcpAccess({})).toEqual({ enabled: false, revision: 0, clients: [] });
    expect(() => readMcpAccess({ externalMcpAccess: { enabled: true } })).toThrow();
    expect(readMcpAccess(JSON.stringify({ externalMcpAccess: { enabled: false, revision: 2, clients: [] } })).revision).toBe(2);
  });
  it.each([null, [], {}, { enabled: "true", revision: 0, clients: [] }, { enabled: true, revision: -1, clients: [] }])("rejects malformed administrative input %#", value => {
    expect(() => validateMcpAccess(value)).toThrow();
  });
  it("allows reductions on a billing-locked project, but never new, broader or extended grants", () => {
    const before = approvedMcpRow().settings.externalMcpAccess as ProjectMcpAccess;
    before.clients[0].allowedTools = ["list_projects"];
    before.clients[0].expiresAt = "2030-01-01T00:00:00.000Z";
    expect(onlyReducesMcpAccess(before, { ...before, enabled: false })).toBe(true);
    expect(onlyReducesMcpAccess(before, { ...before, clients: [] })).toBe(true);
    expect(onlyReducesMcpAccess(before, { ...before, clients: [{ ...before.clients[0], allowedTools: null }] })).toBe(false);
    expect(onlyReducesMcpAccess(before, { ...before, clients: [{ ...before.clients[0], expiresAt: null }] })).toBe(false);
    expect(onlyReducesMcpAccess({ ...before, enabled: false }, before)).toBe(false);
  });
  it.each(["notifications/initialized", "tools/list"])("checks consent before the %s shortcut for both aliases", async method => {
    const { db } = makeDb({ mcpAccess: { enabled: false, revision: 0, clients: [] } });
    const service = new McpService(makeLegacy(), db, writableLimits);
    const controller = new McpController(service);
    const body = method.startsWith("notifications/") ? { jsonrpc: "2.0", method } : rpc(method);
    const req = { apiToken: principal(), header: () => "stale.cached.session" } as never;
    for (const handle of [
      (res: never) => controller.handle(req, res, "proj-1", body),
      (res: never) => controller.handleForToken(req, res, body)
    ]) {
      const response = { status: jest.fn(), json: jest.fn(), end: jest.fn(), setHeader: jest.fn() };
      response.status.mockReturnValue(response);
      await handle(response as never);
      expect(response.status).toHaveBeenCalledWith(201);
      expect(response.json.mock.calls[0][0].error.code).toBe(RpcCode.ProjectScopeDenied);
      expect(response.end).not.toHaveBeenCalled();
      expect(response.setHeader).not.toHaveBeenCalled();
    }
  });
});

/**
 * OAuth preparation only: these are credential-agnostic permission intersection
 * regression cases. They deliberately do NOT create or authenticate OAuth tokens.
 * Existing client-grant provenance and live authorization stay in McpService.
 */
describe("MCP credential/grant intersection — reusable OAuth policy seam", () => {
  const readGrant = { scopes: ["read"] as Array<"read" | "write">, allowedTools: null };
  const fullGrant = { scopes: ["read", "write"] as Array<"read" | "write">, allowedTools: null };

  it("permits read only when BOTH credential and approved grant contain read", () => {
    expect(hasApprovedMcpToolPermission(["read"], readGrant, "read", "list_testcases")).toBe(true);
    expect(hasApprovedMcpToolPermission([], readGrant, "read", "list_testcases")).toBe(false);
    expect(hasApprovedMcpToolPermission(["read"], { scopes: [], allowedTools: null }, "read", "list_testcases")).toBe(false);
  });

  it("does not upgrade an API or future OAuth credential with a broader grant", () => {
    expect(hasApprovedMcpToolPermission(["read"], fullGrant, "write", "stage_requirement_change_bundle")).toBe(false);
    expect(hasApprovedMcpToolPermission(["write"], readGrant, "write", "stage_requirement_change_bundle")).toBe(false);
    expect(hasApprovedMcpToolPermission(["read", "write"], fullGrant, "write", "stage_requirement_change_bundle")).toBe(true);
  });

  it("honors a named-tool allowlist even when both sides have write", () => {
    const restricted = { ...fullGrant, allowedTools: ["list_testcases"] };
    expect(hasApprovedMcpToolPermission(["read", "write"], restricted, "write", "stage_requirement_change_bundle")).toBe(false);
    expect(hasApprovedMcpToolPermission(["read", "write"], restricted, "read", "list_testcases")).toBe(true);
  });

  it("fails closed for an empty allowlist and never infers scope from a tool name", () => {
    expect(hasApprovedMcpToolPermission(["read", "write"], { ...fullGrant, allowedTools: [] }, "write", "stage_requirement_change_bundle")).toBe(false);
    expect(hasApprovedMcpToolPermission(["read"], fullGrant, "write", "list_testcases")).toBe(false);
  });

  it("does not mutate permission sources during evaluation", () => {
    const scopes = Object.freeze(["read", "write"]);
    const allowedTools = Object.freeze(["list_testcases"]);
    const grant = { scopes: Object.freeze(["read"] as Array<"read" | "write">), allowedTools };
    expect(hasApprovedMcpToolPermission(scopes, grant, "read", "list_testcases")).toBe(true);
    expect(scopes).toEqual(["read", "write"]);
    expect(allowedTools).toEqual(["list_testcases"]);
  });
});


describe("explicit MCP runtime candidate discovery",()=>{
  const name=RUNTIME_CANDIDATE_DISCOVERY_TOOL;
  const tokenId=principal().tokenId;
  const grant=(allowedTools:string[]|null)=>({tokenId,clientName:"Scoped fixture",scopes:["read"] as Array<"read"|"write">,allowedTools,expiresAt:null});
  it("does not expand an existing wildcard or OAuth grant and treats opt-in as an access expansion",()=>{
    expect(hasApprovedMcpToolPermission(["read"],grant(null),"read",name)).toBe(false);
    expect(hasApprovedMcpToolPermission(["read"],grant([name]),"read",name)).toBe(true);
    expect(hasApprovedMcpToolPermission(["write"],grant([name]),"read",name)).toBe(false);
    expect(hasApprovedMcpToolPermission(["read"],{kind:"oauth_client",scopes:["read"],allowedTools:[name]},"read",name)).toBe(false);
    expect(hasApprovedMcpToolPermission(["read"],grant(null),"read","list_projects")).toBe(true);
    const old:ProjectMcpAccess={enabled:true,revision:1,clients:[grant(null)]};
    const named:ProjectMcpAccess={...old,clients:[grant([name])]};
    expect(onlyReducesMcpAccess(old,named)).toBe(false);
    expect(onlyReducesMcpAccess(named,{...named,clients:[]})).toBe(true);
    expect(onlyReducesMcpAccess(old,{...old,clients:[grant(["list_projects"])]})).toBe(true);
  });
  it("hides discovery and rejects direct invocation without named consent",async()=>{
    for(const allowedTools of [null,["list_projects"]]){
      const {db}=makeDb({mcpAccess:{enabled:true,revision:1,clients:[grant(allowedTools)]}});
      const svc=new McpService(makeLegacy(),db,writableLimits);
      const catalog:any=await svc.handleRequest(rpc("tools/list"),principal(),"proj-1");
      expect(catalog.result.tools.some((tool:any)=>tool.name===name)).toBe(false);
      const call:any=await svc.handleRequest(rpc("tools/call",{name,arguments:{subjectId:"record-submit"}}),principal(),"proj-1");
      expect(call.error.code).toBe(RpcCode.ScopeDenied);
    }
  });
  it("advertises the named read tool only for the explicitly allowed project client",async()=>{
    const {db}=makeDb({mcpAccess:{enabled:true,revision:1,clients:[grant([name])]}});
    const svc=new McpService(makeLegacy(),db,writableLimits);
    const catalog:any=await svc.handleRequest(rpc("tools/list"),principal({scopes:["read"]}),"proj-1");
    expect(catalog.result.tools.map((tool:any)=>tool.name)).toEqual([name]);
    expect(catalog.result.tools[0].inputSchema).toMatchObject({required:["subjectId"],additionalProperties:false});
  });
  it("invalidates catalog sessions when named discovery consent changes",async()=>{
    const identity = principal({scopes:["read"]});
    const wildcard = grant(null);
    const named = grant([name]);
    const snapshot = async (client: typeof wildcard) => {
      const {db} = makeDb({mcpAccess:{enabled:true,revision:1,clients:[client]}});
      const svc = new McpService(makeLegacy(),db,writableLimits);
      const init:any = await svc.handleRequest(rpc("initialize"),identity,"proj-1");
      const list:any = await svc.handleRequest(rpc("tools/list"),identity,"proj-1");
      const version:string = init.result.serverInfo.version;
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({tools:list.result.tools,instructions:MCP_SERVER_INSTRUCTIONS}))
        .digest("hex").slice(0,16);
      expect(version).toBe(svc.serverVersion.replace(/\.[0-9a-f]{16}$/, "") + "." + fingerprint);
      return {svc,version,session:svc.newSessionId(version)};
    };
    const before = await snapshot(wildcard);
    const after = await snapshot(named);
    expect(before.version).not.toBe(after.version);
    expect(before.svc.isCurrentSession(before.session,identity,wildcard)).toBe(true);
    expect(after.svc.isCurrentSession(before.session,identity,named)).toBe(false);
    expect(after.svc.isCurrentSession(after.session,identity,named)).toBe(true);
    expect(before.svc.isCurrentSession(after.session,identity,wildcard)).toBe(false);
    expect(before.svc.isCurrentSession(before.session,identity,grant(["list_projects"]))).toBe(false);
  });
  it("refuses to configure this data purpose through an OAuth client grant",()=>{
    expect(()=>validateMcpAccess({enabled:true,revision:1,clients:[{
      kind:"oauth_client",oauthClientId:"https://example.test/client",clientName:"OAuth fixture",
      scopes:["read"],allowedTools:[name],expiresAt:null
    }]})).toThrow();
  });
});
