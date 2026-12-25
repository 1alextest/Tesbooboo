import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { AuthenticatedRequest } from "../common/request.types";
import type { DatabaseService } from "../database/database.service";
import type { LegacyService } from "../legacy/legacy.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import { McpService } from "./mcp.service";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const USER = "tesbo-member";
const CLIENT = "https://chatgpt.com/oauth/client.json";
const FINGERPRINT = "a".repeat(64);
const validClient = {
  kind: "oauth_client", oauthClientId: CLIENT, clientName: "Approved QA reader",
  scopes: ["read"], allowedTools: ["list_testcases"], expiresAt: null
};
const settings = (revision = 3, enabled = true, clients: unknown[] = [validClient]) =>
  ({ externalMcpAccess: { enabled, revision, clients } });
const req = (changes: Record<string, unknown> = {}) =>
  ({ userId: USER, apiToken: null, oauthAccess: null, headers: {}, ...changes }) as unknown as AuthenticatedRequest;

function fixture() {
  const requireProjectAccess = jest.fn().mockResolvedValue({ organization_id: "org-ci" });
  const binding = {
    grant_fingerprint: FINGERPRINT, client_id: CLIENT,
    resource: "https://tesbo.example/api/projects/" + PROJECT + "/mcp",
    approval_revision: 3, created_at: new Date("2026-11-20T10:00:00Z"),
    revoked_at: null as Date | null, membership_current: true, settings: settings(),
    organization_id: "org-ci"
  };
  const query = jest.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes("SELECT b.grant_fingerprint")) return { rows: [binding] };
    if (sql.includes("SELECT p.organization_id")) return { rows: [{ organization_id: "org-ci" }] };
    if (sql.includes("SELECT client_id,revoked_at")) return { rows: [binding] };
    if (sql.includes("SET revoked_at")) {
      binding.revoked_at = new Date("2026-11-21T10:00:00Z");
      return { rows: [{ grant_fingerprint: FINGERPRINT }] };
    }
    if (sql.includes("INSERT INTO audit_logs")) return { rows: [{}] };
    throw Error("Unexpected SQL in consent test");
  });
  const transaction = jest.fn(async (callback: (client: { query: typeof query }) => Promise<unknown>) =>
    callback({ query }));
  const svc = new McpService(
    { requireProjectAccess } as unknown as LegacyService,
    { query, transaction } as unknown as DatabaseService,
    { assertProjectWritable: jest.fn() } as unknown as PlanLimitsService
  );
  return { svc, binding, query, transaction, requireProjectAccess };
}

