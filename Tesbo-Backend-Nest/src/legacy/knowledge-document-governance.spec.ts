import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { isGovernedDocumentType, isManagedDocumentProposalType, managedDocumentProposalSkillTargets, normalizeGovernedMetadata } from "./governed-document-metadata";
import type { PoolClient } from "pg";
import type { StorageService } from "../storage/storage.service";
import type { DatabaseService } from "../database/database.service";
import { makeLegacy } from "./test-helpers/legacy-service.fixture";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const DOCUMENT = "20000000-0000-4000-8000-000000000002";
const USER = "30000000-0000-4000-8000-000000000003";

describe("current knowledge source disclosure", () => {
  function fixture() {
    let member = true;
    const withdraw = () => { member = false; };
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("FOR SHARE OF p,pm,om,u")) return { rows: member ? [{ organization_id: "org" }] : [] };
      if (sql.includes("FROM knowledge_documents WHERE") || sql.includes("FROM knowledge_files WHERE")) {
        return { rows: [{ id: DOCUMENT, project_id: PROJECT, organization_id: "org", folder_id: "folder",
          storage_key: "private", title: "Session", original_file_name: "session.txt", mime_type: "text/plain" }] };
      }
      if (sql.includes("WITH RECURSIVE path")) return { rows: [{ id: "folder", name: "Knowledge base" }] };
      throw new Error("Unexpected source query");
    });
    const transaction = <T>(read: (client: PoolClient) => Promise<T>) => read({ query } as unknown as PoolClient);
    const storage = { exists: jest.fn(async () => true), getAccessUrl: jest.fn(async () => {
      withdraw();
      return { redirectUrl: "https://storage.invalid/private" };
    }) };
    const svc = makeLegacy({ transaction } as unknown as DatabaseService, { storage: storage as unknown as StorageService });
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: PROJECT } as never);
    return { svc, query, withdraw, storage };
  }

  it.each(["document", "file"] as const)("uses the transactional membership read before disclosing a current %s", async kind => {
    const { svc, query, withdraw } = fixture();
    const read = () => kind === "document" ? svc.getKnowledgeDocument(PROJECT, USER, DOCUMENT) : svc.getKnowledgeFile(PROJECT, USER, DOCUMENT);
    expect(await read()).toMatchObject({ id: DOCUMENT, projectId: PROJECT, breadcrumb: [{ name: "Knowledge base" }] });
    query.mockClear();
    withdraw();
    await expect(read()).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain("FOR SHARE OF p,pm,om,u");
  });

  it("withholds the prepared URL when current authority changes during storage lookup", async () => {
    const { svc, storage } = fixture();
    await expect(svc.getKnowledgeFileAccess(PROJECT, USER, DOCUMENT, false)).rejects.toBeInstanceOf(ForbiddenException);
    expect(storage.getAccessUrl).toHaveBeenCalledTimes(1);
  });
});

