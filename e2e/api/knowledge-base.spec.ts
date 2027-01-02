import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { bulkCreateApprovedTestcases } from "../utils/testcase-approval";
import { randomUUID } from "node:crypto";
import { emailDomain } from "../utils/env";
import { zipEntryNames, zipEntryText } from "../utils/zip";
import { exec, literal, scalar } from "../utils/psql";
import { activeProjectIdsOldestFirst, readBillingState, setBillingState, setGraceWindow, setProPlan } from "../utils/billing-db";
import {
  anonymousContext,
  detachUserByEmail,
  loginAs,
  provisionRbacTenant,
  rbacSuiteSkipReason,
  seedFixtureUser,
  setProjectRole,
  type RbacTenant,
} from "../utils/rbac-tenant";

/*
 * Knowledge Base v2 — folders, documents, versions, AI memory, search, summary, export.
 *
 * Wave 5. Comments live in api/kb-comments.spec.ts and files in api/kb-files.spec.ts, each on its own
 * disposable workspace: all three files delete folders recursively, and a recursive delete in one
 * would take the others' fixtures with it if they shared a project.
 *
 * The permission model here is not the workspace role matrix the rest of the suite tests, and the
 * difference is the point of the ROLE block below:
 *
 *   - reads (tree, summary, get, list, items, search)  →  any project member
 *   - mutations (update / move / delete)               →  owner, manager, OR the item's own creator
 *     (kbRequireMutateAccess) — so a qa_engineer may edit what they made and nothing else
 *   - restore-from-trash and AI-memory approve/reject  →  owner or manager only
 *     (kbRequireOwnerOrManager) — the only three operations that gate is used for
 *
 * Teardown goes through Postgres because the DELETE endpoints are themselves under test (they
 * soft-delete, refuse the root folder, and cascade), so a test proving what delete does must not
 * depend on delete to clean up.
 */