describe("human-owned OAuth consent evidence and self-revocation", () => {
  it("shows only the human's own consent with bounded, non-live status", async () => {
    const f = fixture();
    const result = await f.svc.listMyOAuthConsents(req(), PROJECT);
    expect(result).toEqual({
      consents: [{
        id: FINGERPRINT, clientId: CLIENT, clientName: "Approved QA reader",
        resource: f.binding.resource, status: "consent_current",
        currentAllowedTools: ["list_testcases"],
        createdAt: "2026-11-20T10:00:00.000Z", revokedAt: null
      }], truncated: false, nextCursor: null
    });
    expect(f.requireProjectAccess).toHaveBeenCalledWith(USER, PROJECT);
    expect(f.query.mock.calls[0][1]).toEqual([PROJECT, USER, false, null, null]);
    expect(f.query.mock.calls[0][0]).toContain("b.account_id=$2");
    expect(f.query.mock.calls[0][0]).toContain("JOIN project_members pm ON pm.project_id=b.project_id AND pm.user_id::text=b.account_id");
    expect(f.query.mock.calls[0][0]).toContain("JOIN organization_members om ON om.organization_id=p.organization_id AND om.user_id::text=b.account_id");
    expect(f.query.mock.calls[0][0]).not.toContain("LEFT JOIN");
    expect(f.query.mock.calls[0][0]).toContain("pm.id=b.project_membership_id AND om.id=b.organization_membership_id");
    expect(JSON.stringify(result)).not.toContain("access_token");
    expect(JSON.stringify(result)).not.toContain("refresh_token");
  });

  it("does not claim current consent after expiry, project disablement, revocation, or policy revision", async () => {
    for (const change of [
      { settings: settings(4) },
      { settings: settings(3, false) },
      { settings: settings(3, true, []) },
      { membership_current: false },
      { revoked_at: new Date("2026-11-21T10:00:00Z") }
    ]) {
      const f = fixture();
      Object.assign(f.binding, change);
      const result = await f.svc.listMyOAuthConsents(req(), PROJECT);
      expect(result.consents[0].status).toBe(change.revoked_at ? "revoked" : "reconsent_required");
    }
  });

  it("returns no consent evidence when membership is lost after preflight", async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce({ rows: [] });
    expect(await f.svc.listMyOAuthConsents(req(), PROJECT)).toEqual({ consents: [], truncated: false, nextCursor: null });
    expect(f.requireProjectAccess).toHaveBeenCalledWith(USER, PROJECT);
    expect(f.query).toHaveBeenCalledTimes(1);
  });

  it("refuses bearer credentials and anonymous callers before reading any identity", async () => {
    for (const candidate of [
      req({ userId: null }),
      req({ apiToken: { tokenId: "test" } }),
      req({ oauthAccess: { kind: "oauth_access" } }),
      req({ headers: { authorization: "Bearer token" } })
    ]) {
      const f = fixture();
      await expect(f.svc.listMyOAuthConsents(candidate, PROJECT)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(f.svc.revokeMyOAuthConsent(candidate, PROJECT, FINGERPRINT))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(f.query).not.toHaveBeenCalled();
      expect(f.transaction).not.toHaveBeenCalled();
    }
  });

  it("refuses removed membership and never reads or revokes another account's binding", async () => {
    const f = fixture();
    f.requireProjectAccess.mockRejectedValueOnce(new ForbiddenException());
    await expect(f.svc.listMyOAuthConsents(req(), PROJECT)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.query).not.toHaveBeenCalled();
    f.query.mockImplementationOnce(async () => ({ rows: [{ organization_id: "org-ci" }] }));
    f.query.mockImplementationOnce(async () => ({ rows: [] }));
    await expect(f.svc.revokeMyOAuthConsent(req(), PROJECT, FINGERPRINT))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(f.query.mock.calls.at(-1)?.[1]).toEqual([PROJECT, USER, FINGERPRINT]);
  });

  it("revokes only the authenticated human's binding and writes attributable audit in one transaction", async () => {
    const f = fixture();
    const result = await f.svc.revokeMyOAuthConsent(req(), PROJECT, FINGERPRINT);
    expect(result).toEqual({ id: FINGERPRINT, status: "revoked", replayed: false });
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.binding.revoked_at).toBeInstanceOf(Date);
    expect(f.query.mock.calls.map(c => c[0])).toEqual([
      expect.stringContaining("FOR SHARE OF p,pm,om"),
      expect.stringContaining("FOR UPDATE OF b"),
      expect.stringContaining("SET revoked_at"),
      expect.stringContaining("INSERT INTO audit_logs")
    ]);
    expect(f.query.mock.calls[0][1]).toEqual([PROJECT, USER]);
    expect(f.query.mock.calls[1][1]).toEqual([PROJECT, USER, FINGERPRINT]);
    expect(f.query.mock.calls[3][1]?.[0]).toBe(PROJECT);
    expect(f.query.mock.calls[3][1]?.[1]).toBe(USER);
    expect(f.query.mock.calls[3][1]?.[2]).toBe(FINGERPRINT);
    const replay = await f.svc.revokeMyOAuthConsent(req(), PROJECT, FINGERPRINT);
    expect(replay).toEqual({ id: FINGERPRINT, status: "revoked", replayed: true });
    expect(f.query.mock.calls.filter(c => c[0].includes("INSERT INTO audit_logs"))).toHaveLength(1);
  });

  it("refuses malformed IDs before opening a mutation and propagates audit failures", async () => {
    const f = fixture();
    await expect(f.svc.revokeMyOAuthConsent(req(), PROJECT, "main")).rejects.toBeInstanceOf(NotFoundException);
    expect(f.transaction).not.toHaveBeenCalled();
    f.query.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT p.organization_id")) return { rows: [{ organization_id: "org-ci" }] };
      if (sql.includes("SELECT client_id,revoked_at")) return { rows: [f.binding] };
      if (sql.includes("SET revoked_at")) return { rows: [{}] };
      throw new Error("audit write failed");
    });
    await expect(f.svc.revokeMyOAuthConsent(req(), PROJECT, FINGERPRINT))
      .rejects.toThrow("audit write failed");
  });

  it("reports truncated history rather than silently presenting fifty rows as all consent history", async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce({ rows: Array.from({ length: 51 }, () => ({ ...f.binding })) });
    const result = await f.svc.listMyOAuthConsents(req(), PROJECT);
    expect(result.consents).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBe("history:" + FINGERPRINT);
  });

  it("scopes anchor and page separately and retains sub-millisecond timestamp precision", async () => {
    const f = fixture();
    const stamp = "2026-11-20 10:00:00.123456+00";
    f.query.mockResolvedValueOnce({ rows: [{ created_at: stamp, grant_fingerprint: FINGERPRINT }] });
    await f.svc.listMyOAuthConsents(req(), PROJECT, "actionable", "actionable:" + FINGERPRINT);
    expect(f.query.mock.calls[0][1]).toEqual([PROJECT, USER, FINGERPRINT]);
    expect(f.query.mock.calls[0][0]).toContain("b.account_id=$2");
    expect(f.query.mock.calls[1][1]).toEqual([PROJECT, USER, true, stamp, FINGERPRINT]);
    expect(f.query.mock.calls[1][0]).toContain("(b.created_at,b.grant_fingerprint) <");
  });

  it("rejects cursor boundary and coercion decoys before any database lookup", async () => {
    const prefix = "history:" + FINGERPRINT;
    const throwingObject = { toString() { throw Error("must not coerce query input"); } };
    for (const cursor of [prefix + "\n", prefix + "\r", prefix + "\u2028", prefix + " ",
      " " + prefix, prefix + "a", prefix.slice(0, -1), prefix.toUpperCase(),
      "history:" + FINGERPRINT.toUpperCase(), false, 42, new String(prefix), throwingObject]) {
      const f = fixture();
      await expect(f.svc.listMyOAuthConsents(req(), PROJECT, "history", cursor))
        .rejects.toMatchObject({ status: 400 });
      expect(f.query).not.toHaveBeenCalled();
    }
  });

  it("rejects malformed, cross-view and unknown cursors", async () => {
    for (const [view, cursor] of [["other", undefined], [["history", "actionable"], undefined],
      [["history"], undefined], [{ mode: "history" }, undefined], [null, undefined],
      ["actionable", "history:" + FINGERPRINT], ["history", ""],
      ["history", ["history:" + FINGERPRINT]], ["history", ["history:" + FINGERPRINT, "history:" + FINGERPRINT]],
      ["history", { cursor: "history:" + FINGERPRINT }], ["history", null], ["history", "history:bad"]]) {
      const f = fixture();
      await expect(f.svc.listMyOAuthConsents(req(), PROJECT, view, cursor)).rejects.toMatchObject({ status: 400 });
      expect(f.query).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.query.mockResolvedValueOnce({ rows: [] });
    await expect(f.svc.listMyOAuthConsents(req(), PROJECT, "history", "history:" + FINGERPRINT))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(f.query).toHaveBeenCalledTimes(1);
  });
});