// These boundary regressions use synthetic SQL responses. Exact snapshot persistence,
// transaction atomicity and concurrency are covered by knowledge-document-writes.db.spec.ts.
describe("AI memory review authority", () => {
  function fixture() {
    const doc = { id: DOCUMENT, project_id: PROJECT, document_type: "ai_memory", status: "draft", title: "Candidate", edit_revision: "a".repeat(64) };
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("project_members")) return { rows: [{ role: "owner" }] };
      return { rows: [doc] };
    });
    const svc = makeLegacy({ query } as unknown as DatabaseService);
    jest.spyOn(svc, "requireProjectAccess").mockResolvedValue({ id: PROJECT } as never);
    jest.spyOn(svc, "logProjectActivity").mockResolvedValue(undefined);
    const review = svc.approveAiMemory.bind(svc) as (...args: unknown[]) => Promise<unknown>;
    return { query, review };
  }

  it("refuses an administrator-owned API token before any document update", async () => {
    const { query, review } = fixture();
    await expect(review(PROJECT, USER, DOCUMENT, { expectedRevision: "a".repeat(64) }, { kind: "api_token" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(query.mock.calls.some(([sql]) => /UPDATE|INSERT/.test(sql))).toBe(false);
  });

  it("does not infer an interactive human principal from the presence of a user id", async () => {
    const { query, review } = fixture();
    await expect(review(PROJECT, USER, DOCUMENT, { expectedRevision: "a".repeat(64) })).rejects.toBeInstanceOf(ForbiddenException);
    expect(query.mock.calls.some(([sql]) => /UPDATE|INSERT/.test(sql))).toBe(false);
  });

  it("requires the exact revision that the human reviewed", async () => {
    const { query, review } = fixture();
    await expect(review(PROJECT, USER, DOCUMENT, {}, { kind: "human_session" })).rejects.toBeInstanceOf(BadRequestException);
    expect(query.mock.calls.some(([sql]) => /UPDATE|INSERT/.test(sql))).toBe(false);
  });
});

describe("Managed document proposal routing", () => {
  it.each([
    ["user_manual", "internal", "user_manuals", "manual_revision"],
    ["user_manual", "external", "user_manuals", "manual_revision"],
    ["policy", "internal", "policies", "policy_revision"],
    ["policy", "external", "policies", "policy_revision"],
  ])("routes %s / %s only to its own skill operation", (type, audience, module, operation) => {
    expect(isManagedDocumentProposalType(type)).toBe(true);
    expect(managedDocumentProposalSkillTargets(type, audience)).toEqual([{ module, subtype: audience, operation }]);
  });
  it.each(["architecture", "security_control", "general", "skill", "", "Policy", null, undefined])(
    "refuses an unsupported proposal type %s rather than routing it as policy",
    (type) => {
      expect(isManagedDocumentProposalType(type)).toBe(false);
      expect(() => managedDocumentProposalSkillTargets(type, "internal")).toThrow(BadRequestException);
    }
  );
});


describe("Project-shared architecture metadata", () => {
  const metadata = {
    schemaVersion: "tesbo-governed-document/1", audience: "internal", subtype: "architecture_description",
    confidentiality: "internal", distribution: "internal",
    sourceAuthority: { kind: "internal", label: "Architecture owner", reference: null },
    effectivity: { from: null, to: null }, enforcementRefs: [],
  };
  it.each(["architecture_description", "decision_record", "interface_design", "data_model", "deployment_view", "architecture_constraint"])("admits %s without granting an agent proposal route", (subtype) => {
    expect(isGovernedDocumentType("architecture")).toBe(true);
    expect(isManagedDocumentProposalType("architecture")).toBe(false);
    expect(normalizeGovernedMetadata({ ...metadata, subtype }, "architecture")).toEqual({ ...metadata, subtype });
  });
  it.each([
    { audience: "external" }, { confidentiality: "confidential" }, { confidentiality: "restricted" },
    { confidentiality: "public" }, { distribution: "withheld" }, { distribution: "external" },
    { subtype: "manual" }, { subtype: "policy" }, { enforcementRefs: ["CONTROL-1"] },
  ])("refuses unsupported architecture metadata %j", (change) => {
    expect(() => normalizeGovernedMetadata({ ...metadata, ...change }, "architecture")).toThrow(BadRequestException);
  });
  it("preserves the existing manual/policy contracts and exact date checks", () => {
    expect(normalizeGovernedMetadata({ ...metadata, subtype: "manual", audience: "external" }, "user_manual").audience).toBe("external");
    expect(normalizeGovernedMetadata({ ...metadata, subtype: "policy", enforcementRefs: ["P-1"] }, "policy").enforcementRefs).toEqual(["P-1"]);
    expect(() => normalizeGovernedMetadata({ ...metadata, effectivity: { from: "2026-02-31", to: null } }, "architecture")).toThrow(BadRequestException);
  });
});