test.describe("knowledge base v2 — folders and documents", () => {
  let tenant: RbacTenant | null = null;
  let asOwner: APIRequestContext;
  let asManager: APIRequestContext;
  let asQa: APIRequestContext;
  let asGuest: APIRequestContext;
  let anon: APIRequestContext;

  /** The project's root folder id, resolved once from the tree endpoint. */
  let rootFolderId = "";

  test.beforeAll(async () => {
    tenant = await provisionRbacTenant("knowledge-base");
    if (!tenant) return;
    asOwner = await loginAs(tenant.owner);
    asManager = await loginAs(tenant.manager);
    asQa = await loginAs(tenant.qa);
    asGuest = await loginAs(tenant.guest);
    anon = await anonymousContext();

    purgeKb(tenant);
    backfillMissingRootFolder(tenant);
    const tree = await asOwner.get(kbUrl("/folders/tree"));
    expect(tree.status(), `resolving the KB root folder — ${await tree.text()}`).toBe(200);
    rootFolderId = (await tree.json()).id;
  });

  test.afterAll(async () => {
    if (tenant) purgeKb(tenant);
    await Promise.all([asOwner, asManager, asQa, asGuest, anon].filter(Boolean).map((c) => c.dispose()));
  });

  test.beforeEach(() => {
    const reason = rbacSuiteSkipReason(tenant);
    test.skip(reason !== null, reason ?? "");
  });

  /*
   * Every test starts from an empty knowledge base.
   *
   * Not tidiness: the summary counters and the "nothing was written" assertions are absolute
   * numbers, so one leftover folder from an earlier test turns a correct product into a red test —
   * and the failure lands in whichever test happens to run first, which is not the one at fault.
   */
  test.afterEach(() => {
    if (tenant) purgeKb(tenant);
  });

  test("WPA-01 preview-only requirement respects rollout and anonymous denial without native writes", async () => {
    const projectId = tenant!.mainProjectId;
    const path = `/api/projects/${projectId}/knowledge-base/requirements/preview`;
    const input = {
      documentType: "requirement_note",
      title: "QA preview only",
      contentJson: {
        schemaVersion: "tesbo-requirement/1",
        description: "Example acceptance obligations for a preview-only test",
        criteria: [{ key: "AC-1", text: "An unauthorized change is denied", normative: true }]
      }
    };
    // The default-off rollout must not create native KB, case or run history.
    const counts = () => scalar(`SELECT json_build_object(
      'documents', (SELECT COUNT(*) FROM knowledge_documents WHERE project_id=${literal(projectId)}),
      'versions', (SELECT COUNT(*) FROM knowledge_document_versions v JOIN knowledge_documents d ON d.id=v.document_id
        WHERE d.project_id=${literal(projectId)}),
      'cases', (SELECT COUNT(*) FROM testcases WHERE project_id=${literal(projectId)}),
      'runs', (SELECT COUNT(*) FROM cycles WHERE project_id=${literal(projectId)})
    )::text;`);
    const before = counts();
    const unauthenticated = await anon.post(path, { data: { notARequirement: true } });
    // Existing KB authentication contract permits 400/401/403/404; 503 would
    // reveal preview availability to an unauthenticated caller.
    expect([400, 401, 403, 404]).toContain(unauthenticated.status());
    const authorized = await asOwner.post(path, { data: input });
    if (process.env.E2E_REQUIREMENT_PREVIEW_ENABLED === "1") {
      expect(authorized.status(), await authorized.text()).toBe(200);
      expect(await authorized.json()).toMatchObject({ canPublish: false, disposition: "preview_only" });
    } else {
      expect(authorized.status(), await authorized.text()).toBe(503);
      expect((await authorized.json()).error).toBe("REQUIREMENT_PREVIEW_DISABLED");
    }
    expect(counts()).toBe(before);
  });

  function requirementCandidate() {
    return { documentType: "requirement_note", title: "  Preview acceptance  ", contentJson: {
      schemaVersion: "tesbo-requirement/1", description: "  Bounded read-only candidate  ",
      criteria: [{ key: "AC-1", text: "  Deny unauthorized changes  ", normative: true }]
    } };
  }

  // Observe product/history and billing effects, not authentication metadata such as session access.
  function previewState(projectId: string): string {
    return scalar(`SELECT json_build_object(
      'documents', (SELECT COUNT(*) FROM knowledge_documents WHERE project_id=${literal(projectId)}),
      'versions', (SELECT COUNT(*) FROM knowledge_document_versions v JOIN knowledge_documents d ON d.id=v.document_id WHERE d.project_id=${literal(projectId)}),
      'cases', (SELECT COUNT(*) FROM testcases WHERE project_id=${literal(projectId)}),
      'runs', (SELECT COUNT(*) FROM cycles WHERE project_id=${literal(projectId)}),
      'proposals', (SELECT COUNT(*) FROM ai_generation_requests WHERE project_id=${literal(projectId)}),
      'billingNotified', (SELECT grace_locked_notified_at FROM organizations WHERE id=${literal(tenant!.organizationId)}),
      'organizationUpdated', (SELECT updated_at FROM organizations WHERE id=${literal(tenant!.organizationId)}),
      'billingAudits', (SELECT COUNT(*) FROM audit_logs WHERE organization_id=${literal(tenant!.organizationId)} AND action='billing_limits_enforced')
    )::text;`);
  }

  async function ownerOutboxCount(): Promise<number> {
    const response = await anon.get(`/api/test/email-outbox?to=${encodeURIComponent(tenant!.owner.email)}`);
    expect(response.status(), "The disposable preview acceptance stack must expose its test email outbox").toBe(200);
    return (await response.json()).messages.length;
  }

  test("WPA-02 bounded HTTP candidates obey explicit rollout without publishing", async () => {
    // The whole KB file remains runnable in either declared mode. Disabled requests must refuse
    // before validation; the opted-in CI lane must prove each positive and negative schema case.
    const enabled = process.env.E2E_REQUIREMENT_PREVIEW_ENABLED === "1";
    const projectId = tenant!.mainProjectId;
    const path = `/api/projects/${projectId}/knowledge-base/requirements/preview`;
    const before = previewState(projectId);
    const messagesBefore = await ownerOutboxCount();
    const input = requirementCandidate();
    const response = await asOwner.post(path, { data: input });
    expect(response.status(), await response.text()).toBe(enabled ? 200 : 503);
    const preview = await response.json();
    if (enabled) {
      expect(preview).toMatchObject({ title: "Preview acceptance", disposition: "preview_only", canPublish: false,
        authoritativeRequirementId: null, publicationBlocker: "SKILL_CONTEXT_UNAVAILABLE", coverageAssertion: "none", executionAssertion: "none",
        contentJson: { description: "Bounded read-only candidate", criteria: [{ key: "AC-1", text: "Deny unauthorized changes", normative: true }] } });
      expect(preview.candidateDigest).toMatch(/^[a-f0-9]{64}$/);
    } else expect(preview.error).toBe("REQUIREMENT_PREVIEW_DISABLED");
    const replay = await asOwner.post(`${path}/`, { data: input });
    expect(replay.status()).toBe(enabled ? 200 : 503);
    const replayBody = await replay.json();
    if (enabled) expect(replayBody.candidateDigest).toBe(preview.candidateDigest);
    else expect(replayBody.error).toBe("REQUIREMENT_PREVIEW_DISABLED");
    const maximum = await asOwner.post(path, { data: { ...input, contentJson: { ...input.contentJson,
      criteria: Array.from({ length: 50 }, (_, index) => ({ key: `AC-${index + 1}`, text: "Bounded criterion", normative: false })) } } });
    expect(maximum.status()).toBe(enabled ? 200 : 503);
    const maximumBody = await maximum.json();
    if (enabled) expect(maximumBody.contentJson.criteria).toHaveLength(50);
    else expect(maximumBody.error).toBe("REQUIREMENT_PREVIEW_DISABLED");
    // Strict JSON parsing rejects a scalar body before application guards in either rollout mode.
    const malformedTransport = await asOwner.post(path, { data: null });
    expect(malformedTransport.status()).toBe(400);
    expect(await malformedTransport.text()).not.toContain("REQUIREMENT_PREVIEW_DISABLED");
    for (const invalid of [{ ...input, contentJson: null }, { ...input, title: "" }, { ...input, projectId: tenant!.secondProjectId },
      { ...input, contentJson: { ...input.contentJson, criteria: [input.contentJson.criteria[0], input.contentJson.criteria[0]] } },
      { ...input, contentJson: { ...input.contentJson, criteria: [{ ...input.contentJson.criteria[0], normative: "true" }] } },
      { ...input, contentJson: { ...input.contentJson, criteria: Array(51).fill(input.contentJson.criteria[0]) } },
      { ...input, contentJson: { ...input.contentJson, description: "X".repeat(20001) } }]) {
      const rejected = await asOwner.post(path, { data: invalid });
      expect(rejected.status(), await rejected.text()).toBe(enabled ? 400 : 503);
      if (!enabled) expect((await rejected.json()).error).toBe("REQUIREMENT_PREVIEW_DISABLED");
    }
    for (const caller of [anon, asGuest]) {
      const denied = await caller.post(path, { data: { malformed: true } });
      expect([400, 401, 403, 404]).toContain(denied.status());
      expect(await denied.text()).not.toMatch(/Launch|REQUIREMENT_PREVIEW_DISABLED|UNRECOGNIZED_FIELD/);
    }
    expect(previewState(projectId)).toBe(before);
    expect(await ownerOutboxCount()).toBe(messagesBefore);
  });

  test("WPA-03 locked project preview preserves authorization and causes no billing effects", async () => {
    const orgId = tenant!.organizationId;
    const originalBilling = readBillingState(orgId);
    let projectId = "";
    try {
      setProPlan(orgId);
      const suffix = Date.now().toString(36).toUpperCase();
      const created = await asOwner.post("/api/projects", { data: { name: `E2E WPA ${suffix}`, key: `WPA${suffix}` } });
      expect(created.status(), await created.text()).toBe(201);
      projectId = (await created.json()).id;
      expect(activeProjectIdsOldestFirst(orgId).indexOf(projectId)).toBeGreaterThanOrEqual(2);
      setGraceWindow(orgId, -1, { grace_locked_notified_at: null });
      const path = `/api/projects/${projectId}/knowledge-base/requirements/preview`;
      const before = previewState(projectId);
      const messagesBefore = await ownerOutboxCount();
      for (const caller of [anon, asGuest]) {
        const denied = await caller.post(path, { data: { malformed: true } });
        expect([400, 401, 403, 404]).toContain(denied.status());
        expect(await denied.text()).not.toMatch(/Launch|REQUIREMENT_PREVIEW_DISABLED|UNRECOGNIZED_FIELD/);
      }
      const response = await asOwner.post(path, { data: requirementCandidate() });
      if (process.env.E2E_REQUIREMENT_PREVIEW_ENABLED === "1") {
        expect(response.status(), await response.text()).toBe(200);
        expect(await response.json()).toMatchObject({ canPublish: false, disposition: "preview_only", authoritativeRequirementId: null });
        const malformed = await asOwner.post(path, { data: { ...requirementCandidate(), title: "" } });
        expect(malformed.status()).toBe(400);
      } else {
        expect(response.status(), await response.text()).toBe(503);
        expect((await response.json()).error).toBe("REQUIREMENT_PREVIEW_DISABLED");
      }
      expect(previewState(projectId)).toBe(before);
      expect(readBillingState(orgId).grace_locked_notified_at).toBeNull();
      expect(await ownerOutboxCount()).toBe(messagesBefore);
      // A real adjacent mutation must still exercise billing enforcement. This also proves the
      // preview assertions above ran with a genuinely locked workspace, not disabled billing.
      const mutation = await asOwner.post(`/api/projects/${projectId}/knowledge-base/documents`, {
        data: { title: "Must not publish", documentType: "general" }
      });
      expect(mutation.status()).toBe(403);
      expect((await mutation.json()).error).toContain("read-only");
      expect(scalar(`SELECT COUNT(*) FROM knowledge_documents WHERE project_id=${literal(projectId)};`)).toBe("0");
    } finally {
      setProPlan(orgId);
      if (projectId) await asOwner.delete(`/api/projects/${projectId}`, { failOnStatusCode: false });
      setBillingState(orgId, originalBilling);
    }
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  function kbUrl(suffix: string, projectId?: string): string {
    return `/api/projects/${projectId ?? tenant!.mainProjectId}/knowledge-base${suffix}`;
  }

  /**
   * Wipes every non-root KB row in both fixture projects.
   *
   * Documents before folders isn't required (no FK cascade is relied on), but the root folder is
   * kept deliberately: it is created by the project bootstrap, `is_root` rows cannot be recreated
   * through the API, and every other test in the file hangs its fixtures off it.
   */
  function purgeKb(t: RbacTenant): void {
    const projects = `${literal(t.mainProjectId)}, ${literal(t.secondProjectId)}`;
    exec(`DELETE FROM knowledge_document_versions WHERE document_id IN (SELECT id FROM knowledge_documents WHERE project_id IN (${projects}));`);
    exec(`DELETE FROM knowledge_document_comments WHERE project_id IN (${projects});`);
    exec(`DELETE FROM knowledge_documents WHERE project_id IN (${projects});`);
    exec(`DELETE FROM knowledge_files WHERE project_id IN (${projects});`);
    exec(`DELETE FROM knowledge_folders WHERE project_id IN (${projects}) AND is_root = false;`);
    // The v1 flat notes live in their own table and are counted absolutely by KB-A-53.
    exec(`DELETE FROM knowledge_base_items WHERE project_id IN (${projects});`);
  }

  /** Names are stamped so a re-run against the persistent volume can't collide on the unique index. */
  function stamp(label: string): string {
    return `E2E ${label} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
  }

  /**
   * Gives a fixture project the knowledge_folders root that project creation should have seeded.
   *
   * This backfills rows left behind by the defect KB-A-00 covers: createOrgAndProject did not call
   * seedKnowledgeBaseDefaults, so any workspace bootstrapped through onboarding by a pre-fix build
   * has a first project with no root folder. That state cannot be repaired through the API — `is_root`
   * rows are only ever written by project creation — so it is arranged directly, which is this
   * suite's convention for a fixture the API cannot express.
   *
   * It is NOT a way of hiding the bug: KB-A-00 drives the real onboarding endpoint on a brand-new
   * workspace and fails if the seeding is missing. This only stops one stale fixture row from
   * masking the other 54 tests behind an unrelated failure.
   */
  function backfillMissingRootFolder(t: RbacTenant): void {
    for (const projectId of [t.mainProjectId, t.secondProjectId]) {
      const existing = scalar(
        `SELECT COUNT(*) FROM knowledge_folders WHERE project_id = ${literal(projectId)} AND is_root = true;`,
      );
      if (existing !== "0") continue;
      exec(
        "INSERT INTO knowledge_folders (organization_id, project_id, parent_folder_id, name, is_root) " +
          `VALUES (${literal(t.organizationId)}, ${literal(projectId)}, NULL, 'Knowledge base', true);`,
      );
    }
  }

  async function createFolder(
    body: Record<string, unknown>,
    api: APIRequestContext = asOwner,
  ): Promise<any> {
    const res = await api.post(kbUrl("/folders"), { data: body, failOnStatusCode: false });
    expect(res.status(), `creating folder ${JSON.stringify(body)} — ${await res.text()}`).toBe(201);
    return res.json();
  }

  async function createDocument(
    body: Record<string, unknown>,
    api: APIRequestContext = asOwner,
  ): Promise<any> {
    const res = await api.post(kbUrl("/documents"), {
      data: { folderId: rootFolderId, ...body },
      failOnStatusCode: false,
    });
    expect(res.status(), `creating document ${JSON.stringify(body)} — ${await res.text()}`).toBe(201);
    return res.json();
  }

  function isDeleted(table: "knowledge_folders" | "knowledge_documents", id: string): boolean {
    return scalar(`SELECT is_deleted FROM ${table} WHERE id = ${literal(id)};`) === "t";
  }

  /**
   * Every method+path pair a caller with no session must be refused on.
   *
   * 400 is in the accepted set because `requireUser` throws BadRequestException("Authentication
   * required") rather than a 401 — that is app-wide, not a Knowledge Base quirk, and the rest of the
   * suite (attachments, custom fields) already pins the same set. What matters here is that the call
   * is refused and nothing is written; the status-code wart is recorded as a finding in
   * docs/e2e-coverage-waves.md rather than fixed inside this wave, since changing it is an API
   * contract change across every route.
   */
  async function expectUnauthenticated(res: APIResponse, what: string): Promise<void> {
    expect([400, 401, 403, 404], `${what} answered an anonymous caller with ${res.status()}: ${await res.text()}`)
      .toContain(res.status());
  }

  // ─── Project bootstrap: the knowledge base has to exist before anything else ──

  test("KB-A-00 a workspace's first project, created through onboarding, has a usable knowledge base", { tag: '@tesbo.testId("TES-TC-332")' }, async () => {
    // Regression test. createOrgAndProject inserted its project without calling
    // seedKnowledgeBaseDefaults, which createProject does — so the FIRST project of every workspace
    // (the one a new signup lands in) had no knowledge_folders root. The folder tree 404'd there and
    // createKnowledgeFolder silently made an orphan second root with parent_folder_id = NULL.
    //
    // Driven through the real endpoint on a brand-new user rather than asserted against a fixture,
    // because the fixture workspaces already exist and their bootstrap can't be replayed.
    const email = `e2e-kb-onboarding-${Date.now()}@${emailDomain}`;
    const user = seedFixtureUser(email, "E2E KB Onboarding");
    const api = await loginAs(user);
    let projectId = "";
    try {
      const created = await api.post("/api/onboarding/org-and-project", {
        data: { orgName: `E2E KB Onboarding Org ${Date.now()}`, projectName: `E2E KB First Project ${Date.now()}` },
        failOnStatusCode: false,
      });
      expect(created.status(), `bootstrapping a workspace — ${await created.text()}`).toBe(201);
      const body = await created.json();
      projectId = body.projectId;

      // The tree is the knowledge base's entry point: every screen and every create call resolves
      // the root through it, so a project without one has no working knowledge base at all.
      const tree = await api.get(`/api/projects/${projectId}/knowledge-base/folders/tree`, {
        failOnStatusCode: false,
      });
      expect(
        tree.status(),
        `a freshly onboarded project has no knowledge-base root folder — ${await tree.text()}`,
      ).toBe(200);
      const root = await tree.json();
      expect(root.isRoot).toBe(true);
      expect(root.children).toEqual([]);

      // Exactly one root, and a folder created without a parent hangs off it rather than becoming
      // a second orphan root.
      expect(
        scalar(`SELECT COUNT(*) FROM knowledge_folders WHERE project_id = ${literal(projectId)} AND is_root = true;`),
      ).toBe("1");
      const folder = await api.post(`/api/projects/${projectId}/knowledge-base/folders`, {
        data: { name: "First folder" },
        failOnStatusCode: false,
      });
      expect(folder.status()).toBe(201);
      expect((await folder.json()).parentFolderId).toBe(root.id);
    } finally {
      /*
       * The workspace and project rows are deliberately left behind.
       *
       * audit_logs is append-only — an `audit_logs_prevent_mutation` trigger refuses both DELETE and
       * UPDATE — and audit_logs.project_id is ON DELETE SET NULL, so removing a project that has
       * logged any activity makes Postgres attempt exactly the update the trigger forbids. Creating
       * the folder above logs activity, so this project cannot be removed by design, and forcing it
       * (session_replication_role) would mean defeating an audit control from a test.
       *
       * What is cleaned is the part that could affect another test: the knowledge rows, and the
       * user's memberships, so this throwaway user holds no workspace on the next run.
       */
      if (projectId) exec(`DELETE FROM knowledge_folders WHERE project_id = ${literal(projectId)};`);
      exec(`UPDATE users SET default_project_id = NULL WHERE id = ${literal(user.userId)};`);
      detachUserByEmail(email);
      await api.dispose();
    }
  });

  // ─── Folders: the primary create → read → rename → move → delete flow ──────

  test("KB-A-01 a folder is created under the root, appears in the tree, and reads back with a breadcrumb", { tag: '@tesbo.testId("TES-TC-333")' }, async () => {
    const name = stamp("Folder");
    const folder = await createFolder({ name, description: "created by the e2e suite" });
    expect(folder.name).toBe(name);
    expect(folder.parentFolderId).toBe(rootFolderId);
    expect(folder.isDeleted).toBe(false);

    const tree = await asOwner.get(kbUrl("/folders/tree"));
    expect(tree.status()).toBe(200);
    const root = await tree.json();
    expect(root.isRoot).toBe(true);
    expect(root.children.map((c: any) => c.id)).toContain(folder.id);

    const read = await asOwner.get(kbUrl(`/folders/${folder.id}`));
    expect(read.status()).toBe(200);
    const body = await read.json();
    expect(body.name).toBe(name);
    // The breadcrumb is root-first, so a UI can render "Knowledge base / Folder" without a lookup.
    expect(body.breadcrumb.map((b: any) => b.id)).toEqual([rootFolderId, folder.id]);
  });

  test("KB-A-02 a nested folder tree nests in the response, not just in the rows", { tag: '@tesbo.testId("TES-TC-334")' }, async () => {
    const parent = await createFolder({ name: stamp("Parent") });
    const child = await createFolder({ name: stamp("Child"), parentFolderId: parent.id });
    const grandchild = await createFolder({ name: stamp("Grandchild"), parentFolderId: child.id });

    const root = await (await asOwner.get(kbUrl("/folders/tree"))).json();
    const parentNode = root.children.find((c: any) => c.id === parent.id);
    expect(parentNode, "the parent folder is missing from the tree").toBeTruthy();
    const childNode = parentNode.children.find((c: any) => c.id === child.id);
    expect(childNode, "the child folder did not nest under its parent").toBeTruthy();
    expect(childNode.children.map((c: any) => c.id)).toEqual([grandchild.id]);

    const crumbs = (await (await asOwner.get(kbUrl(`/folders/${grandchild.id}`))).json()).breadcrumb;
    expect(crumbs.map((b: any) => b.id)).toEqual([rootFolderId, parent.id, child.id, grandchild.id]);
  });

  test("KB-A-03 a folder is renamed and its description updated", { tag: '@tesbo.testId("TES-TC-335")' }, async () => {
    const folder = await createFolder({ name: stamp("Before"), description: "first" });
    const renamed = stamp("After");
    const res = await asOwner.patch(kbUrl(`/folders/${folder.id}`), {
      data: { name: renamed, description: "second" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.name).toBe(renamed);
    expect(body.description).toBe("second");
    expect(scalar(`SELECT name FROM knowledge_folders WHERE id = ${literal(folder.id)};`)).toBe(renamed);
  });

  test("KB-A-04 a folder moves to a new parent, and cannot be moved into its own subtree", { tag: '@tesbo.testId("TES-TC-336")' }, async () => {
    const a = await createFolder({ name: stamp("A") });
    const b = await createFolder({ name: stamp("B") });
    const childOfA = await createFolder({ name: stamp("A-child"), parentFolderId: a.id });

    const moved = await asOwner.patch(kbUrl(`/folders/${childOfA.id}/move`), {
      data: { parentFolderId: b.id },
      failOnStatusCode: false,
    });
    expect(moved.status()).toBe(200);
    expect((await moved.json()).parentFolderId).toBe(b.id);

    // Into itself, and into a descendant: both are cycles and both must be refused.
    const intoItself = await asOwner.patch(kbUrl(`/folders/${a.id}/move`), {
      data: { parentFolderId: a.id },
      failOnStatusCode: false,
    });
    expect(intoItself.status()).toBe(400);
    expect(JSON.stringify(await intoItself.json())).toContain("cannot be moved into itself");

    const deepChild = await createFolder({ name: stamp("A-deep"), parentFolderId: a.id });
    const intoDescendant = await asOwner.patch(kbUrl(`/folders/${a.id}/move`), {
      data: { parentFolderId: deepChild.id },
      failOnStatusCode: false,
    });
    expect(intoDescendant.status()).toBe(400);

    // The refusal left the tree alone.
    expect(scalar(`SELECT parent_folder_id FROM knowledge_folders WHERE id = ${literal(a.id)};`)).toBe(
      rootFolderId,
    );
  });

  test("KB-A-05 deleting a folder soft-deletes its whole subtree, documents included", { tag: '@tesbo.testId("TES-TC-337")' }, async () => {
    const parent = await createFolder({ name: stamp("Doomed") });
    const child = await createFolder({ name: stamp("Doomed-child"), parentFolderId: parent.id });
    const doc = await createDocument({ title: stamp("Doomed doc"), folderId: child.id });

    const res = await asOwner.delete(kbUrl(`/folders/${parent.id}`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect((await res.json()).success).toBe(true);

    // Soft, not hard: the rows survive so restore has something to bring back.
    expect(isDeleted("knowledge_folders", parent.id)).toBe(true);
    expect(isDeleted("knowledge_folders", child.id)).toBe(true);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    // And they are gone from every read path.
    expect((await asOwner.get(kbUrl(`/folders/${parent.id}`), { failOnStatusCode: false })).status()).toBe(404);
    const root = await (await asOwner.get(kbUrl("/folders/tree"))).json();
    expect(root.children.map((c: any) => c.id)).not.toContain(parent.id);
    const docs = await (await asOwner.get(kbUrl("/documents"))).json();
    expect(docs.list.map((d: any) => d.id)).not.toContain(doc.id);
  });

  test("KB-A-06 the root folder can be neither moved nor deleted", { tag: '@tesbo.testId("TES-TC-338")' }, async () => {
    const target = await createFolder({ name: stamp("Elsewhere") });

    const moved = await asOwner.patch(kbUrl(`/folders/${rootFolderId}/move`), {
      data: { parentFolderId: target.id },
      failOnStatusCode: false,
    });
    expect(moved.status()).toBe(400);
    expect(JSON.stringify(await moved.json())).toContain("root folder cannot be moved");

    const deleted = await asOwner.delete(kbUrl(`/folders/${rootFolderId}`), { failOnStatusCode: false });
    expect(deleted.status()).toBe(400);
    expect(JSON.stringify(await deleted.json())).toContain("root folder cannot be deleted");

    // Still there, still root — the guard is not merely cosmetic.
    expect(scalar(`SELECT is_deleted FROM knowledge_folders WHERE id = ${literal(rootFolderId)};`)).toBe("f");
    expect((await (await asOwner.get(kbUrl("/folders/tree"))).json()).id).toBe(rootFolderId);
  });

  test("KB-A-07 a deleted folder is restored by an owner", { tag: '@tesbo.testId("TES-TC-339")' }, async () => {
    const folder = await createFolder({ name: stamp("Restorable") });
    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
    expect(isDeleted("knowledge_folders", folder.id)).toBe(true);

    const res = await asOwner.patch(kbUrl(`/folders/${folder.id}/restore`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect((await res.json()).isDeleted).toBe(false);
    const root = await (await asOwner.get(kbUrl("/folders/tree"))).json();
    expect(root.children.map((c: any) => c.id)).toContain(folder.id);
  });

  // ─── Folders: validation and boundaries ────────────────────────────────────

  test("KB-A-08 a folder name that is empty, whitespace-only, or missing is refused with a message", { tag: '@tesbo.testId("TES-TC-340")' }, async () => {
    for (const body of [{}, { name: "" }, { name: "   " }, { name: "\t\n" }]) {
      const res = await asOwner.post(kbUrl("/folders"), { data: body, failOnStatusCode: false });
      expect(res.status(), `${JSON.stringify(body)} was accepted`).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("Folder name is required");
    }
    // Nothing was written on the way to any of those refusals.
    expect(
      scalar(
        `SELECT COUNT(*) FROM knowledge_folders WHERE project_id = ${literal(tenant!.mainProjectId)} ` +
          "AND is_root = false;",
      ),
    ).toBe("0");
  });

  test("KB-A-09 two folders cannot share a name under the same parent, but can under different ones", { tag: '@tesbo.testId("TES-TC-341")' }, async () => {
    const name = stamp("Twin");
    const first = await createFolder({ name });

    const duplicate = await asOwner.post(kbUrl("/folders"), { data: { name }, failOnStatusCode: false });
    expect(duplicate.status()).toBe(400);
    expect(JSON.stringify(await duplicate.json())).toContain("already exists");

    // Same name, different parent: allowed, because the unique index is scoped to the parent.
    const elsewhere = await createFolder({ name: stamp("Host") });
    const twin = await createFolder({ name, parentFolderId: elsewhere.id });
    expect(twin.name).toBe(name);
    expect(twin.id).not.toBe(first.id);

    // ...and the collision is re-raised when a move would create it.
    const collide = await asOwner.patch(kbUrl(`/folders/${twin.id}/move`), {
      data: { parentFolderId: rootFolderId },
      failOnStatusCode: false,
    });
    expect(collide.status()).toBe(400);
    expect(JSON.stringify(await collide.json())).toContain("already exists");
  });

  test("KB-A-10 move requires a parentFolderId, and refuses one that does not exist", { tag: '@tesbo.testId("TES-TC-342")' }, async () => {
    const folder = await createFolder({ name: stamp("Mover") });

    const missing = await asOwner.patch(kbUrl(`/folders/${folder.id}/move`), {
      data: {},
      failOnStatusCode: false,
    });
    expect(missing.status()).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("parentFolderId is required");

    const unknown = await asOwner.patch(kbUrl(`/folders/${folder.id}/move`), {
      data: { parentFolderId: "11111111-1111-4111-8111-111111111111" },
      failOnStatusCode: false,
    });
    expect(unknown.status()).toBe(404);
  });

  test("KB-A-11 a folder from another project cannot be read, renamed, moved or deleted through this one", { tag: '@tesbo.testId("TES-TC-343")' }, async () => {
    // Created in the SECOND project, then reached for through the first one's URL.
    const res = await asOwner.post(kbUrl("/folders", tenant!.secondProjectId), {
      data: { name: stamp("Other project") },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(201);
    const foreign = await res.json();

    for (const attempt of [
      asOwner.get(kbUrl(`/folders/${foreign.id}`), { failOnStatusCode: false }),
      asOwner.get(kbUrl(`/folders/${foreign.id}/items`), { failOnStatusCode: false }),
      asOwner.patch(kbUrl(`/folders/${foreign.id}`), { data: { name: stamp("x") }, failOnStatusCode: false }),
      asOwner.patch(kbUrl(`/folders/${foreign.id}/move`), {
        data: { parentFolderId: rootFolderId },
        failOnStatusCode: false,
      }),
      asOwner.delete(kbUrl(`/folders/${foreign.id}`), { failOnStatusCode: false }),
    ]) {
      const r = await attempt;
      expect(r.status(), `a cross-project folder id answered ${r.status()}: ${await r.text()}`).toBe(404);
    }
    // The folder in the other project is untouched.
    expect(scalar(`SELECT is_deleted FROM knowledge_folders WHERE id = ${literal(foreign.id)};`)).toBe("f");
  });

  test("KB-A-12 a malformed folder id is a 404, not a 500", { tag: '@tesbo.testId("TES-TC-344")' }, async () => {
    for (const bad of ["not-a-uuid", "12345", "%20"]) {
      for (const attempt of [
        asOwner.get(kbUrl(`/folders/${bad}`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/folders/${bad}/items`), { failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/folders/${bad}`), { data: { name: "x" }, failOnStatusCode: false }),
        asOwner.delete(kbUrl(`/folders/${bad}`), { failOnStatusCode: false }),
      ]) {
        const res = await attempt;
        expect(
          res.status(),
          `folder id "${bad}" answered ${res.status()} — a failed uuid cast surfacing raw: ${await res.text()}`,
        ).toBeLessThan(500);
      }
    }
  });

  // ─── Folder items listing ─────────────────────────────────────────────────

  test("KB-A-13 a folder's items list carries its subfolders, documents and their type tags", { tag: '@tesbo.testId("TES-TC-345")' }, async () => {
    const folder = await createFolder({ name: stamp("Listing") });
    const sub = await createFolder({ name: stamp("Listing-sub"), parentFolderId: folder.id });
    const doc = await createDocument({ title: stamp("Listing doc"), folderId: folder.id });

    const res = await asOwner.get(kbUrl(`/folders/${folder.id}/items`));
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.folder.id).toBe(folder.id);
    expect(body.folder.breadcrumb.map((b: any) => b.id)).toEqual([rootFolderId, folder.id]);
    expect(body.total).toBe(2);

    const byId = new Map(body.items.map((i: any) => [i.id, i]));
    expect((byId.get(sub.id) as any).type).toBe("folder");
    expect((byId.get(doc.id) as any).type).toBe("document");
    // search_vector is a tsvector and has no business in a JSON payload.
    expect(byId.get(doc.id)).not.toHaveProperty("searchVector");
  });

  test("KB-A-14 an empty folder lists as empty rather than erroring", { tag: '@tesbo.testId("TES-TC-346")' }, async () => {
    const folder = await createFolder({ name: stamp("Empty") });
    const body = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
  });

  test("KB-A-15 the items list filters by search across both folder names and document titles", { tag: '@tesbo.testId("TES-TC-347")' }, async () => {
    const folder = await createFolder({ name: stamp("Filterable") });
    const marker = `zqx${Date.now()}`;
    const matchingSub = await createFolder({ name: `Sub ${marker}`, parentFolderId: folder.id });
    const matchingDoc = await createDocument({ title: `Doc ${marker}`, folderId: folder.id });
    await createDocument({ title: stamp("Unrelated"), folderId: folder.id });

    const res = await asOwner.get(kbUrl(`/folders/${folder.id}/items?search=${marker}`));
    const body = await res.json();
    expect(body.items.map((i: any) => i.id).sort()).toEqual([matchingSub.id, matchingDoc.id].sort());

    // A search nothing matches is an empty list, not everything.
    const none = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items?search=nothingmatchesthis`))).json();
    expect(none.items).toEqual([]);
  });

  // ─── Documents ────────────────────────────────────────────────────────────

  test("KB-A-16 a document is created, read back with its folder breadcrumb, and listed", { tag: '@tesbo.testId("TES-TC-348")' }, async () => {
    const folder = await createFolder({ name: stamp("Docs") });
    const title = stamp("Document");
    const doc = await createDocument({
      title,
      folderId: folder.id,
      contentHtml: "<p>hello</p>",
      contentText: "hello",
      contentJson: { type: "doc", content: [] },
    });
    expect(doc.title).toBe(title);
    expect(doc.status).toBe("draft");
    expect(doc.documentType).toBe("general");
    expect(doc.isDeleted).toBe(false);

    const read = await asOwner.get(kbUrl(`/documents/${doc.id}`));
    expect(read.status()).toBe(200);
    const body = await read.json();
    expect(body.contentHtml).toBe("<p>hello</p>");
    expect(body.breadcrumb.map((b: any) => b.id)).toEqual([rootFolderId, folder.id]);

    const list = await (await asOwner.get(kbUrl("/documents"))).json();
    expect(list.list.map((d: any) => d.id)).toContain(doc.id);
  });

  test("KB-A-17 a document requires a title and an existing folder", { tag: '@tesbo.testId("TES-TC-349")' }, async () => {
    for (const body of [
      { folderId: rootFolderId },
      { title: "", folderId: rootFolderId },
      { title: "   ", folderId: rootFolderId },
    ]) {
      const res = await asOwner.post(kbUrl("/documents"), { data: body, failOnStatusCode: false });
      expect(res.status(), `${JSON.stringify(body)} was accepted`).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("title is required");
    }

    const noFolder = await asOwner.post(kbUrl("/documents"), {
      data: { title: stamp("Homeless") },
      failOnStatusCode: false,
    });
    expect(noFolder.status()).toBe(400);
    expect(JSON.stringify(await noFolder.json())).toContain("folderId is required");

    const unknownFolder = await asOwner.post(kbUrl("/documents"), {
      data: { title: stamp("Lost"), folderId: "11111111-1111-4111-8111-111111111111" },
      failOnStatusCode: false,
    });
    expect(unknownFolder.status()).toBe(404);
  });

  test("KB-A-18 the documents list filters by documentType and excludes deleted documents", { tag: '@tesbo.testId("TES-TC-350")' }, async () => {
    const general = await createDocument({ title: stamp("General doc") });
    const memory = await createDocument({ title: stamp("Memory doc"), documentType: "ai_memory" });
    const doomed = await createDocument({ title: stamp("Deleted doc") });
    await asOwner.delete(kbUrl(`/documents/${doomed.id}`), { failOnStatusCode: false });

    const filtered = await (await asOwner.get(kbUrl("/documents?documentType=ai_memory"))).json();
    const ids = filtered.list.map((d: any) => d.id);
    expect(ids).toContain(memory.id);
    expect(ids).not.toContain(general.id);

    const all = await (await asOwner.get(kbUrl("/documents"))).json();
    expect(all.list.map((d: any) => d.id)).not.toContain(doomed.id);

    // An unknown documentType matches nothing rather than falling back to everything.
    const unknown = await (await asOwner.get(kbUrl("/documents?documentType=no-such-type"))).json();
    expect(unknown.list).toEqual([]);
    expect(unknown.total).toBe(0);
  });

  test("KB-A-19 a document is moved between folders", { tag: '@tesbo.testId("TES-TC-351")' }, async () => {
    const from = await createFolder({ name: stamp("From") });
    const to = await createFolder({ name: stamp("To") });
    const doc = await createDocument({ title: stamp("Travelling"), folderId: from.id });

    const res = await asOwner.patch(kbUrl(`/documents/${doc.id}/move`), {
      data: { folderId: to.id },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).folderId).toBe(to.id);

    const fromItems = await (await asOwner.get(kbUrl(`/folders/${from.id}/items`))).json();
    expect(fromItems.items.map((i: any) => i.id)).not.toContain(doc.id);
    const toItems = await (await asOwner.get(kbUrl(`/folders/${to.id}/items`))).json();
    expect(toItems.items.map((i: any) => i.id)).toContain(doc.id);

    const missing = await asOwner.patch(kbUrl(`/documents/${doc.id}/move`), {
      data: {},
      failOnStatusCode: false,
    });
    expect(missing.status()).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("folderId is required");
  });

  test("KB-A-20 a duplicate lands beside the original as an independent draft named (copy)", { tag: '@tesbo.testId("TES-TC-352")' }, async () => {
    const folder = await createFolder({ name: stamp("Dupes") });
    const original = await createDocument({
      title: stamp("Original"),
      folderId: folder.id,
      contentHtml: "<p>body</p>",
      contentText: "body",
    });

    const res = await asOwner.post(kbUrl(`/documents/${original.id}/duplicate`), { failOnStatusCode: false });
    expect(res.status()).toBe(201);
    const copy = await res.json();
    expect(copy.id).not.toBe(original.id);
    expect(copy.title).toBe(`${original.title} (copy)`);
    expect(copy.contentHtml).toBe("<p>body</p>");
    expect(copy.folderId).toBe(folder.id);
    expect(copy.status).toBe("draft");

    // Independent: editing the copy leaves the original alone.
    await asOwner.patch(kbUrl(`/documents/${copy.id}`), {
      data: { contentHtml: "<p>changed</p>", contentText: "changed" },
      failOnStatusCode: false,
    });
    const reread = await (await asOwner.get(kbUrl(`/documents/${original.id}`))).json();
    expect(reread.contentHtml).toBe("<p>body</p>");
  });

  test("KB-A-21 a deleted document is soft-deleted and restored by an owner", { tag: '@tesbo.testId("TES-TC-353")' }, async () => {
    const doc = await createDocument({ title: stamp("Recoverable") });

    const deleted = await asOwner.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false });
    expect(deleted.status()).toBe(200);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);
    expect((await asOwner.get(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })).status()).toBe(404);

    const restored = await asOwner.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false });
    expect(restored.status()).toBe(200);
    expect((await restored.json()).isDeleted).toBe(false);
    expect((await asOwner.get(kbUrl(`/documents/${doc.id}`))).status()).toBe(200);
  });

  test("KB-A-50 the trash lists a deleted subtree and restores its contents with the folder", { tag: '@tesbo.testId("TES-TC-3031")' }, async () => {
    const parent = await createFolder({ name: stamp("Trash parent") });
    const child = await createFolder({ name: stamp("Trash child"), parentFolderId: parent.id });
    const doc = await createDocument({ title: stamp("Trash doc"), folderId: child.id });
    await asOwner.delete(kbUrl(`/folders/${parent.id}`), { failOnStatusCode: false });

    const trashRes = await asOwner.get(kbUrl("/trash"), { failOnStatusCode: false });
    expect(trashRes.status()).toBe(200);
    const trash = await trashRes.json();
    expect(trash.folders.find((f: any) => f.id === parent.id)).toMatchObject({ restorable: true });
    // The child folder is inside the deleted parent: restoring it alone would leave it invisible.
    expect(trash.folders.find((f: any) => f.id === child.id)).toMatchObject({ restorable: false });
    expect(trash.documents.find((d: any) => d.id === doc.id)).toMatchObject({ restorable: false, folderId: child.id });

    // Folders and documents deleted together come back together.
    const restored = await asOwner.patch(kbUrl(`/folders/${parent.id}/restore`), { failOnStatusCode: false });
    expect(restored.status(), await restored.text()).toBe(200);
    expect(await restored.json()).toMatchObject({ isDeleted: false, restoredFolders: 2, restoredDocuments: 1 });
    expect(isDeleted("knowledge_folders", child.id)).toBe(false);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(false);

    const after = await (await asOwner.get(kbUrl("/trash"))).json();
    expect(after.folders.map((f: any) => f.id)).not.toContain(parent.id);
    expect(after.documents.map((d: any) => d.id)).not.toContain(doc.id);
  });

  test("KB-A-80 a child folder cannot be restored directly while its parent remains deleted", async () => {
    const parent = await createFolder({ name: stamp("Orphan parent") });
    const child = await createFolder({ name: stamp("Orphan child"), parentFolderId: parent.id });
    await asOwner.delete(kbUrl(`/folders/${parent.id}`), { failOnStatusCode: false });
    expect(isDeleted("knowledge_folders", child.id)).toBe(true);

    const direct = await asOwner.patch(kbUrl(`/folders/${child.id}/restore`), { failOnStatusCode: false });
    expect(direct.status()).toBe(400);
    expect(JSON.stringify(await direct.json())).toContain("Restore the parent folder");
    expect(isDeleted("knowledge_folders", child.id)).toBe(true);

    // Restoring the parent brings the child back with it, rather than leaving it stranded.
    const restored = await asOwner.patch(kbUrl(`/folders/${parent.id}/restore`), { failOnStatusCode: false });
    expect(restored.status(), await restored.text()).toBe(200);
    expect(isDeleted("knowledge_folders", child.id)).toBe(false);
  });

  test("KB-A-51 a document cannot be restored while its folder is deleted", { tag: '@tesbo.testId("TES-TC-3032")' }, async () => {
    const folder = await createFolder({ name: stamp("Trash blocked folder") });
    const doc = await createDocument({ title: stamp("Trash independent doc"), folderId: folder.id });
    // Delete the document first, then the folder: the cascade skips an already-deleted document,
    // so the two deletions have different instants and are restored separately.
    await asOwner.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false });
    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });

    const blocked = await asOwner.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false });
    expect(blocked.status()).toBe(409);
    expect(JSON.stringify(await blocked.json())).toContain("Restore the containing folder first");
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    const folderRes = await asOwner.patch(kbUrl(`/folders/${folder.id}/restore`), { failOnStatusCode: false });
    expect(folderRes.status()).toBe(200);
    // The earlier document deletion is not part of the folder's deletion instant.
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    const docRes = await asOwner.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false });
    expect(docRes.status()).toBe(200);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(false);
  });

  test("KB-A-52 deleted files are listed in the trash but are not restorable", { tag: '@tesbo.testId("TES-TC-3033")' }, async () => {
    const folder = await createFolder({ name: stamp("Trash files") });
    // A file row is enough: restorability is decided by the delete policy, not by storage content.
    const fileId = scalar(
      "INSERT INTO knowledge_files (organization_id, project_id, folder_id, file_name, original_file_name, is_deleted, deleted_at) " +
        `VALUES (${literal(tenant!.organizationId)}, ${literal(tenant!.mainProjectId)}, ${literal(folder.id)}, 'gone.txt', 'gone.txt', true, now()) RETURNING id;`,
    );
    const trash = await (await asOwner.get(kbUrl("/trash"))).json();
    const entry = trash.files.find((f: any) => f.id === fileId);
    expect(entry).toMatchObject({ restorable: false });
    expect(entry.unavailableReason).toContain("permanently removed");
  });

  test("KB-A-53 the trash is project-scoped and refuses a caller with no session", { tag: '@tesbo.testId("TES-TC-3034")' }, async () => {
    const folder = await createFolder({ name: stamp("Trash scoped") });
    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });

    const other = await (await asOwner.get(kbUrl("/trash", tenant!.secondProjectId))).json();
    expect(other.folders.map((f: any) => f.id)).not.toContain(folder.id);
    await expectUnauthenticated(await anon.get(kbUrl("/trash"), { failOnStatusCode: false }), "GET trash");
  });

  test("KB-A-22 a document from another project is not reachable through this project's URL", { tag: '@tesbo.testId("TES-TC-354")' }, async () => {
    const created = await asOwner.post(kbUrl("/documents", tenant!.secondProjectId), {
      data: {
        title: stamp("Foreign doc"),
        folderId: (await (await asOwner.get(kbUrl("/folders/tree", tenant!.secondProjectId))).json()).id,
      },
      failOnStatusCode: false,
    });
    expect(created.status()).toBe(201);
    const foreign = await created.json();

    for (const attempt of [
      asOwner.get(kbUrl(`/documents/${foreign.id}`), { failOnStatusCode: false }),
      asOwner.patch(kbUrl(`/documents/${foreign.id}`), { data: { title: "x" }, failOnStatusCode: false }),
      asOwner.patch(kbUrl(`/documents/${foreign.id}/move`), {
        data: { folderId: rootFolderId },
        failOnStatusCode: false,
      }),
      asOwner.post(kbUrl(`/documents/${foreign.id}/duplicate`), { failOnStatusCode: false }),
      asOwner.get(kbUrl(`/documents/${foreign.id}/versions`), { failOnStatusCode: false }),
      asOwner.delete(kbUrl(`/documents/${foreign.id}`), { failOnStatusCode: false }),
    ]) {
      const r = await attempt;
      expect(r.status(), `a cross-project document id answered ${r.status()}: ${await r.text()}`).toBe(404);
    }
    expect(scalar(`SELECT is_deleted FROM knowledge_documents WHERE id = ${literal(foreign.id)};`)).toBe("f");
  });

  test("KB-A-89 project roadmaps preserve independent plan identities and reject cross-project pinning and evidence", {
    tag: ["@api", "@integration", "@data-integrity", "@negative"],
  }, async () => {
    const projects = [tenant!.mainProjectId, tenant!.secondProjectId];
    expect(new Set(projects).size).toBe(2);
    const title = stamp("Shared roadmap title");
    const label = stamp("Shared milestone label");
    const heading = (level: number, text: string) => ({
      type: "heading", attrs: { level }, content: [{ type: "text", text }],
    });
    const base = (projectId: string) => `/api/projects/${projectId}/roadmap`;
    const citation = (label: string, href: string, linkLabel = false) => ({
      type: "paragraph", content: [
        { type: "text", text: label + " · ", ...(linkLabel ? {
          marks: [{ type: "link", attrs: { href } }],
        } : {}) },
        { type: "text", text: href, ...(!linkLabel ? {
          marks: [{ type: "link", attrs: { href } }],
        } : {}) },
      ],
    });
    const run = "https://github.com/team/project/actions/runs/123";
    const job = run + "/job/456";
    const otherRun = "https://github.com/team/project/actions/runs/789";
    const read = async (url: string) => {
      const response = await asOwner.get(url);
      expect(response.status(), await response.text()).toBe(200);
      return response.json();
    };
    const plans: Array<{ projectId: string; documentId: string; versionId: string; action: string; url: string }> = [];
    for (const [index, projectId] of projects.entries()) {
      const root = await asOwner.get(kbUrl("/folders/tree", projectId));
      expect(root.status(), await root.text()).toBe(200);
      const action = `Continue independent project ${index + 1}`;
      const contentJson = { type: "doc", content: [
        heading(2, "Acceptance criteria"), heading(3, `Verify project ${index + 1}`),
        citation("Test run", run), citation("Evidence", job),
        citation("Test run", otherRun, true), citation("Evidence", otherRun + "/job/999"),
        heading(2, "Next project action"),
        { type: "paragraph", content: [{ type: "text", text: action }] },
      ] };
      const created = await asOwner.post(kbUrl("/documents", projectId), { data: {
        title, folderId: (await root.json()).id, documentType: "general", contentText: action,
        contentJson,
      } });
      expect(created.status(), await created.text()).toBe(201);
      const document = await created.json();
      const doc = kbUrl(`/documents/${document.id}`, projectId);
      const current = await read(doc);
      expect(current.id).toBe(document.id);
      const submitted = await asOwner.post(doc + "/submissions", { data: {
        expectedRevision: current.editRevision, submissionKey: randomUUID(),
      } });
      expect(submitted.status(), await submitted.text()).toBe(201);
      const version = await submitted.json();
      const saved = await read(doc + "/versions/" + version.id);
      expect(saved).toMatchObject({ id: version.id, documentId: document.id, snapshotKind: "submitted" });
      // Establish the positive and malformed input really survived submission before
      // deciding whether Roadmap filtered the source projection correctly.
      expect(saved.contentJson).toEqual(contentJson);
      const url = `${base(projectId)}/plans/${document.id}/versions/${version.id}`;
      const pinned = await asOwner.post(url + "/pin", { data: { label, expectedVersionId: null } });
      expect(pinned.status(), await pinned.text()).toBe(201);
      expect(await pinned.json()).toEqual({ projectId, documentId: document.id, versionId: version.id });
      plans.push({ projectId, documentId: document.id, versionId: version.id, action, url });
    }
    expect(plans[0].documentId).not.toBe(plans[1].documentId);
    expect(plans[0].versionId).not.toBe(plans[1].versionId);

    const snapshots: Array<{ list: unknown; detail: unknown }> = [];
    for (const [index, plan] of plans.entries()) {
      const list = await read(base(plan.projectId));
      expect(list.projectId).toBe(plan.projectId);
      expect(list.milestones).toHaveLength(1);
      expect(list.milestones[0]).toMatchObject({
        documentId: plan.documentId, versionId: plan.versionId, title, label, nextAction: plan.action,
      });
      const detail = await read(plan.url);
      expect(detail).toMatchObject({
        projectId: plan.projectId, documentId: plan.documentId, versionId: plan.versionId,
        pinned: plan.versionId, label, nextAction: plan.action, canPin: true,
        criteria: [{ index: 1, title: `Verify project ${index + 1}`, links: [], sources: [{ run, job }] }],
      });
      expect(detail.criteria).toHaveLength(1);
      expect(detail.criteria[0].sources).toEqual([{ run, job }]);
      snapshots.push({ list, detail });
    }

    // The same authenticated owner can use both projects, so a bad subject must be rejected
    // by object scope, not merely by access to the enclosing workspace.
    for (const [index, plan] of plans.entries()) {
      const other = plans[1 - index];
      const crossed = `${base(plan.projectId)}/plans/${other.documentId}/versions/${other.versionId}`;
      const mixed = `${base(plan.projectId)}/plans/${plan.documentId}/versions/${other.versionId}`;
      for (const url of [crossed, mixed]) {
        const denied = await asOwner.get(url, { failOnStatusCode: false });
        expect(denied.status(), await denied.text()).toBe(404);
        const attempted = await asOwner.post(url + "/pin", {
          data: { label: stamp("Must not persist"), expectedVersionId: other.versionId },
          failOnStatusCode: false,
        });
        expect(attempted.status(), await attempted.text()).toBe(404);
      }
      await expectUnauthenticated(await anon.get(base(plan.projectId), { failOnStatusCode: false }), "anonymous roadmap");
    }
    for (const [index, plan] of plans.entries()) {
      expect(await read(base(plan.projectId))).toEqual(snapshots[index].list);
      expect(await read(plan.url)).toEqual(snapshots[index].detail);
    }

    // AC-095: labels deliberately collide. Both tuples must work in their own project before
    // a refusal can establish anything about the project boundary.
    const name = stamp("Continuity check");
    const fileName = "observation.txt";
    const observations: Array<{
      ids: { runId: string; executionId: string; attachmentId: string };
      detail: unknown;
      target: string;
    }> = [];
    for (const [i, plan] of plans.entries()) {
      const status = i === 0 ? "Passed" : "Failed";
      const target = `${plan.url}/criteria/1/evidence`;
      const ids = await test.step(`Record ${status} in project ${i + 1} and link its file to the pinned plan`, async () => {
        const fixture = await bulkCreateApprovedTestcases(asOwner, plan.projectId, [{
          title: stamp("Recover the plan after interruption"),
          steps: JSON.stringify([{ action: "Reopen the milestone", expectedResult: plan.action }]),
        }]);
        const run = await asOwner.post(`/api/projects/${plan.projectId}/cycles`, { data: { name } });
        expect(run.status(), await run.text()).toBe(201);
        const runId: string = (await run.json()).id;
        const cycle = `/api/cycles/${runId}`;
        const added = await asOwner.post(`${cycle}/testcases`, { data: { testcaseIds: [fixture.created[0].id] } });
        expect(added.ok(), await added.text()).toBeTruthy();
        const executions = await read(`${cycle}/executions`);
        expect(executions).toHaveLength(1);
        const executionId: string = executions[0].id;
        const endpoint = `${cycle}/executions/${executionId}`;
        const actualResult = i === 0 ? plan.action : "No action displayed after reopening";
        const recorded = await asOwner.patch(endpoint, { data: { status, actualResult } });
        expect(recorded.ok(), await recorded.text()).toBeTruthy();
        const upload = await asOwner.post(`${endpoint}/attachments`, {
          multipart: { files: { name: fileName, mimeType: "text/plain", buffer: Buffer.from(actualResult) } },
        });
        expect(upload.ok(), await upload.text()).toBeTruthy();
        const files = (await upload.json()).list;
        expect(files).toHaveLength(1);
        const data = { runId, executionId, attachmentId: files[0].id as string };
        const linked = await asOwner.post(target, { data });
        expect(linked.status(), await linked.text()).toBe(201);
        expect(await linked.json()).toEqual({
          projectId: plan.projectId, documentId: plan.documentId, versionId: plan.versionId, index: "1", ...data,
        });
        return data;
      });
      const detail = await read(plan.url);
      expect(detail.criteria[0].links).toEqual([expect.objectContaining({ ...ids, name, status, fileName })]);
      observations.push({ ids, detail, target });
    }
    const [first, second] = observations;
    for (const key of ["runId", "executionId", "attachmentId"] as const) {
      expect(first.ids[key]).not.toBe(second.ids[key]);
    }

    for (const [i, local] of observations.entries()) {
      const foreign = observations[1 - i].ids;
      await test.step(`Project ${i + 1} refuses foreign and mixed evidence with 404`, async () => {
        for (const [kind, data] of Object.entries({
          entire: foreign,
          run: { ...local.ids, runId: foreign.runId },
          execution: { ...local.ids, executionId: foreign.executionId },
          attachment: { ...local.ids, attachmentId: foreign.attachmentId },
        })) {
          const rejected = await asOwner.post(local.target, { data, failOnStatusCode: false });
          expect(rejected.status(), `${kind}: ${await rejected.text()}`).toBe(404);
        }
      });
    }

    await test.step("Reopen both plans and verify only the original evidence rows survived", async () => {
      for (const [i, plan] of plans.entries()) {
        const { ids, detail } = observations[i];
        expect(await read(plan.url)).toEqual(detail);
        expect(await read(base(plan.projectId))).toEqual(snapshots[i].list);
        // A filtered response alone could conceal a stray link. Check every row for this revision.
        const stored = scalar(`SELECT json_agg(json_build_array(block_index, execution_id, attachment_id, linked_by))::text
          FROM roadmap_criterion_evidence WHERE version_id = ${literal(plan.versionId)}`);
        expect(JSON.parse(stored)).toEqual([[1, ids.executionId, ids.attachmentId, tenant!.owner.userId]]);
      }
    });
    // Existing disposable KB cleanup cascades from the submitted versions to roadmap rows.
  });

  test("KB-A-23 a malformed document id is a 404, not a 500", { tag: '@tesbo.testId("TES-TC-355")' }, async () => {
    for (const bad of ["not-a-uuid", "0"]) {
      for (const attempt of [
        asOwner.get(kbUrl(`/documents/${bad}`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/documents/${bad}/versions`), { failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/documents/${bad}`), { data: { title: "x" }, failOnStatusCode: false }),
        asOwner.post(kbUrl(`/documents/${bad}/duplicate`), { failOnStatusCode: false }),
        asOwner.delete(kbUrl(`/documents/${bad}`), { failOnStatusCode: false }),
      ]) {
        const res = await attempt;
        expect(
          res.status(),
          `document id "${bad}" answered ${res.status()}: ${await res.text()}`,
        ).toBeLessThan(500);
      }
    }
  });

  // ─── Versions ─────────────────────────────────────────────────────────────

  test("KB-A-24 editing a document snapshots the version it replaced, and the snapshot restores", { tag: '@tesbo.testId("TES-TC-356")' }, async () => {
    const doc = await createDocument({
      title: stamp("Versioned"),
      contentHtml: "<p>v1</p>",
      contentText: "v1",
    });

    // No edit yet, so no history.
    const before = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(before.total).toBe(0);

    const edited = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { contentHtml: "<p>v2</p>", contentText: "v2" },
      failOnStatusCode: false,
    });
    expect(edited.status()).toBe(200);
    expect((await edited.json()).contentHtml).toBe("<p>v2</p>");

    const versions = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(versions.total).toBe(1);
    // The snapshot holds what was there BEFORE the edit — that is the point of taking it.
    expect(versions.list[0].versionNumber).toBe(1);
    expect(versions.list[0].title).toBe(doc.title);

    const restored = await asOwner.post(kbUrl(`/documents/${doc.id}/restore-version`), {
      data: { versionId: versions.list[0].id },
      failOnStatusCode: false,
    });
    expect(restored.status()).toBe(201);
    expect((await restored.json()).contentHtml).toBe("<p>v1</p>");

    // Restoring is itself reversible: the pre-restore state was snapshotted too.
    const after = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(after.total).toBe(2);
    expect(after.list[0].versionNumber).toBe(2);
  });

  test("KB-A-25 a second edit inside the snapshot window does not take a second snapshot", { tag: '@tesbo.testId("TES-TC-357")' }, async () => {
    const doc = await createDocument({ title: stamp("Coalescing"), contentText: "a" });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "b" }, failOnStatusCode: false });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "c" }, failOnStatusCode: false });

    // KB_VERSION_SNAPSHOT_MINUTES is 15: two edits seconds apart share one snapshot, so a typing
    // session doesn't produce a version per keystroke.
    const versions = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(versions.total).toBe(1);
  });

  test("KB-A-26 an edit that changes nothing takes no snapshot at all", { tag: '@tesbo.testId("TES-TC-358")' }, async () => {
    const doc = await createDocument({ title: stamp("Unchanged"), contentText: "same", contentHtml: "<p>same</p>" });
    const res = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { title: doc.title, contentText: "same", contentHtml: "<p>same</p>" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    const versions = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(versions.total).toBe(0);
  });

  test("KB-A-27 restore-version refuses a version id that belongs to another document", { tag: '@tesbo.testId("TES-TC-359")' }, async () => {
    const a = await createDocument({ title: stamp("Doc A"), contentText: "a1" });
    const b = await createDocument({ title: stamp("Doc B"), contentText: "b1" });
    await asOwner.patch(kbUrl(`/documents/${a.id}`), { data: { contentText: "a2" }, failOnStatusCode: false });
    const aVersions = await (await asOwner.get(kbUrl(`/documents/${a.id}/versions`))).json();

    const res = await asOwner.post(kbUrl(`/documents/${b.id}/restore-version`), {
      data: { versionId: aVersions.list[0].id },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(404);
    expect(JSON.stringify(await res.json())).toContain("Version not found");

    for (const bad of [{}, { versionId: "" }, { versionId: "not-a-uuid" }]) {
      const bad404 = await asOwner.post(kbUrl(`/documents/${b.id}/restore-version`), {
        data: bad,
        failOnStatusCode: false,
      });
      expect(bad404.status(), `${JSON.stringify(bad)} — ${await bad404.text()}`).toBeLessThan(500);
    }
  });

  test("KB-A-60 two concurrent restore requests serialise instead of racing — no duplicate version_number, no 500", { tag: '@tesbo.testId("TES-TC-1923")' }, async () => {
    const doc = await createDocument({ title: stamp("Concurrent"), contentText: "v1" });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "v2" }, failOnStatusCode: false });
    const before = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(before.total).toBe(1);
    const versionId = before.list[0].id;

    // Both requests target the same version. Whichever's transaction commits first snapshots the
    // "v2" it found and overwrites to "v1"; the second then finds current content already equal to
    // the version it's restoring (the no-op guard) and applies no second snapshot. Before the
    // advisory lock, both could instead read the same MAX(version_number) and either collide on the
    // new unique constraint (500) or silently insert two rows claiming the same number.
    const [a, b] = await Promise.all([
      asOwner.post(kbUrl(`/documents/${doc.id}/restore-version`), { data: { versionId }, failOnStatusCode: false }),
      asOwner.post(kbUrl(`/documents/${doc.id}/restore-version`), { data: { versionId }, failOnStatusCode: false }),
    ]);
    for (const res of [a, b]) expect(res.status(), await res.text()).toBe(201);

    const after = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    const numbers = after.list.map((v: { versionNumber: number }) => v.versionNumber);
    expect(new Set(numbers).size, `version numbers must be unique: ${JSON.stringify(numbers)}`).toBe(numbers.length);
    expect(after.total, "one real restore's snapshot, plus the no-op second restore taking none").toBe(2);

    const final = await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json();
    expect(final.contentText).toBe("v1");
  });

  test("KB-A-61 restoring a version whose content already matches the current document takes no new snapshot", { tag: '@tesbo.testId("TES-TC-1924")' }, async () => {
    const doc = await createDocument({ title: stamp("NoopRestore"), contentText: "same" });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "changed" }, failOnStatusCode: false });
    // Back to "same" within the 15-minute coalescing window (KB-A-25) — still just the one snapshot,
    // holding "same", which is what the current document already reads again.
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "same" }, failOnStatusCode: false });
    const versions = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(versions.total).toBe(1);
    const versionId = versions.list[0].id;

    const restored = await asOwner.post(kbUrl(`/documents/${doc.id}/restore-version`), {
      data: { versionId },
      failOnStatusCode: false,
    });
    expect(restored.status(), await restored.text()).toBe(201);

    const after = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    expect(after.total, "an identical restore must not pile up a junk version").toBe(1);
  });

  test("KB-A-62 restore-version refuses a document that has been soft-deleted", { tag: '@tesbo.testId("TES-TC-1925")' }, async () => {
    const doc = await createDocument({ title: stamp("DeletedBeforeRestore"), contentText: "v1" });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "v2" }, failOnStatusCode: false });
    const versions = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions`))).json();
    const versionId = versions.list[0].id;

    expect((await asOwner.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })).status()).toBe(200);

    const res = await asOwner.post(kbUrl(`/documents/${doc.id}/restore-version`), {
      data: { versionId },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(404);
    expect(JSON.stringify(await res.json())).toContain("Document not found");
  });

  // ─── AI memory approval ───────────────────────────────────────────────────

  test("KB-A-28 an ai_memory document is approved, and re-editing it drops back to draft for review", { tag: '@tesbo.testId("TES-TC-360")' }, async () => {
    const doc = await createDocument({
      title: stamp("AI memory"),
      documentType: "ai_memory",
      contentText: "learned something",
    });
    expect(doc.status).toBe("draft");

    const approved = await asOwner.patch(kbUrl(`/documents/${doc.id}/approve-ai-memory`), {
      data: { expectedRevision: doc.editRevision },
      failOnStatusCode: false,
    });
    expect(approved.status()).toBe(200);
    const body = await approved.json();
    expect(body.status).toBe("approved");
    expect(body.reviewedBy).toBe(tenant!.owner.userId);
    expect(body.reviewedAt).toBeTruthy();

    // An approved memory that is then edited is no longer the thing that was approved.
    const edited = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { contentText: "learned something else" },
      failOnStatusCode: false,
    });
    expect(edited.status()).toBe(200);
    const after = await edited.json();
    expect(after.status).toBe("draft");
    expect(after.reviewedBy).toBeNull();
    expect(after.reviewedAt).toBeNull();
  });

  test("KB-A-29 an ai_memory document is rejected, and the status endpoints refuse a general document", { tag: '@tesbo.testId("TES-TC-361")' }, async () => {
    const memory = await createDocument({ title: stamp("Rejectable"), documentType: "ai_memory" });
    const rejected = await asOwner.patch(kbUrl(`/documents/${memory.id}/reject-ai-memory`), {
      data: { expectedRevision: memory.editRevision },
      failOnStatusCode: false,
    });
    expect(rejected.status()).toBe(200);
    expect((await rejected.json()).status).toBe("rejected");

    const general = await createDocument({ title: stamp("Just a doc") });
    for (const action of ["approve-ai-memory", "reject-ai-memory"]) {
      const res = await asOwner.patch(kbUrl(`/documents/${general.id}/${action}`), { failOnStatusCode: false });
      expect(res.status(), `${action} accepted a general document`).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("AI memory documents");
    }
    // The general document's status was not moved by the refusal.
    expect((await (await asOwner.get(kbUrl(`/documents/${general.id}`))).json()).status).toBe("draft");
  });

  test("KB-A-30 an ai_memory document's status cannot be set through a plain update", { tag: '@tesbo.testId("TES-TC-362")' }, async () => {
    const memory = await createDocument({ title: stamp("Status guard"), documentType: "ai_memory" });
    const res = await asOwner.patch(kbUrl(`/documents/${memory.id}`), {
      data: { status: "approved" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    // Approval is an explicit review action; letting the generic update set it would bypass the
    // owner-or-manager gate on approve-ai-memory entirely.
    expect((await res.json()).status).toBe("draft");
    expect(scalar(`SELECT status FROM knowledge_documents WHERE id = ${literal(memory.id)};`)).toBe("draft");
  });

  test("KB-A-31 a general document's status is set through a plain update", { tag: '@tesbo.testId("TES-TC-363")' }, async () => {
    const doc = await createDocument({ title: stamp("Publishable") });
    const res = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { status: "published" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).status).toBe("published");
  });

  test("KB-A-72 submissions preserve exact revisions inside the autosave window and replay only their own receipt", async () => {
    const doc = await createDocument({ title: stamp("Submitted"), contentText: "First submitted body" });
    const submissionKey = randomUUID();
    const submit = () => asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), {
      data: { expectedRevision: doc.editRevision, submissionKey }, failOnStatusCode: false,
    });
    const firstResponse = await submit();
    expect(firstResponse.status(), await firstResponse.text()).toBe(201);
    const first = await firstResponse.json();
    expect(first).toMatchObject({ snapshotKind: "submitted", contentText: "First submitted body" });
    expect(first.snapshotMetadata).toMatchObject({ authority: "candidate", expectedRevision: doc.editRevision });

    const edit = await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "Later draft", expectedRevision: doc.editRevision } });
    expect(edit.status()).toBe(200);
    const current = await edit.json();
    const secondResponse = await asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), {
      data: { expectedRevision: current.editRevision, submissionKey: randomUUID() }, failOnStatusCode: false,
    });
    expect(secondResponse.status()).toBe(201);
    const second = await secondResponse.json();
    expect(second.id).not.toBe(first.id);
    expect(second.contentText).toBe("Later draft");
    expect((await (await submit()).json()).id).toBe(first.id);
    expect(await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions/${first.id}`))).json()).toMatchObject(first);
    const conflict = await asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), {
      data: { expectedRevision: current.editRevision, submissionKey }, failOnStatusCode: false,
    });
    expect(conflict.status()).toBe(409);
    expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json()).status).toBe("draft");
  });

  test("KB-A-73 missing, malformed and stale review revisions cannot approve newer content", async () => {
    const doc = await createDocument({ title: stamp("Reviewed revision"), documentType: "ai_memory", contentText: "What the reviewer saw" });
    for (const expectedRevision of [undefined, null, "", "not-a-revision"]) {
      const result = await asOwner.patch(kbUrl(`/documents/${doc.id}/approve-ai-memory`), { data: { expectedRevision }, failOnStatusCode: false });
      expect(result.status()).toBe(400);
    }
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "Changed while review was open" } });
    const result = await asOwner.patch(kbUrl(`/documents/${doc.id}/approve-ai-memory`), {
      data: { expectedRevision: doc.editRevision }, failOnStatusCode: false,
    });
    expect(result.status()).toBe(409);
    expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json())).toMatchObject({ status: "draft", reviewedBy: null, reviewedVersionId: null });
    expect(scalar(`SELECT count(*) FROM knowledge_document_versions WHERE document_id = ${literal(doc.id)} AND snapshot_kind = 'approved';`)).toBe("0");
  });

  test("KB-A-74 an owner-issued API token cannot review AI memory", async () => {
    const doc = await createDocument({ title: stamp("Machine review refused"), documentType: "ai_memory" });
    const issued = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/apikeys`, { data: { name: stamp("KB review token"), scopes: ["read", "write"] } });
    expect(issued.status()).toBe(201);
    const token = await issued.json();
    try {
      for (const action of ["approve-ai-memory", "reject-ai-memory"]) {
        const result = await anon.patch(kbUrl(`/documents/${doc.id}/${action}`), {
          headers: { Authorization: `Bearer ${token.token}` }, data: { expectedRevision: doc.editRevision }, failOnStatusCode: false,
        });
        expect(result.status()).toBe(403);
        expect((await result.json()).code).toBe("HUMAN_REVIEW_REQUIRED");
      }
      expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json()).status).toBe("draft");
      expect(scalar(`SELECT count(*) FROM knowledge_document_versions WHERE document_id = ${literal(doc.id)};`)).toBe("0");
    } finally {
      await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${token.id}`, { failOnStatusCode: false });
    }
  });

  test("KB-A-75 changing document type cannot turn a candidate into approved AI context", async () => {
    const doc = await createDocument({ title: stamp("Type boundary") });
    const converted = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { documentType: "ai_memory", status: "approved" }, failOnStatusCode: false,
    });
    expect(converted.status()).toBe(200);
    expect(await converted.json()).toMatchObject({ documentType: "ai_memory", status: "draft", reviewedBy: null });
    const escaped = await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { documentType: "general", status: "approved" }, failOnStatusCode: false });
    expect(escaped.status()).toBe(400);
    expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json())).toMatchObject({ documentType: "ai_memory", status: "draft" });
  });

  test("KB-A-76 review preserves the exact body and repeat decisions do not create duplicate receipts", async () => {
    const doc = await createDocument({ title: stamp("Immutable review"), documentType: "ai_memory", contentText: "Exact approved content" });
    const decide = () => asOwner.patch(kbUrl(`/documents/${doc.id}/approve-ai-memory`), { data: { expectedRevision: doc.editRevision }, failOnStatusCode: false });
    const [firstResponse, retryResponse] = await Promise.all([decide(), decide()]);
    expect(firstResponse.status()).toBe(200);
    expect(retryResponse.status()).toBe(200);
    const approved = await firstResponse.json();
    expect((await retryResponse.json()).reviewedVersionId).toBe(approved.reviewedVersionId);
    const exact = await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions/${approved.reviewedVersionId}`))).json();
    expect(exact).toMatchObject({ snapshotKind: "approved", contentText: "Exact approved content" });
    await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { contentText: "Unreviewed successor", expectedRevision: approved.editRevision } });
    expect(await (await asOwner.get(kbUrl(`/documents/${doc.id}/versions/${approved.reviewedVersionId}`))).json()).toEqual(exact);
    expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json())).toMatchObject({ status: "draft", reviewedVersionId: null });
    const history = await (await asOwner.get(kbUrl(`/documents/${doc.id}/history`))).json();
    expect(history.events.some((event: { changedSummary: string }) => /^Approved exact version /.test(event.changedSummary))).toBe(true);
  });

  test("KB-A-77 submission and exact-version reads retain project and document boundaries", async () => {
    const doc = await createDocument({ title: stamp("Scoped submission") });
    const payload = { expectedRevision: doc.editRevision, submissionKey: randomUUID() };
    await expectUnauthenticated(await anon.post(kbUrl(`/documents/${doc.id}/submissions`), { data: payload, failOnStatusCode: false }), "anonymous submission");
    expect((await asGuest.post(kbUrl(`/documents/${doc.id}/submissions`), { data: payload, failOnStatusCode: false })).status()).toBe(404);
    expect((await asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), { data: { ...payload, submissionKey: "bad-key" }, failOnStatusCode: false })).status()).toBe(400);
    const submitted = await (await asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), { data: payload })).json();
    const otherDoc = await createDocument({ title: stamp("Other document") });
    expect((await asOwner.get(kbUrl(`/documents/${otherDoc.id}/versions/${submitted.id}`), { failOnStatusCode: false })).status()).toBe(404);
    expect((await asOwner.get(kbUrl(`/documents/${doc.id}/versions/${submitted.id}`, tenant!.secondProjectId), { failOnStatusCode: false })).status()).toBe(404);
    await expectUnauthenticated(await anon.get(kbUrl(`/documents/${doc.id}/versions/${submitted.id}`), { failOnStatusCode: false }), "anonymous version read");
    const historyUrl = kbUrl(`/documents/${doc.id}/versions`);
    const detailUrl = kbUrl(`/documents/${doc.id}/versions/${submitted.id}`);
    const history = await asOwner.get(historyUrl);
    expect(history.status()).toBe(200);
    const listed = await history.json();
    expect(listed.total).toBe(listed.list.length);
    expect(listed.list.some((version: { id: string }) => version.id === submitted.id)).toBe(true);
    expect((await asGuest.get(historyUrl, { failOnStatusCode: false })).status()).toBe(404);
    expect((await asGuest.get(detailUrl, { failOnStatusCode: false })).status()).toBe(404);
    expect((await asOwner.get(kbUrl(`/documents/${doc.id}/versions`, tenant!.secondProjectId), { failOnStatusCode: false })).status()).toBe(404);
    await expectUnauthenticated(await anon.get(historyUrl, { failOnStatusCode: false }), "anonymous version history");
    expect(await (await asOwner.get(detailUrl)).json()).toMatchObject(submitted);

    // Exercise both historical GET routes over the actual REST transport with exact scopes.
    const historyCredentials: { id: string; token: string }[] = [];
    const issueHistoryCredential = async (scope: "read" | "write") => {
      const response = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/apikeys`, {
        data: { name: stamp(`History ${scope}`), scopes: [scope] },
      });
      expect(response.status(), await response.text()).toBe(201);
      const credential = await response.json();
      historyCredentials.push(credential);
      return credential;
    };
    const historyRead = (url: string, credential: { token: string }) => anon.get(url, {
      headers: { Authorization: `Bearer ${credential.token}` }, failOnStatusCode: false,
    });
    try {
      const readOnly = await issueHistoryCredential("read");
      const writeOnly = await issueHistoryCredential("write");
      const readableHistory = await historyRead(historyUrl, readOnly);
      expect(readableHistory.status(), await readableHistory.text()).toBe(200);
      expect(await readableHistory.json()).toEqual(listed);
      const readableDetail = await historyRead(detailUrl, readOnly);
      expect(readableDetail.status(), await readableDetail.text()).toBe(200);
      expect(await readableDetail.json()).toMatchObject(submitted);
      for (const url of [historyUrl, detailUrl]) {
        const denied = await historyRead(url, writeOnly);
        expect(denied.status()).toBe(403);
        const deniedBody = await denied.json();
        expect(deniedBody).not.toHaveProperty("list");
        expect(deniedBody).not.toHaveProperty("contentText");
        expect(deniedBody).not.toHaveProperty("contentHtml");
      }
      const revokedRead = await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${readOnly.id}`, {
        failOnStatusCode: false,
      });
      expect(revokedRead.ok()).toBe(true);
      await expectUnauthenticated(await historyRead(historyUrl, readOnly), "revoked credential version history");
      await expectUnauthenticated(await historyRead(detailUrl, readOnly), "revoked credential exact version");
      expect(await (await asOwner.get(historyUrl)).json()).toEqual(listed);
    } finally {
      for (const credential of historyCredentials) {
        await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${credential.id}`, { failOnStatusCode: false });
      }
    }

    // The current credential comes from the authenticated transport, not an arbitrary body ID.
    const issued = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/apikeys`, { data: { name: stamp("Submission token"), scopes: ["read", "write"] } });
    expect(issued.status()).toBe(201);
    const token = await issued.json();
    const headers = { Authorization: `Bearer ${token.token}` };
    const machinePayload = { ...payload, submissionKey: randomUUID(), tokenId: randomUUID() };
    const machineSubmit = () => anon.post(kbUrl(`/documents/${doc.id}/submissions`), { headers, data: machinePayload, failOnStatusCode: false });
    try {
      const first = await machineSubmit();
      expect(first.status(), await first.text()).toBe(201);
      const receipt = await first.json();
      expect(receipt).toMatchObject({ snapshotKind: "submitted", snapshotMetadata: { actorKind: "api_token" } });
      const replay = await machineSubmit();
      expect(replay.status()).toBe(201);
      expect((await replay.json()).id).toBe(receipt.id);
      // Historical version restore is REST-only; its exact authenticated token must survive ingress.
      const restoreUrl = kbUrl(`/documents/${doc.id}/restore-version`);
      const machineRestore = (versionId: string) => anon.post(restoreUrl, {
        headers, data: { versionId, tokenId: randomUUID() }, failOnStatusCode: false,
      });
      const restored = await machineRestore(submitted.id);
      expect(restored.status(), await restored.text()).toBe(201);
      expect(await restored.json()).toMatchObject({ id: doc.id, title: doc.title });
      const missingVersion = randomUUID();
      expect((await machineRestore(missingVersion)).status()).toBe(404);
      const destination = await createFolder({ name: stamp("Credential placement") });
      const moveUrl = kbUrl(`/documents/${doc.id}/move`);
      const copyUrl = kbUrl(`/documents/${doc.id}/duplicate`);
      const machineMove = (folderId: string) => anon.patch(moveUrl, {
        headers, data: { folderId, tokenId: randomUUID() }, failOnStatusCode: false,
      });
      const machineCopy = () => anon.post(copyUrl, { headers, data: { tokenId: randomUUID() }, failOnStatusCode: false });
      const moved = await machineMove(destination.id);
      expect(moved.status(), await moved.text()).toBe(200);
      expect(await moved.json()).toMatchObject({ id: doc.id, folderId: destination.id });
      const duplicated = await machineCopy();
      expect(duplicated.status(), await duplicated.text()).toBe(201);
      const copy = await duplicated.json();
      expect(copy.id).not.toBe(doc.id);
      expect(copy).toMatchObject({ folderId: destination.id, title: `${doc.title} (copy)`, status: "draft" });
      // The blank source and its copy have independent asynchronous embedding admission.
      // Empty text becomes terminal "unsupported" before provider allocation in RagEmbeddingProcessor.
      // Establish that precondition before freezing the exact authorization oracle; do not
      // ignore embedding fields or weaken the complete post-revocation response comparisons.
      for (const id of [doc.id, copy.id]) {
        const response = await asOwner.get(kbUrl(`/documents/${id}`));
        expect(response.status(), await response.text()).toBe(200);
        const current = await response.json();
        expect(current.id).toBe(id);
        expect(String(current.contentText ?? "").trim()).toBe("");
      }
      // Document detail omits embeddingStatus. The folder items projection is the
      // same response used by the complete placement oracle below.
      await expect.poll(async () => {
        const response = await asOwner.get(kbUrl(`/folders/${destination.id}/items`));
        expect(response.status(), await response.text()).toBe(200);
        const current = await response.json();
        expect(current.folder.id).toBe(destination.id);
        const items: { id: string; type: string; embeddingStatus?: string }[] = current.items;
        expect(items.map(item => item.id).sort()).toEqual([doc.id, copy.id].sort());
        expect(items.map(item => item.type)).toEqual(["document", "document"]);
        return [doc.id, copy.id].map(id => items.find(item => item.id === id)?.embeddingStatus);
      }, { message: "Empty source and copy must finish background embedding admission before the revocation snapshot", timeout: 15_000 }).toEqual(["unsupported", "unsupported"]);
      const beforePlacementWithdrawal = await (await asOwner.get(kbUrl(`/folders/${destination.id}/items`))).json();
      const beforeWithdrawal = await (await asOwner.get(historyUrl)).json();
      const beforeRestoreWithdrawal = await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json();
      const revoke = await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${token.id}`, { failOnStatusCode: false });
      expect(revoke.ok()).toBe(true);
      await expectUnauthenticated(await machineSubmit(), "revoked credential submission replay");
      await expectUnauthenticated(await machineRestore(submitted.id), "revoked credential historical restore");
      await expectUnauthenticated(await machineRestore(missingVersion), "revoked credential missing historical restore");
      await expectUnauthenticated(await machineMove(rootFolderId), "revoked credential move");
      await expectUnauthenticated(await machineCopy(), "revoked credential duplicate");
      expect(await (await asOwner.get(kbUrl(`/folders/${destination.id}/items`))).json()).toEqual(beforePlacementWithdrawal);
      expect(await (await asOwner.get(historyUrl)).json()).toEqual(beforeWithdrawal);
      expect(await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json()).toEqual(beforeRestoreWithdrawal);
    } finally {
      await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${token.id}`, { failOnStatusCode: false });
    }
  });

  test("KB-A-78 governed review is owner/manager-only, project-scoped and human-session-only", async () => {
    const metadata = {
      schemaVersion: "tesbo-governed-document/1", audience: "internal", subtype: "manual", confidentiality: "internal",
      distribution: "internal", sourceAuthority: { kind: "internal", label: "Project owner", reference: null },
      effectivity: { from: null, to: null }, enforcementRefs: [],
    };
    const doc = await createDocument({
      title: stamp("Governed review"), documentType: "user_manual", contentText: "Exact governed body",
      contentHtml: "<p>Exact governed body</p>", governedMetadata: metadata,
    });
    const submittedResponse = await asOwner.post(kbUrl(`/documents/${doc.id}/submissions`), {
      data: { expectedRevision: doc.editRevision, submissionKey: randomUUID() }, failOnStatusCode: false,
    });
    expect(submittedResponse.status(), await submittedResponse.text()).toBe(201);
    const submitted = await submittedResponse.json();
    const decisionUrl = (action: "governed-approval" | "governed-rejection") => kbUrl(`/documents/${doc.id}/${action}`);

    // Role and session gates are checked before any state change. The guest fixture is not a
    // project member in this tenant, so its refusal is the same 404 the other KB boundaries use.
    expect((await asQa.post(decisionUrl("governed-approval"), { data: { versionId: submitted.id }, failOnStatusCode: false })).status()).toBe(403);
    expect((await asGuest.post(decisionUrl("governed-approval"), { data: { versionId: submitted.id }, failOnStatusCode: false })).status()).toBe(404);
    await expectUnauthenticated(await anon.post(decisionUrl("governed-approval"), { data: { versionId: submitted.id }, failOnStatusCode: false }), "anonymous governed approval");
    // A document in another project is not reachable, even by the owner of this one.
    expect((await asOwner.post(kbUrl(`/documents/${doc.id}/governed-approval`, tenant!.secondProjectId), {
      data: { versionId: submitted.id }, failOnStatusCode: false,
    })).status()).toBe(404);
    expect((await (await asOwner.get(kbUrl(`/documents/${doc.id}`))).json()).status).toBe("draft");

    // A manager holds the same owner/manager authority as approval elsewhere.
    const approvedResponse = await asManager.post(decisionUrl("governed-approval"), { data: { versionId: submitted.id }, failOnStatusCode: false });
    // Nest's default POST status is 201, including an idempotent replay.
    expect(approvedResponse.status(), await approvedResponse.text()).toBe(201);
    const approved = await approvedResponse.json();
    expect(approved).toMatchObject({ status: "approved", sourceVersionId: submitted.id, replayed: false });
    expect(approved.reviewedVersionId).toBe(approved.decidedVersionId);
    const replay = await asManager.post(decisionUrl("governed-approval"), { data: { versionId: submitted.id }, failOnStatusCode: false });
    expect(replay.status()).toBe(201);
    expect((await replay.json()).replayed).toBe(true);

    // A human session is required: an owner-issued token cannot approve or reject.
    const issued = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/apikeys`, { data: { name: stamp("Governed review token"), scopes: ["read", "write"] } });
    expect(issued.status()).toBe(201);
    const token = await issued.json();
    try {
      for (const action of ["governed-approval", "governed-rejection"] as const) {
        const result = await anon.post(decisionUrl(action), {
          headers: { Authorization: `Bearer ${token.token}` }, data: { versionId: submitted.id }, failOnStatusCode: false,
        });
        expect(result.status()).toBe(403);
        expect((await result.json()).code).toBe("HUMAN_REVIEW_REQUIRED");
      }
      // An agent token cannot originate governed metadata or rewrite a governed document.
      const tokenCreate = await anon.post(kbUrl("/documents"), {
        headers: { Authorization: `Bearer ${token.token}` },
        data: { title: stamp("Agent governed"), folderId: rootFolderId, documentType: "user_manual", governedMetadata: metadata },
        failOnStatusCode: false,
      });
      expect(tokenCreate.status()).toBe(403);
      const tokenUpdate = await anon.patch(kbUrl(`/documents/${doc.id}`), {
        headers: { Authorization: `Bearer ${token.token}` }, data: { governedMetadata: metadata }, failOnStatusCode: false,
      });
      expect(tokenUpdate.status()).toBe(403);
      for (const [method, suffix, data] of [
        ["post", `/documents/${doc.id}/duplicate`, {}],
        ["patch", `/documents/${doc.id}/move`, { folderId: rootFolderId }],
        ["post", `/documents/${doc.id}/restore-version`, { versionId: submitted.id }],
        ["post", `/documents/${doc.id}/submissions`, { expectedRevision: approved.editRevision, submissionKey: randomUUID() }],
        ["delete", `/documents/${doc.id}`, undefined],
        ["patch", `/documents/${doc.id}/restore`, undefined],
      ] as const) {
        const headers = { Authorization: `Bearer ${token.token}` };
        const result = method === "post"
          ? await anon.post(kbUrl(suffix), { headers, data, failOnStatusCode: false })
          : method === "delete"
            ? await anon.delete(kbUrl(suffix), { headers, failOnStatusCode: false })
            : await anon.patch(kbUrl(suffix), { headers, data, failOnStatusCode: false });
        expect(result.status(), `${method} ${suffix} — ${await result.text()}`).toBe(403);
      }
      // Folder cascades are the same mutation as archiving/moving the documents beneath them.
      const governedFolder = await createFolder({ name: stamp("Governed folder") });
      const folderDoc = await createDocument({
        title: stamp("Governed in folder"), folderId: governedFolder.id, documentType: "user_manual",
        contentText: "Folder governed body", governedMetadata: metadata,
      });
      for (const [method, suffix, data] of [
        ["delete", `/folders/${governedFolder.id}`, undefined],
        ["patch", `/folders/${governedFolder.id}/move`, { parentFolderId: rootFolderId }],
        ["patch", `/folders/${governedFolder.id}/restore`, undefined],
      ] as const) {
        const headers = { Authorization: `Bearer ${token.token}` };
        const result = method === "delete"
          ? await anon.delete(kbUrl(suffix), { headers, failOnStatusCode: false })
          : await anon.patch(kbUrl(suffix), { headers, data, failOnStatusCode: false });
        expect(result.status(), `${method} folder ${suffix} — ${await result.text()}`).toBe(403);
      }
      expect(scalar(`SELECT is_deleted FROM knowledge_documents WHERE id=${literal(folderDoc.id)};`)).toBe("f");
      expect(scalar(`SELECT is_deleted FROM knowledge_folders WHERE id=${literal(governedFolder.id)};`)).toBe("f");
    } finally {
      await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${token.id}`, { failOnStatusCode: false });
    }

    // The policy half uses the same exact-version machinery with policy-only enforcement refs.
    const policyMetadata = { ...metadata, subtype: "policy", enforcementRefs: ["ACME-POL-1"] };
    const policy = await createDocument({
      title: stamp("Governed policy"), documentType: "policy", contentText: "Policy body", contentHtml: "<p>Policy body</p>",
      governedMetadata: policyMetadata,
    });
    const policySubmission = await asOwner.post(kbUrl(`/documents/${policy.id}/submissions`), {
      data: { expectedRevision: policy.editRevision, submissionKey: randomUUID() }, failOnStatusCode: false,
    });
    expect(policySubmission.status(), await policySubmission.text()).toBe(201);
    const policyVersion = await policySubmission.json();
    const policyApproval = await asOwner.post(kbUrl(`/documents/${policy.id}/governed-approval`), {
      data: { versionId: policyVersion.id }, failOnStatusCode: false,
    });
    expect(policyApproval.status(), await policyApproval.text()).toBe(201);
    expect(await policyApproval.json()).toMatchObject({ status: "approved", sourceVersionId: policyVersion.id });
    expect((await (await asOwner.get(kbUrl(`/documents/${policy.id}`))).json()).governedMetadata)
      .toMatchObject({ subtype: "policy", enforcementRefs: ["ACME-POL-1"] });

    // A governed type cannot be changed to bypass the exact-version decision.
    const converted = await asOwner.patch(kbUrl(`/documents/${doc.id}`), { data: { documentType: "general" }, failOnStatusCode: false });
    expect(converted.status()).toBe(400);
    expect(scalar(`SELECT status FROM knowledge_documents WHERE id = ${literal(doc.id)};`)).toBe("approved");
    expect(scalar(`SELECT snapshot_kind FROM knowledge_document_versions WHERE id = ${literal(approved.decidedVersionId)};`)).toBe("approved");
  });

  test("KB-A-ARCH-01 project-shared architecture uses exact human review and stays outside automatic processing", async () => {
    const metadata = {
      schemaVersion: "tesbo-governed-document/1", audience: "internal", subtype: "decision_record",
      confidentiality: "internal", distribution: "internal",
      sourceAuthority: { kind: "internal", label: "Architecture owner", reference: null },
      effectivity: { from: null, to: null }, enforcementRefs: [],
    };
    const folder = await createFolder({ name: stamp("Architecture folder") });
    const data = { title: stamp("Architecture decision"), folderId: folder.id, documentType: "architecture",
      contentText: "Use the existing document owner.", contentHtml: "<p>Use the existing document owner.</p>", governedMetadata: metadata };
    for (const changed of [{ confidentiality: "restricted" }, { distribution: "withheld" }, { audience: "external" }]) {
      const denied = await asOwner.post(kbUrl("/documents"), { data: { ...data, governedMetadata: { ...metadata, ...changed } }, failOnStatusCode: false });
      expect(denied.status(), await denied.text()).toBe(400);
    }
    const doc = await createDocument(data);
    const url = kbUrl(`/documents/${doc.id}`);
    expect(doc).toMatchObject({ documentType: "architecture", status: "draft", governedMetadata: metadata });
    expect(scalar(`SELECT embedding_status FROM knowledge_documents WHERE id=${literal(doc.id)};`)).toBe("unsupported");
    expect((await asGuest.get(url, { failOnStatusCode: false })).status()).toBe(404);
    expect((await asOwner.get(kbUrl(`/documents/${doc.id}`, tenant!.secondProjectId), { failOnStatusCode: false })).status()).toBe(404);
    const issued = await asOwner.post(`/api/projects/${tenant!.mainProjectId}/apikeys`, { data: { name: stamp("Architecture token"), scopes: ["read", "write"] } });
    expect(issued.status()).toBe(201);
    const token = await issued.json();
    try {
      const headers = { Authorization: `Bearer ${token.token}` };
      expect((await anon.post(kbUrl("/documents"), { headers, data: { ...data, title: stamp("Machine architecture") }, failOnStatusCode: false })).status()).toBe(403);
      expect((await anon.patch(url, { headers, data: { contentText: "Not an authorized edit" }, failOnStatusCode: false })).status()).toBe(403);
      expect((await anon.delete(kbUrl(`/folders/${folder.id}`), { headers, failOnStatusCode: false })).status()).toBe(403);
      expect((await (await asOwner.get(url)).json()).editRevision).toBe(doc.editRevision);
      const submission = await asOwner.post(url + "/submissions", { data: { expectedRevision: doc.editRevision, submissionKey: randomUUID() }, failOnStatusCode: false });
      expect(submission.status(), await submission.text()).toBe(201);
      const submitted = await submission.json();
      expect((await asQa.post(url + "/governed-approval", { data: { versionId: submitted.id }, failOnStatusCode: false })).status()).toBe(403);
      expect((await anon.post(url + "/governed-approval", { headers, data: { versionId: submitted.id }, failOnStatusCode: false })).status()).toBe(403);
      const accepted = await asManager.post(url + "/governed-approval", { data: { versionId: submitted.id }, failOnStatusCode: false });
      expect(accepted.status(), await accepted.text()).toBe(201);
      const approved = await accepted.json();
      expect(approved).toMatchObject({ status: "approved", sourceVersionId: submitted.id });
      expect((await asOwner.patch(url, { data: { documentType: "general" }, failOnStatusCode: false })).status()).toBe(400);
      const updated = await asOwner.patch(url, { data: { expectedRevision: approved.editRevision, governedMetadata: { ...metadata, subtype: "architecture_constraint" } }, failOnStatusCode: false });
      expect(updated.status(), await updated.text()).toBe(200);
      expect(await updated.json()).toMatchObject({ status: "draft", reviewedVersionId: null });
      const historical = await asOwner.get(url + "/versions/" + approved.decidedVersionId);
      expect(historical.status(), await historical.text()).toBe(200);
      expect(await historical.json()).toMatchObject({ snapshotKind: "approved", snapshotMetadata: { governedMetadata: metadata } });
      expect(scalar(`SELECT COUNT(*) FROM knowledge_document_chunks WHERE source_id=${literal(doc.id)} AND source_type='document';`)).toBe("0");
    } finally {
      await asOwner.delete(`/api/projects/${tenant!.mainProjectId}/apikeys/${token.id}`, { failOnStatusCode: false });
    }
  });

  // ─── Search and summary ───────────────────────────────────────────────────

  test("KB-A-32 search finds folders and documents by name, and scopes to the requested type", { tag: '@tesbo.testId("TES-TC-364")' }, async () => {
    const marker = `kbs${Date.now()}`;
    const folder = await createFolder({ name: `Folder ${marker}` });
    const doc = await createDocument({
      title: `Document ${marker}`,
      folderId: folder.id,
      contentText: "some searchable prose",
    });

    const all = await (await asOwner.get(kbUrl(`/search?q=${marker}`))).json();
    const ids = all.list.map((i: any) => i.id);
    expect(ids).toContain(folder.id);
    expect(ids).toContain(doc.id);
    // Each hit carries the trail to it, so a result list can be rendered with locations.
    for (const hit of all.list) expect(Array.isArray(hit.breadcrumb)).toBe(true);

    const foldersOnly = await (await asOwner.get(kbUrl(`/search?q=${marker}&type=folder`))).json();
    expect(foldersOnly.list.map((i: any) => i.id)).toEqual([folder.id]);
    expect(foldersOnly.list[0].type).toBe("folder");

    const docsOnly = await (await asOwner.get(kbUrl(`/search?q=${marker}&type=document`))).json();
    expect(docsOnly.list.map((i: any) => i.id)).toEqual([doc.id]);
    expect(docsOnly.list[0]).not.toHaveProperty("searchVector");
  });

  test("KB-A-33 search matches document body text, not only the title", { tag: '@tesbo.testId("TES-TC-365")' }, async () => {
    const marker = `bodyword${Date.now()}`;
    const doc = await createDocument({
      title: stamp("Prose"),
      contentText: `a paragraph mentioning ${marker} in the middle`,
      contentHtml: `<p>a paragraph mentioning ${marker} in the middle</p>`,
    });

    const res = await (await asOwner.get(kbUrl(`/search?q=${marker}`))).json();
    expect(
      res.list.map((i: any) => i.id),
      "full-text search did not find a word that is only in the body",
    ).toContain(doc.id);
  });

  test("KB-A-34 an empty search term returns nothing rather than everything", { tag: '@tesbo.testId("TES-TC-366")' }, async () => {
    await createDocument({ title: stamp("Present") });
    for (const q of ["", "   "]) {
      const res = await asOwner.get(kbUrl(`/search?q=${encodeURIComponent(q)}`));
      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(body.list, `q="${q}" returned rows`).toEqual([]);
      expect(body.total).toBe(0);
    }
    // A term nothing matches is also empty, and does not fall back.
    const none = await (await asOwner.get(kbUrl("/search?q=zzzznomatchzzzz"))).json();
    expect(none.total).toBe(0);
  });

  test("KB-A-35 search excludes deleted items and does not cross into another project", { tag: '@tesbo.testId("TES-TC-367")' }, async () => {
    const marker = `del${Date.now()}`;
    const doc = await createDocument({ title: `Doomed ${marker}` });
    await asOwner.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false });
    const afterDelete = await (await asOwner.get(kbUrl(`/search?q=${marker}`))).json();
    expect(afterDelete.list.map((i: any) => i.id)).not.toContain(doc.id);

    // A document in the second project must not surface in the first project's search.
    const secondRoot = (await (await asOwner.get(kbUrl("/folders/tree", tenant!.secondProjectId))).json()).id;
    const foreignMarker = `frn${Date.now()}`;
    const foreign = await asOwner.post(kbUrl("/documents", tenant!.secondProjectId), {
      data: { title: `Foreign ${foreignMarker}`, folderId: secondRoot },
      failOnStatusCode: false,
    });
    expect(foreign.status()).toBe(201);
    const here = await (await asOwner.get(kbUrl(`/search?q=${foreignMarker}`))).json();
    expect(here.total).toBe(0);
  });

  test("KB-A-36 the summary counts folders, documents and files, excluding the root and deleted rows", { tag: '@tesbo.testId("TES-TC-368")' }, async () => {
    const empty = await (await asOwner.get(kbUrl("/summary"))).json();
    // The root folder is a container, not a listable item, so it is not counted.
    expect(empty).toEqual({ folders: 0, documents: 0, files: 0, total: 0 });

    const folder = await createFolder({ name: stamp("Counted") });
    await createFolder({ name: stamp("Counted-sub"), parentFolderId: folder.id });
    const doc = await createDocument({ title: stamp("Counted doc"), folderId: folder.id });

    const filled = await (await asOwner.get(kbUrl("/summary"))).json();
    expect(filled.folders).toBe(2);
    expect(filled.documents).toBe(1);
    expect(filled.total).toBe(filled.documents + filled.files);

    await asOwner.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false });
    const afterDelete = await (await asOwner.get(kbUrl("/summary"))).json();
    expect(afterDelete.documents).toBe(0);

    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
    const afterFolderDelete = await (await asOwner.get(kbUrl("/summary"))).json();
    expect(afterFolderDelete.folders, "the recursive delete's subfolder is still counted").toBe(0);
  });

  // ─── Export ───────────────────────────────────────────────────────────────

  test("KB-A-37 a folder exports as a zip whose entries mirror the folder structure", { tag: '@tesbo.testId("TES-TC-369")' }, async () => {
    const folder = await createFolder({ name: stamp("Exported") });
    const sub = await createFolder({ name: "Nested", parentFolderId: folder.id });
    await createDocument({
      title: "Top level doc",
      folderId: folder.id,
      contentHtml: "<p>top</p>",
    });
    await createDocument({ title: "Nested doc", folderId: sub.id, contentHtml: "<p>nested</p>" });

    const res = await asOwner.get(kbUrl(`/folders/${folder.id}/export`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/zip");
    expect(res.headers()["content-disposition"]).toContain(".zip");

    const zip = await res.body();
    const names = zipEntryNames(zip);
    expect(names).toContain("Top level doc.html");
    // Folder structure is preserved as directories, so a nested document keeps its path.
    expect(names).toContain("Nested/Nested doc.html");
    // Each document is a self-contained HTML file, not a fragment — it has to open on its own.
    const html = zipEntryText(zip, "Nested/Nested doc.html") ?? "";
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<p>nested</p>");
    expect(html).toContain("<title>Nested doc</title>");
  });

  test("KB-A-38 exporting the root folder is allowed and names the archive for the knowledge base", { tag: '@tesbo.testId("TES-TC-370")' }, async () => {
    await createDocument({ title: "Root level doc", contentHtml: "<p>x</p>" });
    const res = await asOwner.get(kbUrl(`/folders/${rootFolderId}/export`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect(res.headers()["content-disposition"]).toContain("Knowledge");
    expect(zipEntryNames(await res.body())).toContain("Root level doc.html");
  });

  test("KB-A-39 exporting an empty folder produces a valid, empty archive rather than an error", { tag: '@tesbo.testId("TES-TC-371")' }, async () => {
    const folder = await createFolder({ name: stamp("Nothing here") });
    const res = await asOwner.get(kbUrl(`/folders/${folder.id}/export`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    const zip = await res.body();
    // A valid archive with no entries — the end-of-central-directory record alone, 22 bytes. It has
    // to still parse as a zip, or the browser reports a corrupt download rather than an empty one.
    expect(zip.length).toBeGreaterThanOrEqual(22);
    expect(zipEntryNames(zip)).toEqual([]);
  });

  test("KB-A-40 export refuses an unknown folder and a folder in another project", { tag: '@tesbo.testId("TES-TC-372")' }, async () => {
    const unknown = await asOwner.get(kbUrl("/folders/11111111-1111-4111-8111-111111111111/export"), {
      failOnStatusCode: false,
    });
    expect(unknown.status()).toBe(404);

    const foreignRoot = (await (await asOwner.get(kbUrl("/folders/tree", tenant!.secondProjectId))).json()).id;
    const foreign = await asOwner.get(kbUrl(`/folders/${foreignRoot}/export`), { failOnStatusCode: false });
    expect(foreign.status()).toBe(404);
  });

  // ─── Authorization: no session ────────────────────────────────────────────

  test("KB-A-41 no knowledge-base v2 route answers a caller with no session", { tag: '@tesbo.testId("TES-TC-373")' }, async () => {
    const folder = await createFolder({ name: stamp("Guarded") });
    const doc = await createDocument({ title: stamp("Guarded doc"), folderId: folder.id });

    // Thunks, not promises: a list of already-started requests keeps firing after the first
    // assertion fails, and its tail then rejects with "Request context disposed" once afterAll
    // tears the contexts down — noise that buries the one real failure.
    const attempts: Array<[string, () => Promise<APIResponse>]> = [
      ["GET /folders/tree", () => anon.get(kbUrl("/folders/tree"), { failOnStatusCode: false })],
      ["GET /summary", () => anon.get(kbUrl("/summary"), { failOnStatusCode: false })],
      ["GET /search", () => anon.get(kbUrl("/search?q=x"), { failOnStatusCode: false })],
      ["GET /documents", () => anon.get(kbUrl("/documents"), { failOnStatusCode: false })],
      ["GET /folders/:id", () => anon.get(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false })],
      ["GET /folders/:id/items", () => anon.get(kbUrl(`/folders/${folder.id}/items`), { failOnStatusCode: false })],
      ["GET /folders/:id/export", () => anon.get(kbUrl(`/folders/${folder.id}/export`), { failOnStatusCode: false })],
      ["GET /documents/:id", () => anon.get(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })],
      [
        "GET /documents/:id/versions",
        () => anon.get(kbUrl(`/documents/${doc.id}/versions`), { failOnStatusCode: false }),
      ],
      ["POST /folders", () => anon.post(kbUrl("/folders"), { data: { name: "anon" }, failOnStatusCode: false })],
      [
        "POST /documents",
        () =>
          anon.post(kbUrl("/documents"), {
            data: { title: "anon", folderId: rootFolderId },
            failOnStatusCode: false,
          }),
      ],
      [
        "PATCH /folders/:id",
        () => anon.patch(kbUrl(`/folders/${folder.id}`), { data: { name: "anon" }, failOnStatusCode: false }),
      ],
      [
        "PATCH /folders/:id/move",
        () =>
          anon.patch(kbUrl(`/folders/${folder.id}/move`), {
            data: { parentFolderId: rootFolderId },
            failOnStatusCode: false,
          }),
      ],
      [
        "PATCH /folders/:id/restore",
        () => anon.patch(kbUrl(`/folders/${folder.id}/restore`), { failOnStatusCode: false }),
      ],
      ["DELETE /folders/:id", () => anon.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false })],
      [
        "PATCH /documents/:id",
        () => anon.patch(kbUrl(`/documents/${doc.id}`), { data: { title: "anon" }, failOnStatusCode: false }),
      ],
      [
        "PATCH /documents/:id/move",
        () =>
          anon.patch(kbUrl(`/documents/${doc.id}/move`), { data: { folderId: rootFolderId }, failOnStatusCode: false }),
      ],
      [
        "PATCH /documents/:id/restore",
        () => anon.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false }),
      ],
      [
        "POST /documents/:id/duplicate",
        () => anon.post(kbUrl(`/documents/${doc.id}/duplicate`), { failOnStatusCode: false }),
      ],
      [
        "POST /documents/:id/restore-version",
        () =>
          anon.post(kbUrl(`/documents/${doc.id}/restore-version`), {
            data: { versionId: "11111111-1111-4111-8111-111111111111" },
            failOnStatusCode: false,
          }),
      ],
      [
        "PATCH /documents/:id/approve-ai-memory",
        () => anon.patch(kbUrl(`/documents/${doc.id}/approve-ai-memory`), { failOnStatusCode: false }),
      ],
      [
        "PATCH /documents/:id/reject-ai-memory",
        () => anon.patch(kbUrl(`/documents/${doc.id}/reject-ai-memory`), { failOnStatusCode: false }),
      ],
      ["DELETE /documents/:id", () => anon.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })],
    ];

    for (const [what, attempt] of attempts) await expectUnauthenticated(await attempt(), what);

    // Nothing an anonymous caller sent through changed the fixtures.
    expect(isDeleted("knowledge_folders", folder.id)).toBe(false);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(false);
    expect(scalar(`SELECT title FROM knowledge_documents WHERE id = ${literal(doc.id)};`)).toBe(doc.title);
  });

  // ─── Authorization: the wrong tenant, and the wrong project ───────────────

  test("KB-A-42 a workspace member with no project access is refused every knowledge-base route", { tag: '@tesbo.testId("TES-TC-374")' }, async () => {
    const folder = await createFolder({ name: stamp("Members only") });
    const doc = await createDocument({ title: stamp("Members only doc"), folderId: folder.id });

    const attempts: Array<[string, () => Promise<APIResponse>]> = [
      ["tree", () => asGuest.get(kbUrl("/folders/tree"), { failOnStatusCode: false })],
      ["summary", () => asGuest.get(kbUrl("/summary"), { failOnStatusCode: false })],
      ["search", () => asGuest.get(kbUrl("/search?q=x"), { failOnStatusCode: false })],
      ["documents", () => asGuest.get(kbUrl("/documents"), { failOnStatusCode: false })],
      ["folder", () => asGuest.get(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false })],
      ["items", () => asGuest.get(kbUrl(`/folders/${folder.id}/items`), { failOnStatusCode: false })],
      ["export", () => asGuest.get(kbUrl(`/folders/${folder.id}/export`), { failOnStatusCode: false })],
      ["document", () => asGuest.get(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })],
      ["create folder", () => asGuest.post(kbUrl("/folders"), { data: { name: "guest" }, failOnStatusCode: false })],
      [
        "create document",
        () =>
          asGuest.post(kbUrl("/documents"), {
            data: { title: "guest", folderId: rootFolderId },
            failOnStatusCode: false,
          }),
      ],
      ["delete folder", () => asGuest.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false })],
      ["delete document", () => asGuest.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })],
    ];

    for (const [what, attempt] of attempts) {
      const res = await attempt();
      expect(
        [403, 404],
        `${what} answered a non-member of the project with ${res.status()}: ${await res.text()}`,
      ).toContain(res.status());
    }
    expect(isDeleted("knowledge_folders", folder.id)).toBe(false);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(false);
  });

  // ─── The role matrix inside the project ───────────────────────────────────

  test("KB-A-43 a qa_engineer reads the knowledge base and creates in it", { tag: '@tesbo.testId("TES-TC-375")' }, async () => {
    const tree = await asQa.get(kbUrl("/folders/tree"), { failOnStatusCode: false });
    expect(tree.status()).toBe(200);
    expect((await asQa.get(kbUrl("/summary"), { failOnStatusCode: false })).status()).toBe(200);
    expect((await asQa.get(kbUrl("/search?q=x"), { failOnStatusCode: false })).status()).toBe(200);

    const folder = await createFolder({ name: stamp("QA folder") }, asQa);
    expect(folder.createdBy).toBe(tenant!.qa.userId);
    const doc = await createDocument({ title: stamp("QA doc"), folderId: folder.id }, asQa);
    expect(doc.createdBy).toBe(tenant!.qa.userId);
  });

  test("KB-A-44 a qa_engineer may edit and delete what they created, but not what someone else did", { tag: '@tesbo.testId("TES-TC-376")' }, async () => {
    const mine = await createFolder({ name: stamp("QA owns") }, asQa);
    const theirs = await createFolder({ name: stamp("Owner owns") });
    const myDoc = await createDocument({ title: stamp("QA doc"), folderId: mine.id }, asQa);
    const theirDoc = await createDocument({ title: stamp("Owner doc"), folderId: theirs.id });

    // Their own: allowed.
    expect(
      (
        await asQa.patch(kbUrl(`/folders/${mine.id}`), { data: { name: stamp("QA renamed") }, failOnStatusCode: false })
      ).status(),
    ).toBe(200);
    expect(
      (
        await asQa.patch(kbUrl(`/documents/${myDoc.id}`), { data: { title: stamp("QA retitled") }, failOnStatusCode: false })
      ).status(),
    ).toBe(200);

    // Someone else's: refused, with the reason the product gives.
    const folderRefusal = await asQa.patch(kbUrl(`/folders/${theirs.id}`), {
      data: { name: stamp("QA meddling") },
      failOnStatusCode: false,
    });
    expect(folderRefusal.status()).toBe(403);
    expect(JSON.stringify(await folderRefusal.json())).toContain("only modify items you created");

    for (const attempt of [
      asQa.patch(kbUrl(`/documents/${theirDoc.id}`), { data: { title: "no" }, failOnStatusCode: false }),
      asQa.patch(kbUrl(`/documents/${theirDoc.id}/move`), { data: { folderId: mine.id }, failOnStatusCode: false }),
      asQa.delete(kbUrl(`/documents/${theirDoc.id}`), { failOnStatusCode: false }),
      asQa.delete(kbUrl(`/folders/${theirs.id}`), { failOnStatusCode: false }),
      asQa.patch(kbUrl(`/folders/${theirs.id}/move`), { data: { parentFolderId: mine.id }, failOnStatusCode: false }),
    ]) {
      const res = await attempt;
      expect(res.status(), `a qa_engineer got ${res.status()} on someone else's item`).toBe(403);
    }
    expect(isDeleted("knowledge_folders", theirs.id)).toBe(false);
    expect(scalar(`SELECT title FROM knowledge_documents WHERE id = ${literal(theirDoc.id)};`)).toBe(theirDoc.title);

    // Their own delete does go through.
    expect((await asQa.delete(kbUrl(`/documents/${myDoc.id}`), { failOnStatusCode: false })).status()).toBe(200);
  });

  test("KB-A-45 a manager edits and deletes anyone's items", { tag: '@tesbo.testId("TES-TC-377")' }, async () => {
    const theirs = await createFolder({ name: stamp("Owner's") });
    const theirDoc = await createDocument({ title: stamp("Owner's doc"), folderId: theirs.id });

    expect(
      (
        await asManager.patch(kbUrl(`/documents/${theirDoc.id}`), {
          data: { title: stamp("Manager retitled") },
          failOnStatusCode: false,
        })
      ).status(),
    ).toBe(200);
    expect((await asManager.delete(kbUrl(`/folders/${theirs.id}`), { failOnStatusCode: false })).status()).toBe(200);
    expect(isDeleted("knowledge_folders", theirs.id)).toBe(true);
  });

  test("KB-A-46 restore-from-trash and AI-memory review are owner-or-manager only", { tag: '@tesbo.testId("TES-TC-378")' }, async () => {
    const folder = await createFolder({ name: stamp("QA's own") }, asQa);
    const doc = await createDocument({ title: stamp("QA's own doc"), folderId: folder.id }, asQa);
    // Deliberately in the root, not in `folder`: the folder is deleted below, and a delete cascades
    // to the documents inside it (KB-A-46b) — which would make the review calls 404 on a missing
    // document instead of 403 on the role, passing for the wrong reason.
    const memory = await createDocument(
      { title: stamp("QA's memory"), documentType: "ai_memory", folderId: rootFolderId },
      asQa,
    );

    // A qa_engineer may delete what they created...
    expect((await asQa.delete(kbUrl(`/documents/${doc.id}`), { failOnStatusCode: false })).status()).toBe(200);
    // ...but restoring is a separate gate — kbRequireOwnerOrManager, not kbRequireMutateAccess —
    // so they cannot pull their own item back out of the trash.
    const restore = await asQa.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false });
    expect(restore.status()).toBe(403);
    expect(JSON.stringify(await restore.json())).toContain("owners and managers");
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    await asQa.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
    expect((await asQa.patch(kbUrl(`/folders/${folder.id}/restore`), { failOnStatusCode: false })).status()).toBe(403);

    // Same gate on the review actions, even on a document the qa_engineer created.
    for (const action of ["approve-ai-memory", "reject-ai-memory"]) {
      const res = await asQa.patch(kbUrl(`/documents/${memory.id}/${action}`), { failOnStatusCode: false });
      expect(res.status(), `${action} let a qa_engineer through`).toBe(403);
    }
    expect(scalar(`SELECT status FROM knowledge_documents WHERE id = ${literal(memory.id)};`)).toBe("draft");

    // A manager is allowed both.
    expect(
      (await asManager.patch(kbUrl(`/documents/${memory.id}/approve-ai-memory`), { data: { expectedRevision: memory.editRevision }, failOnStatusCode: false })).status(),
    ).toBe(200);
    expect((await asManager.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false })).status()).toBe(200);
  });

  test("KB-A-46b restoring a folder does not bring its contents back — each item is restored on its own", { tag: '@tesbo.testId("TES-TC-930")' }, async () => {
    const folder = await createFolder({ name: stamp("Trashed together") });
    const doc = await createDocument({ title: stamp("Went with it"), folderId: folder.id });

    // Deleting the folder cascades: the document inside goes with it (KB-A-05 pins that half).
    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    // Restoring the folder does NOT cascade back. This asymmetry is worth pinning rather than
    // discovering: a folder pulled out of the trash comes back EMPTY, and someone who restores it
    // and sees nothing has no reason to think the documents are still recoverable one by one.
    const restored = await asOwner.patch(kbUrl(`/folders/${folder.id}/restore`), { failOnStatusCode: false });
    expect(restored.status()).toBe(200);
    expect(isDeleted("knowledge_folders", folder.id)).toBe(false);
    expect(isDeleted("knowledge_documents", doc.id)).toBe(true);

    const items = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(items.items, "the restored folder came back with its contents").toEqual([]);

    // The document is still individually recoverable, which is what makes the above survivable.
    expect((await asOwner.patch(kbUrl(`/documents/${doc.id}/restore`), { failOnStatusCode: false })).status()).toBe(200);
    const afterItemRestore = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(afterItemRestore.items.map((i: any) => i.id)).toEqual([doc.id]);
  });

  test("KB-A-47 a project role of manager is what grants the wider access, not the workspace role", { tag: '@tesbo.testId("TES-TC-380")' }, async () => {
    // The qa_engineer is promoted inside the PROJECT only; their workspace role stays qa_engineer.
    // kbProjectRole reads project_members, so this must be enough to widen what they may edit.
    const theirs = await createFolder({ name: stamp("Owner's again") });
    try {
      setProjectRole(tenant!.mainProjectId, tenant!.qa.userId, "manager");
      const res = await asQa.patch(kbUrl(`/folders/${theirs.id}`), {
        data: { name: stamp("Now allowed") },
        failOnStatusCode: false,
      });
      expect(res.status(), `a project-level manager was refused: ${await res.text()}`).toBe(200);
    } finally {
      setProjectRole(tenant!.mainProjectId, tenant!.qa.userId, "qa_engineer");
    }
  });

  // ─── Read-only provider mirrors ───────────────────────────────────────────

  test("KB-A-48 a document synced from a provider refuses body edits and says why", { tag: '@tesbo.testId("TES-TC-381")' }, async () => {
    const doc = await createDocument({ title: stamp("Jira mirror"), contentText: "mirrored" });
    // Arranged in Postgres: is_read_only is set by the integration sync, which needs a live Jira.
    exec(
      `UPDATE knowledge_documents SET is_read_only = true, source_provider = 'jira' ` +
        `WHERE id = ${literal(doc.id)};`,
    );

    const res = await asOwner.patch(kbUrl(`/documents/${doc.id}`), {
      data: { contentText: "edited by hand" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(400);
    const message = JSON.stringify(await res.json());
    expect(message).toContain("synced from Jira");
    // The message has to name the alternative, because the editor offers no other route.
    expect(message).toContain("comment");
    expect(scalar(`SELECT content_text FROM knowledge_documents WHERE id = ${literal(doc.id)};`)).toBe("mirrored");

    // Moving and deleting a mirror are still allowed — only the body is provider-owned.
    const elsewhere = await createFolder({ name: stamp("Mirror home") });
    expect(
      (
        await asOwner.patch(kbUrl(`/documents/${doc.id}/move`), {
          data: { folderId: elsewhere.id },
          failOnStatusCode: false,
        })
      ).status(),
    ).toBe(200);
  });

  // ─── Knowledge Base v1 (the superseded flat notes surface) ────────────────

  test("KB-A-49 the v1 notes surface stores and reads a note", { tag: '@tesbo.testId("TES-TC-382")' }, async () => {
    const title = stamp("v1 note");
    const created = await asOwner.post(kbUrl(""), {
      data: { title, content: "v1 body" },
      failOnStatusCode: false,
    });
    expect(created.status()).toBe(201);
    const note = await created.json();
    expect(note.title).toBe(title);
    expect(note.itemType).toBe("note");

    const list = await asOwner.get(kbUrl(""), { failOnStatusCode: false });
    expect(list.status()).toBe(200);
    expect((await list.json()).list.map((i: any) => i.id)).toContain(note.id);

    const read = await asOwner.get(kbUrl(`/${note.id}`), { failOnStatusCode: false });
    expect(read.status()).toBe(200);
    expect((await read.json()).content).toBe("v1 body");

    const updated = await asOwner.patch(kbUrl(`/${note.id}`), {
      data: { title: `${title} edited` },
      failOnStatusCode: false,
    });
    expect(updated.status()).toBe(200);
    expect(scalar(`SELECT title FROM knowledge_base_items WHERE id = ${literal(note.id)};`)).toBe(`${title} edited`);

    const deleted = await asOwner.delete(kbUrl(`/${note.id}`), { failOnStatusCode: false });
    expect(deleted.status()).toBe(200);
    expect(scalar(`SELECT COUNT(*) FROM knowledge_base_items WHERE id = ${literal(note.id)};`)).toBe("0");
  });

  test("KB-A-50 the v1 notes list filters by type and search", { tag: '@tesbo.testId("TES-TC-383")' }, async () => {
    const marker = `v1s${Date.now()}`;
    const match = await asOwner.post(kbUrl(""), {
      data: { title: `Note ${marker}`, content: "body" },
      failOnStatusCode: false,
    });
    const matchId = (await match.json()).id;
    await asOwner.post(kbUrl(""), { data: { title: stamp("Other note"), content: "x" }, failOnStatusCode: false });

    try {
      const searched = await (await asOwner.get(kbUrl(`?search=${marker}`))).json();
      expect(searched.list.map((i: any) => i.id)).toEqual([matchId]);

      const byType = await (await asOwner.get(kbUrl("?type=note"))).json();
      expect(byType.list.map((i: any) => i.id)).toContain(matchId);

      const wrongType = await (await asOwner.get(kbUrl("?type=no-such-type"))).json();
      expect(wrongType.list).toEqual([]);
    } finally {
      exec(`DELETE FROM knowledge_base_items WHERE project_id = ${literal(tenant!.mainProjectId)};`);
    }
  });

  test("KB-A-51 the v1 notes surface does not answer a caller with no session", { tag: '@tesbo.testId("TES-TC-384")' }, async () => {
    const created = await asOwner.post(kbUrl(""), {
      data: { title: stamp("v1 guarded"), content: "secret" },
      failOnStatusCode: false,
    });
    const note = await created.json();

    try {
      const attempts: Array<[string, () => Promise<APIResponse>]> = [
        ["GET /knowledge-base", () => anon.get(kbUrl(""), { failOnStatusCode: false })],
        ["POST /knowledge-base", () => anon.post(kbUrl(""), { data: { title: "anon" }, failOnStatusCode: false })],
        ["GET /knowledge-base/:itemId", () => anon.get(kbUrl(`/${note.id}`), { failOnStatusCode: false })],
        [
          "PATCH /knowledge-base/:itemId",
          () => anon.patch(kbUrl(`/${note.id}`), { data: { title: "anon rewrote this" }, failOnStatusCode: false }),
        ],
        ["DELETE /knowledge-base/:itemId", () => anon.delete(kbUrl(`/${note.id}`), { failOnStatusCode: false })],
      ];
      for (const [what, attempt] of attempts) await expectUnauthenticated(await attempt(), what);

      // And the note is untouched — the refusal has to be before the write, not after it.
      expect(scalar(`SELECT title FROM knowledge_base_items WHERE id = ${literal(note.id)};`)).toBe(
        (await created.json()).title,
      );
    } finally {
      exec(`DELETE FROM knowledge_base_items WHERE id = ${literal(note.id)};`);
    }
  });

  test("KB-A-52 the v1 notes surface does not answer a member of another project", { tag: '@tesbo.testId("TES-TC-385")' }, async () => {
    const created = await asOwner.post(kbUrl(""), {
      data: { title: stamp("v1 scoped"), content: "secret" },
      failOnStatusCode: false,
    });
    const note = await created.json();

    try {
      for (const attempt of [
        asGuest.get(kbUrl(""), { failOnStatusCode: false }),
        asGuest.get(kbUrl(`/${note.id}`), { failOnStatusCode: false }),
        asGuest.patch(kbUrl(`/${note.id}`), { data: { title: "guest rewrote this" }, failOnStatusCode: false }),
        asGuest.delete(kbUrl(`/${note.id}`), { failOnStatusCode: false }),
      ]) {
        const res = await attempt;
        expect(
          [403, 404],
          `the v1 notes surface answered a non-member with ${res.status()}: ${await res.text()}`,
        ).toContain(res.status());
      }
      expect(scalar(`SELECT COUNT(*) FROM knowledge_base_items WHERE id = ${literal(note.id)};`)).toBe("1");
    } finally {
      exec(`DELETE FROM knowledge_base_items WHERE id = ${literal(note.id)};`);
    }
  });

  test("KB-A-53 the v1 upload endpoint reports that it is not implemented rather than pretending to work", { tag: '@tesbo.testId("TES-TC-386")' }, async () => {
    const res = await asOwner.post(kbUrl("/upload"), { data: {}, failOnStatusCode: false });
    // Whatever it answers, it must not claim success — an upload UI wired to a stub that returns 2xx
    // with no row is worse than one that reports the truth.
    if (res.status() < 300) {
      const body = await res.json();
      expect(body.error, "the v1 upload stub answered 2xx with no error field").toBeTruthy();
    } else {
      expect(res.status()).toBeGreaterThanOrEqual(400);
    }
    expect(
      scalar(
        `SELECT COUNT(*) FROM knowledge_base_items WHERE project_id = ${literal(tenant!.mainProjectId)};`,
      ),
    ).toBe("0");
  });

  test("KB-A-54 the v1 per-item file route does not leak another project's item", { tag: '@tesbo.testId("TES-TC-387")' }, async () => {
    const created = await asOwner.post(kbUrl(""), {
      data: { title: stamp("v1 file item"), content: "x" },
      failOnStatusCode: false,
    });
    const note = await created.json();
    try {
      const res = await anon.get(kbUrl(`/${note.id}/file`), { failOnStatusCode: false });
      await expectUnauthenticated(res, "GET /knowledge-base/:itemId/file");
    } finally {
      exec(`DELETE FROM knowledge_base_items WHERE id = ${literal(note.id)};`);
    }
  });
  // ─── The agent-managed memory document ────────────────────────────────────

  /*
   * Basecamp 10212786541 — "Zyra ai Memory > Able to delete AI memory doc from knowledge base".
   *
   * Zyra keeps its project memory in a knowledge document titled exactly "Zyra AI Memory". It is a
   * real document on purpose (pinned into RAG context, and readable so a team can see what Zyra has
   * learned) but it is not a user document: deleting it discards everything Zyra remembers, and a
   * RENAME is worse than a delete — rememberZyraMemory and zyraMemoryText both find it BY TITLE, so a
   * renamed document is silently abandoned and a second, empty memory starts beside it.
   *
   * "[Knowledge Base] Zyra Memory Should Not Support Unrestricted Direct Editing" then closed the
   * body too: Zyra reads it back as context on every response, so free-form edits (and version
   * restores, document-type/status flips) are refused, and owners/managers correct or remove one
   * entry at a time through /memory-entries/:entryId. The title is also reserved — a hand-made
   * document under it would be picked up as Zyra's memory (most recently updated wins).
   *
   * The memory is therefore seeded the way rememberZyraMemory writes it (`## <ISO>\n<note>` text,
   * escaped <pre> html, is_ai_generated) — the API can no longer create one under that title.
   */
  const ZYRA_MEMORY_TITLE = "Zyra AI Memory";
  const MEMORY_ISO_NEW = "2026-10-05T12:21:14.614Z";
  const MEMORY_ISO_OLD = "2026-10-05T12:20:05.524Z";
  const MEMORY_NOTE_NEW = "- QAB-242 was re-run and produced 26 testcase drafts.";
  const MEMORY_NOTE_OLD = "- QAB-243 produced 24 testcase drafts using 1 Linear ticket.";
  const MEMORY_TEXT = `## ${MEMORY_ISO_NEW}\n${MEMORY_NOTE_NEW}\n\n## ${MEMORY_ISO_OLD}\n${MEMORY_NOTE_OLD}`;

  function zyraPreHtml(text: string): string {
    return `<pre>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}</pre>`;
  }

  /** Writes Zyra's memory as rememberZyraMemory does. `createdBy` defaults to the owner. */
  function seedZyraMemory(options: { text?: string; folderId?: string; createdBy?: string } = {}): string {
    const text = options.text ?? MEMORY_TEXT;
    const createdBy = options.createdBy ?? tenant!.owner.userId;
    exec(
      "INSERT INTO knowledge_documents (organization_id, project_id, folder_id, title, content_text, content_html, " +
        "document_type, status, is_ai_generated, created_by, updated_by) VALUES (" +
        `${literal(tenant!.organizationId)}, ${literal(tenant!.mainProjectId)}, ${literal(options.folderId ?? rootFolderId)}, ` +
        `${literal(ZYRA_MEMORY_TITLE)}, ${literal(text)}, ${literal(zyraPreHtml(text))}, 'general', 'published', true, ` +
        `${literal(createdBy)}, ${literal(createdBy)});`,
    );
    return scalar(
      `SELECT id FROM knowledge_documents WHERE project_id = ${literal(tenant!.mainProjectId)} AND title = ${literal(ZYRA_MEMORY_TITLE)} ` +
        "AND is_deleted = false ORDER BY created_at DESC LIMIT 1;",
    );
  }

  function memoryText(id: string): string {
    return scalar(`SELECT coalesce(content_text, '') FROM knowledge_documents WHERE id = ${literal(id)};`);
  }

  function versionCount(id: string): number {
    return Number(scalar(`SELECT count(*) FROM knowledge_document_versions WHERE document_id = ${literal(id)};`));
  }

  function dropDocuments(...ids: string[]): void {
    const list = ids.filter(Boolean).map((id) => literal(id)).join(", ");
    if (!list) return;
    exec(`DELETE FROM knowledge_document_versions WHERE document_id IN (${list});`);
    exec(`DELETE FROM knowledge_documents WHERE id IN (${list});`);
  }

  function entryUrl(documentId: string, entryId: string, projectId?: string): string {
    return kbUrl(`/documents/${documentId}/memory-entries/${encodeURIComponent(entryId)}`, projectId);
  }

  test("KB-A-55 the Zyra memory document cannot be deleted or renamed", { tag: '@tesbo.testId("TES-TC-931")' }, async () => {
    const memoryId = seedZyraMemory();
    try {
      const deleted = await asOwner.delete(kbUrl(`/documents/${memoryId}`), { failOnStatusCode: false });
      expect(
        deleted.status(),
        `deleting Zyra's memory answered ${deleted.status()}: ${await deleted.text()}`,
      ).toBeGreaterThanOrEqual(400);
      expect(isDeleted("knowledge_documents", memoryId), "Zyra's memory was deleted").toBe(false);
      // The refusal points at what can be done instead, not at a setting that doesn't exist.
      expect(await deleted.text()).toMatch(/remove individual entries/i);

      const renamed = await asOwner.patch(kbUrl(`/documents/${memoryId}`), {
        data: { title: "Team notes" },
        failOnStatusCode: false,
      });
      expect(
        renamed.status(),
        `renaming Zyra's memory answered ${renamed.status()}: ${await renamed.text()}`,
      ).toBeGreaterThanOrEqual(400);
      expect(
        scalar(`SELECT title FROM knowledge_documents WHERE id = ${literal(memoryId)};`),
        "Zyra's memory was renamed, which detaches it from the agent",
      ).toBe(ZYRA_MEMORY_TITLE);
    } finally {
      // The guard is the point of the test, so the row is removed directly rather than through the API.
      dropDocuments(memoryId);
    }
  });

  test("KB-A-56 its body can't be edited directly — content, type, status and version restores are refused; ordinary documents still edit and delete", { tag: '@tesbo.testId("TES-TC-932")' }, async () => {
    const memoryId = seedZyraMemory();
    const ordinary = await createDocument({ title: stamp("Ordinary doc") });
    try {
      for (const data of [
        { contentText: "Injected context" },
        { contentHtml: "<p>Injected context</p>" },
        { contentJson: { type: "doc", content: [] } },
        { documentType: "ai_memory" },
        { status: "draft" },
        // The same title alongside a content change is still a content change.
        { title: ZYRA_MEMORY_TITLE, contentText: "Injected context" },
      ]) {
        for (const [who, api] of [["owner", asOwner], ["manager", asManager]] as const) {
          const res = await api.patch(kbUrl(`/documents/${memoryId}`), { data, failOnStatusCode: false });
          expect(res.status(), `${who} PATCH ${JSON.stringify(data)} answered ${res.status()}: ${await res.text()}`).toBe(400);
          expect(await res.text()).toMatch(/can't be edited directly/i);
        }
      }
      expect(memoryText(memoryId), "a refused edit still changed Zyra's memory").toBe(MEMORY_TEXT);
      expect(scalar(`SELECT document_type || '/' || status FROM knowledge_documents WHERE id = ${literal(memoryId)};`)).toBe("general/published");

      // A version restore rewrites the whole body, so it is refused too.
      exec(
        "INSERT INTO knowledge_document_versions (document_id, version_number, title, content_text, created_by) VALUES (" +
          `${literal(memoryId)}, 1, ${literal(ZYRA_MEMORY_TITLE)}, 'Older injected body', ${literal(tenant!.owner.userId)});`,
      );
      const versionId = scalar(`SELECT id FROM knowledge_document_versions WHERE document_id = ${literal(memoryId)} LIMIT 1;`);
      const restored = await asOwner.post(kbUrl(`/documents/${memoryId}/restore-version`), {
        data: { versionId },
        failOnStatusCode: false,
      });
      expect(restored.status(), `restoring a version answered ${restored.status()}: ${await restored.text()}`).toBe(400);
      expect(memoryText(memoryId)).toBe(MEMORY_TEXT);

      // Ordinary documents are untouched by any of this.
      const edited = await asOwner.patch(kbUrl(`/documents/${ordinary.id}`), {
        data: { contentText: "Edited body", contentHtml: "<p>Edited body</p>" },
        failOnStatusCode: false,
      });
      expect(edited.status(), `editing an ordinary doc — ${await edited.text()}`).toBe(200);
      expect(memoryText(ordinary.id)).toBe("Edited body");
      const deleted = await asOwner.delete(kbUrl(`/documents/${ordinary.id}`), { failOnStatusCode: false });
      expect(deleted.status(), `deleting an ordinary doc — ${await deleted.text()}`).toBeLessThan(400);
      expect(isDeleted("knowledge_documents", ordinary.id)).toBe(true);
    } finally {
      dropDocuments(memoryId, ordinary.id);
    }
  });

  test("KB-A-57 deleting the folder it sits in does not take the memory document with it", { tag: '@tesbo.testId("TES-TC-933")' }, async () => {
    /*
     * The folder cascade soft-deletes every document under the folder in one statement, which was a
     * way around the per-document guard: delete the AI memory folder, lose the memory. It is now
     * excluded from the cascade AND re-homed to the root, because a surviving document pointing at a
     * deleted folder would appear in no listing — kept but invisible is worse than a clear refusal.
     */
    const folder = await createFolder({ name: stamp("AI memory folder") });
    const memoryId = seedZyraMemory({ folderId: folder.id });
    const sibling = await createDocument({ title: stamp("Sibling doc"), folderId: folder.id });
    try {
      const res = await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
      expect(res.status(), `deleting the folder — ${await res.text()}`).toBeLessThan(400);

      // The sibling goes, as it always did — the cascade still works.
      expect(isDeleted("knowledge_documents", sibling.id), "the cascade stopped working").toBe(true);
      // The memory survives, and is reachable rather than orphaned under a deleted folder.
      expect(isDeleted("knowledge_documents", memoryId), "Zyra's memory died with its folder").toBe(false);
      const parent = scalar(
        `SELECT coalesce(f.is_root::text, 'no-folder') FROM knowledge_documents d ` +
          `LEFT JOIN knowledge_folders f ON f.id = d.folder_id WHERE d.id = ${literal(memoryId)};`,
      );
      // "true", not "t": the query casts with `is_root::text`, and boolean::text renders as
      // true/false. "t" is only psql's display form for an *uncast* boolean column.
      expect(parent, "Zyra's memory was left pointing at a deleted folder").toBe("true");

      // And Zyra can still find it, which is the whole point: it is looked up by title.
      const listed = await asOwner.get(kbUrl("/documents"), { failOnStatusCode: false });
      expect(listed.status()).toBe(200);
      expect(
        (await listed.json()).some((d: { id: string }) => d.id === memoryId),
        "Zyra's memory survived but is no longer listed anywhere",
      ).toBe(true);
    } finally {
      dropDocuments(memoryId, sibling.id);
      exec(`DELETE FROM knowledge_folders WHERE id = ${literal(folder.id)};`);
    }
  });

  test("KB-A-63 the Zyra memory title is reserved: no new document and no rename can take it", async () => {
    const countTitled = () =>
      Number(
        scalar(
          `SELECT count(*) FROM knowledge_documents WHERE project_id = ${literal(tenant!.mainProjectId)} AND title = ${literal(ZYRA_MEMORY_TITLE)};`,
        ),
      );
    const before = countTitled();
    const ordinary = await createDocument({ title: stamp("Rename me") });
    try {
      for (const title of [ZYRA_MEMORY_TITLE, `  ${ZYRA_MEMORY_TITLE}  `]) {
        for (const [who, api] of [["owner", asOwner], ["qa", asQa]] as const) {
          const created = await api.post(kbUrl("/documents"), {
            data: { title, folderId: rootFolderId, contentText: "Hijack" },
            failOnStatusCode: false,
          });
          expect(created.status(), `${who} creating ${JSON.stringify(title)} answered ${created.status()}: ${await created.text()}`).toBe(400);
          expect(await created.text()).toMatch(/reserved/i);
        }
        const renamed = await asOwner.patch(kbUrl(`/documents/${ordinary.id}`), { data: { title }, failOnStatusCode: false });
        expect(renamed.status(), `renaming to ${JSON.stringify(title)} answered ${renamed.status()}: ${await renamed.text()}`).toBe(400);
      }
      expect(countTitled(), "a document was created or renamed into Zyra's memory title").toBe(before);
      // Titles that merely mention it are still ordinary titles.
      const similar = await asOwner.patch(kbUrl(`/documents/${ordinary.id}`), {
        data: { title: `${ZYRA_MEMORY_TITLE} notes` },
        failOnStatusCode: false,
      });
      expect(similar.status(), await similar.text()).toBe(200);
    } finally {
      dropDocuments(ordinary.id);
    }
  });

  test("KB-A-64 the document detail flags Zyra's memory and returns its entries newest first; ordinary documents are not flagged", async () => {
    const memoryId = seedZyraMemory();
    const ordinary = await createDocument({ title: stamp("Plain doc"), contentText: `## ${MEMORY_ISO_NEW}\nnot a memory` });
    try {
      const memory = await (await asQa.get(kbUrl(`/documents/${memoryId}`))).json();
      expect(memory.isManagedByZyra).toBe(true);
      expect(memory.zyraMemory).toEqual({
        unstructured: "",
        entries: [
          { id: MEMORY_ISO_NEW, note: MEMORY_NOTE_NEW },
          { id: MEMORY_ISO_OLD, note: MEMORY_NOTE_OLD },
        ],
      });

      const plain = await (await asOwner.get(kbUrl(`/documents/${ordinary.id}`))).json();
      expect(plain.isManagedByZyra).toBe(false);
      expect(plain.zyraMemory).toBeUndefined();
    } finally {
      dropDocuments(memoryId, ordinary.id);
    }
  });

  test("KB-A-65 an owner corrects one entry: its note changes, its timestamp and the other entry don't, and the change is versioned", async () => {
    const memoryId = seedZyraMemory();
    try {
      const corrected = "- QAB-242 produced 26 drafts (corrected).";
      const res = await asOwner.patch(entryUrl(memoryId, MEMORY_ISO_NEW), { data: { note: `  ${corrected}\n` }, failOnStatusCode: false });
      expect(res.status(), await res.text()).toBe(200);
      const body = await res.json();
      expect(body.zyraMemory.entries).toEqual([
        { id: MEMORY_ISO_NEW, note: corrected },
        { id: MEMORY_ISO_OLD, note: MEMORY_NOTE_OLD },
      ]);

      // Stored exactly the way rememberZyraMemory writes, so Zyra and Change History read it unchanged.
      const expectedText = `## ${MEMORY_ISO_NEW}\n${corrected}\n\n## ${MEMORY_ISO_OLD}\n${MEMORY_NOTE_OLD}`;
      expect(memoryText(memoryId)).toBe(expectedText);
      expect(scalar(`SELECT content_html FROM knowledge_documents WHERE id = ${literal(memoryId)};`)).toBe(zyraPreHtml(expectedText));
      expect(scalar(`SELECT (content_json IS NULL)::text FROM knowledge_documents WHERE id = ${literal(memoryId)};`)).toBe("true");
      // The previous body is kept as a version, attributed to whoever made the correction.
      expect(versionCount(memoryId)).toBe(1);
      expect(scalar(`SELECT content_text FROM knowledge_document_versions WHERE document_id = ${literal(memoryId)};`)).toBe(MEMORY_TEXT);
      expect(scalar(`SELECT created_by FROM knowledge_document_versions WHERE document_id = ${literal(memoryId)};`)).toBe(tenant!.owner.userId);

      // Re-submitting the same correction is harmless: the content stays the same.
      const again = await asOwner.patch(entryUrl(memoryId, MEMORY_ISO_NEW), { data: { note: corrected }, failOnStatusCode: false });
      expect(again.status()).toBe(200);
      expect(memoryText(memoryId)).toBe(expectedText);
    } finally {
      dropDocuments(memoryId);
    }
  });

  test("KB-A-66 a manager removes entries one at a time; removing the last leaves an empty memory, not a deleted document", async () => {
    const memoryId = seedZyraMemory();
    try {
      const first = await asManager.delete(entryUrl(memoryId, MEMORY_ISO_OLD), { failOnStatusCode: false });
      expect(first.status(), await first.text()).toBe(200);
      expect((await first.json()).zyraMemory.entries).toEqual([{ id: MEMORY_ISO_NEW, note: MEMORY_NOTE_NEW }]);
      expect(memoryText(memoryId)).toBe(`## ${MEMORY_ISO_NEW}\n${MEMORY_NOTE_NEW}`);

      // Removing it twice: the second is a 404, not a silent success or a 500.
      const twice = await asManager.delete(entryUrl(memoryId, MEMORY_ISO_OLD), { failOnStatusCode: false });
      expect(twice.status()).toBe(404);

      const last = await asManager.delete(entryUrl(memoryId, MEMORY_ISO_NEW), { failOnStatusCode: false });
      expect(last.status(), await last.text()).toBe(200);
      expect((await last.json()).zyraMemory).toEqual({ unstructured: "", entries: [] });
      expect(memoryText(memoryId)).toBe("");
      expect(isDeleted("knowledge_documents", memoryId), "emptying the memory deleted the document").toBe(false);
      expect(versionCount(memoryId)).toBe(2);
    } finally {
      dropDocuments(memoryId);
    }
  });

  test("KB-A-67 a QA engineer — even the one who created the memory — and a non-member can't change entries", async () => {
    // created_by is whoever triggered Zyra's first run; that must not grant control of the memory.
    const memoryId = seedZyraMemory({ createdBy: tenant!.qa.userId });
    try {
      for (const [who, api] of [["qa (creator)", asQa], ["guest (non-member)", asGuest]] as const) {
        const edit = await api.patch(entryUrl(memoryId, MEMORY_ISO_NEW), { data: { note: "Injected" }, failOnStatusCode: false });
        const remove = await api.delete(entryUrl(memoryId, MEMORY_ISO_NEW), { failOnStatusCode: false });
        for (const [action, res] of [["edit", edit], ["remove", remove]] as const) {
          if (who.startsWith("qa")) expect(res.status(), `${who} ${action}: ${await res.text()}`).toBe(403);
          else expect([403, 404], `${who} ${action} answered ${res.status()}: ${await res.text()}`).toContain(res.status());
        }
      }
      // QA can still read it.
      const read = await asQa.get(kbUrl(`/documents/${memoryId}`), { failOnStatusCode: false });
      expect(read.status()).toBe(200);
      expect(memoryText(memoryId)).toBe(MEMORY_TEXT);
      expect(versionCount(memoryId)).toBe(0);
    } finally {
      dropDocuments(memoryId);
    }
  });

  test("KB-A-68 entry endpoints need a session and stay inside their own project", async () => {
    const memoryId = seedZyraMemory();
    try {
      await expectUnauthenticated(
        await anon.patch(entryUrl(memoryId, MEMORY_ISO_NEW), { data: { note: "x" }, failOnStatusCode: false }),
        "PATCH memory entry",
      );
      await expectUnauthenticated(await anon.delete(entryUrl(memoryId, MEMORY_ISO_NEW), { failOnStatusCode: false }), "DELETE memory entry");

      // The owner belongs to the second project too, but this document doesn't.
      const crossProject = await asOwner.delete(entryUrl(memoryId, MEMORY_ISO_NEW, tenant!.secondProjectId), { failOnStatusCode: false });
      expect(crossProject.status(), await crossProject.text()).toBe(404);
      expect(memoryText(memoryId)).toBe(MEMORY_TEXT);
    } finally {
      dropDocuments(memoryId);
    }
  });

  test("KB-A-69 invalid corrections are refused with a 4xx and change nothing", async () => {
    const memoryId = seedZyraMemory();
    const ordinary = await createDocument({ title: stamp("Not memory"), contentText: `## ${MEMORY_ISO_NEW}\nbody` });
    try {
      const patch = (data: Record<string, unknown>, entry = MEMORY_ISO_NEW) =>
        asOwner.patch(entryUrl(memoryId, entry), { data, failOnStatusCode: false });
      const cases: Array<[string, () => Promise<APIResponse>, number]> = [
        ["empty note", () => patch({ note: "" }), 400],
        ["whitespace note", () => patch({ note: "  \n\t " }), 400],
        ["missing note", () => patch({}), 400],
        ["non-string note", () => patch({ note: 42 }), 400],
        ["over-long note", () => patch({ note: "x".repeat(2500) }), 400],
        ["note smuggling a second entry", () => patch({ note: "ok\n## 2026-10-09T00:00:00.000Z\nfake" }), 400],
        ["unknown entry", () => patch({ note: "x" }, "2020-01-01T00:00:00.000Z"), 404],
        ["garbage entry id", () => asOwner.delete(entryUrl(memoryId, "not-a-timestamp"), { failOnStatusCode: false }), 404],
        ["no unstructured text to remove", () => asOwner.delete(entryUrl(memoryId, "unstructured"), { failOnStatusCode: false }), 404],
        ["ordinary document", () => asOwner.delete(entryUrl(ordinary.id, MEMORY_ISO_NEW), { failOnStatusCode: false }), 400],
        ["malformed document id", () => asOwner.delete(entryUrl("not-a-uuid", MEMORY_ISO_NEW), { failOnStatusCode: false }), 404],
      ];
      for (const [what, attempt, status] of cases) {
        const res = await attempt();
        expect(res.status(), `${what} answered ${res.status()}: ${await res.text()}`).toBe(status);
      }
      expect(memoryText(memoryId)).toBe(MEMORY_TEXT);
      expect(memoryText(ordinary.id)).toBe(`## ${MEMORY_ISO_NEW}\nbody`);
      expect(versionCount(memoryId)).toBe(0);

      // The boundary: the longest accepted note is the stamped-entry cap minus its own heading.
      const max = 2500 - `## ${MEMORY_ISO_NEW}\n`.length;
      const atMax = await patch({ note: "y".repeat(max) });
      expect(atMax.status(), await atMax.text()).toBe(200);
    } finally {
      dropDocuments(memoryId, ordinary.id);
    }
  });

  test("KB-A-70 text above the first entry, left by an old direct edit, is exposed as 'unstructured' and can be corrected or removed", async () => {
    const text = `Hand-typed line from before the lock\n\n${MEMORY_TEXT}`;
    const memoryId = seedZyraMemory({ text });
    try {
      const detail = await (await asOwner.get(kbUrl(`/documents/${memoryId}`))).json();
      expect(detail.zyraMemory.unstructured).toBe("Hand-typed line from before the lock");
      expect(detail.zyraMemory.entries).toHaveLength(2);

      const edited = await asOwner.patch(entryUrl(memoryId, "unstructured"), { data: { note: "Corrected preamble" }, failOnStatusCode: false });
      expect(edited.status(), await edited.text()).toBe(200);
      expect(memoryText(memoryId)).toBe(`Corrected preamble\n\n${MEMORY_TEXT}`);

      const removed = await asOwner.delete(entryUrl(memoryId, "unstructured"), { failOnStatusCode: false });
      expect(removed.status(), await removed.text()).toBe(200);
      expect(memoryText(memoryId)).toBe(MEMORY_TEXT);
    } finally {
      dropDocuments(memoryId);
    }
  });

  test("KB-A-71 two removals of different entries at once both land — neither overwrites the other", async () => {
    const memoryId = seedZyraMemory();
    try {
      const [a, b] = await Promise.all([
        asOwner.delete(entryUrl(memoryId, MEMORY_ISO_NEW), { failOnStatusCode: false }),
        asManager.delete(entryUrl(memoryId, MEMORY_ISO_OLD), { failOnStatusCode: false }),
      ]);
      expect([a.status(), b.status()]).toEqual([200, 200]);
      expect(memoryText(memoryId), "one concurrent removal was lost").toBe("");
      expect(versionCount(memoryId)).toBe(2);
    } finally {
      dropDocuments(memoryId);
    }
  });

  // ─── Folder name length, and what a folder reports as its size ────────────

  test("KB-A-58 an over-long folder name is refused with a 400, never a 500", { tag: '@tesbo.testId("TES-TC-934")' }, async () => {
    /*
     * Basecamp 10199204536 — "[Knowledge Base → Folders] Internal Server Error occurs when renaming a
     * folder with a long name". `knowledge_folders.name` is VARCHAR(255) and neither create nor rename
     * bounded the input, so a longer name reached Postgres, raised 22001
     * (string_data_right_truncation), and — no handler catching that code — answered 500.
     *
     * The enforced limit is the product cap, KB_FOLDER_NAME_MAX_LENGTH = 50, not the column width:
     * folder names render in narrow tree/breadcrumb UI, and the frontend refuses at the same 50 via
     * lib/validation.ts. The boundary asserted here moved from 255 to 50 with that cap — the 500 this
     * ticket reported is still pinned by the 256-character case below, which now has to be a 400 for
     * the product reason before it can ever reach the column.
     *
     * Both paths are asserted: rename is what was reported, create had the identical gap.
     */
    const folder = await createFolder({ name: stamp("Rename target") });
    const overCap = "L".repeat(51);
    const overColumn = "L".repeat(256);
    try {
      const renamed = await asOwner.patch(kbUrl(`/folders/${folder.id}`), {
        data: { name: overCap },
        failOnStatusCode: false,
      });
      expect(
        renamed.status(),
        `renaming to a 51-character name answered ${renamed.status()}: ${await renamed.text()}`,
      ).toBe(400);
      // The message has to name the limit, or the user cannot tell what to shorten it to.
      expect(await renamed.text()).toMatch(/at most 50 characters/i);
      // And nothing was written.
      expect(scalar(`SELECT name FROM knowledge_folders WHERE id = ${literal(folder.id)};`)).not.toBe(overCap);

      // The original repro — longer than the column itself — must still be a 400, never a 500.
      const renamedLong = await asOwner.patch(kbUrl(`/folders/${folder.id}`), {
        data: { name: overColumn },
        failOnStatusCode: false,
      });
      expect(
        renamedLong.status(),
        `renaming to a 256-character name answered ${renamedLong.status()}: ${await renamedLong.text()}`,
      ).toBe(400);
      expect(scalar(`SELECT name FROM knowledge_folders WHERE id = ${literal(folder.id)};`)).not.toBe(overColumn);

      const created = await asOwner.post(kbUrl("/folders"), {
        data: { name: overCap, parentFolderId: rootFolderId },
        failOnStatusCode: false,
      });
      expect(created.status(), `creating a 51-character name answered ${created.status()}`).toBe(400);

      // The boundary itself is accepted — 50 is a legal name, so the guard must be off-by-none.
      const atLimit = "A".repeat(50);
      const ok = await asOwner.patch(kbUrl(`/folders/${folder.id}`), {
        data: { name: atLimit },
        failOnStatusCode: false,
      });
      expect(ok.status(), `a 50-character name was refused — ${await ok.text()}`).toBeLessThan(400);
      expect(scalar(`SELECT name FROM knowledge_folders WHERE id = ${literal(folder.id)};`)).toBe(atLimit);
    } finally {
      exec(`DELETE FROM knowledge_folders WHERE id = ${literal(folder.id)};`);
    }
  });

  test("KB-A-59 a folder reports the size and document count of everything beneath it", { tag: '@tesbo.testId("TES-TC-935")' }, async () => {
    /*
     * Basecamp 10199231000 — "Folder size is not displayed in Knowledge Base even when documents are
     * present". The folders branch of listKnowledgeFolderItems was a bare `SELECT kf.*`, so a folder row
     * carried no size at all and the table rendered "—" for every one.
     *
     * Recursive on purpose: a total that stopped at direct children would under-report any folder whose
     * content sits in a subfolder, which is the normal shape once a KB is organised. Documents are text
     * rows with no file behind them, so they are counted rather than folded into the byte figure.
     */
    const parent = await createFolder({ name: stamp("Sized parent") });
    const child = await createFolder({ name: stamp("Sized child"), parentFolderId: parent.id });
    const docs = [
      await createDocument({ title: stamp("Direct doc"), folderId: parent.id, contentText: "x".repeat(120) }),
      await createDocument({ title: stamp("Nested doc"), folderId: child.id, contentText: "y".repeat(80) }),
    ];
    try {
      const listed = await asOwner.get(kbUrl(`/folders/${rootFolderId}/items`), { failOnStatusCode: false });
      expect(listed.status(), `listing the root — ${await listed.text()}`).toBe(200);
      const row = (await listed.json()).items.find((i: { id: string }) => i.id === parent.id);
      expect(row, "the parent folder is not in the root listing").toBeTruthy();

      // Both documents counted, including the one nested a level down.
      expect(
        row.documentCount,
        "the folder does not report the documents beneath it — the Size column stays blank",
      ).toBe(2);
      // No files were uploaded, so the byte total is 0 rather than absent.
      expect(row.fileBytes, "fileBytes is missing from the folder row").toBe(0);
      expect(row.fileCount).toBe(0);

      // A document reports its own text length, so a docs-only folder is not blank either.
      const inParent = await asOwner.get(kbUrl(`/folders/${parent.id}/items`), { failOnStatusCode: false });
      const docRow = (await inParent.json()).items.find((i: { id: string }) => i.id === docs[0].id);
      expect(docRow.fileSize, "a document reports no size").toBe(120);
    } finally {
      exec(`DELETE FROM knowledge_documents WHERE id IN (${docs.map((d) => literal(d.id)).join(", ")});`);
      exec(`DELETE FROM knowledge_folders WHERE id IN (${literal(child.id)}, ${literal(parent.id)});`);
    }
  });
});
