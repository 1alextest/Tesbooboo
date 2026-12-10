import { GraphChangeReviewDelivery } from "./graph-change-review.delivery";

const USER = "00000000-0000-4000-8000-000000000001";
const PROJECT = "abcdef00-0000-4000-8000-000000000002";
const REVIEW = "27";
const ORG = "00000000-0000-4000-8000-000000000004";
const ids = [USER, "00000000-0000-4000-8000-000000000003"];

function fixture(options: { delivered?: string[]; confirmationFails?: boolean; missing?: boolean; tokenScopes?: string | null } = {}) {
  const writes: unknown[][] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM graph_capture_history")) {
      return { rows: options.missing ? [] : [{ id: REVIEW, project_id: PROJECT, organization_id: ORG, recipient_ids: ids }] };
    }
    if (sql.includes("INSERT INTO notifications")) {
      writes.push(params);
      return { rows: [{ id: "inserted" }] };
    }
    if (sql.includes("FROM notifications")) {
      if (options.confirmationFails) throw new Error("Database unavailable after capture commit");
      return { rows: (options.delivered ?? ids).map((user_id) => ({ user_id })) };
    }
    throw new Error("Unexpected query");
  });
  const client = { query: jest.fn(async (sql: string, params: unknown[] = []) => {
    if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(sql)) return { rows: [] };
    if (sql.includes("FROM api_tokens t")) return { rows: options.tokenScopes == null ? [] : [{ scopes: options.tokenScopes }] };
    return query(sql, params);
  }) };
  const transaction = jest.fn(async (fn: (c: typeof client) => Promise<unknown>) => fn(client));
  const legacy = {
    requireProjectAccess: jest.fn().mockResolvedValue({ id: PROJECT }),
    requireCurrentProjectAuthority: jest.fn().mockResolvedValue({ id: PROJECT })
  };
  const svc = new GraphChangeReviewDelivery({ query, transaction } as never, legacy as never);
  return { svc, query, writes, legacy, client, transaction };
}

describe("committed native QA notification delivery", () => {
  it("uses a project-member and committed-receipt lookup with per-user idempotent dedupe", async () => {
    const { svc, query, writes } = fixture();
    expect(await svc.deliverForUser(USER, PROJECT, REVIEW)).toEqual({
      status: "delivered", recipientCount: 2, pendingCount: 0
    });
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toBe("qa_change_review");
    expect(writes[0][3]).toBe("zyra_change_review");
    expect(writes[0][4]).toBe(PROJECT);
    expect(writes[0][5]).toBe(`qa_change_review:${PROJECT}:${REVIEW}`);
    // Native writer filters current membership again at INSERT time.
    expect(writes[0]).toContain(ORG);
    expect(writes[0]).toContain(PROJECT);
    expect(writes[0]).toContainEqual(["qa_engineer", "manager", "owner"]);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("h.review_receipt_json IS NOT NULL");
    expect(sql).toContain("h.review_receipt_json->'projectId'=to_jsonb(h.project_id::text)");
    expect(sql).toContain("project_members");
    expect(sql).toContain("organization_members");
  });

  it("refuses stale explicit retry authority inside the transaction before any receipt read or write", async () => {
    const { svc, query, legacy, client, transaction } = fixture();
    legacy.requireCurrentProjectAuthority.mockRejectedValueOnce({ status: 403 });
    await expect(svc.deliverForUser(USER, PROJECT, REVIEW)).rejects.toMatchObject({ status: 403 });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(legacy.requireCurrentProjectAuthority).toHaveBeenCalledWith(client, PROJECT, USER);
    expect(query).not.toHaveBeenCalled();
    expect(await svc.recoverCommittedForSystem(PROJECT, REVIEW)).toEqual({
      status: "delivered", recipientCount: 2, pendingCount: 0
    });
    expect(legacy.requireCurrentProjectAuthority).toHaveBeenCalledTimes(1);
  });

  it.each([null, "read"])("refuses missing or non-write current credential (%p) before receipt read or write", async (tokenScopes) => {
    const { svc, query, legacy, client } = fixture({ tokenScopes });
    const tokenId = "00000000-0000-4000-8000-000000000099";
    await expect(svc.deliverForUser(USER, PROJECT, REVIEW, tokenId)).rejects.toMatchObject({ status: 403 });
    expect(legacy.requireCurrentProjectAuthority).toHaveBeenCalledWith(client, PROJECT, USER);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("FOR SHARE OF t"), [tokenId, PROJECT, USER]);
    expect(query).not.toHaveBeenCalled();
  });

  it("holds the current write credential in the same transaction as delivery", async () => {
    const { svc, client, legacy, writes } = fixture({ tokenScopes: "read,write" });
    const tokenId = "00000000-0000-4000-8000-000000000099";
    expect(await svc.deliverForUser(USER, PROJECT, REVIEW, tokenId)).toMatchObject({ status: "delivered" });
    expect(legacy.requireCurrentProjectAuthority).toHaveBeenCalledWith(client, PROJECT, USER);
    expect(client.query.mock.calls[0]).toEqual([expect.stringContaining("FOR SHARE OF t"), [tokenId, PROJECT, USER]]);
    expect(writes).toHaveLength(1);
  });

  it("uses the same native notification identity for authorized UUID aliases and system recovery", async () => {
    const { svc, query, writes } = fixture();
    const alias = PROJECT.toUpperCase();
    expect(alias).not.toBe(PROJECT);
    const first = await svc.deliverForUser(USER, alias, REVIEW);
    expect(first).toEqual({ status: "delivered", recipientCount: 2, pendingCount: 0 });
    expect(await svc.deliverForUser(USER, PROJECT, REVIEW)).toEqual(first);
    expect(await svc.recoverCommittedForSystem(alias, REVIEW)).toEqual(first);
    expect(writes).toHaveLength(3);
    expect(writes[0]).toEqual(writes[1]);
    expect(writes[2]).toEqual(writes[1]);
    expect(writes[0][4]).toBe(PROJECT);
    expect(writes[0][5]).toBe(`qa_change_review:${PROJECT}:${REVIEW}`);
    expect(query.mock.calls[0][0]).toContain("a.id::text AS project_id");
    const confirmations = query.mock.calls.filter(([sql]) => sql.includes("FROM notifications"));
    expect(confirmations.map(([, params]) => params)).toEqual(
      Array.from({ length: 3 }, () => [ids, `qa_change_review:${PROJECT}:${REVIEW}`]));
  });

  it("system recovery retries only a committed receipt without fabricating human membership", async () => {
    const { svc, query, transaction, legacy } = fixture();
    expect(await svc.recoverCommittedForSystem(PROJECT, REVIEW)).toEqual({
      status: "delivered", recipientCount: 2, pendingCount: 0
    });
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("h.review_receipt_json IS NOT NULL");
    expect(sql).toContain("h.review_receipt_json->'projectId'=to_jsonb(h.project_id::text)");
    expect(sql).not.toContain("caller.user_id=$2::uuid");
    expect(query.mock.calls[0][1]).toEqual([PROJECT, null, REVIEW]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(sql).toContain("FOR SHARE OF p");
    expect(legacy.requireCurrentProjectAuthority).not.toHaveBeenCalled();
  });

  it("system recovery refuses an invalid or missing receipt", async () => {
    const { svc } = fixture({ missing: true });
    await expect(svc.recoverCommittedForSystem(PROJECT, "not-an-id")).rejects.toMatchObject({ status: 404 });
    await expect(svc.recoverCommittedForSystem(PROJECT, REVIEW)).rejects.toMatchObject({ status: 404 });
  });

  it("reports only missing recipients as pending instead of asserting delivery", async () => {
    const { svc } = fixture({ delivered: [USER] });
    expect(await svc.deliverForUser(USER, PROJECT, REVIEW)).toEqual({
      status: "pending", recipientCount: 2, pendingCount: 1
    });
  });

  it("reports pending when notification confirmation fails after the capture commit", async () => {
    const { svc } = fixture({ confirmationFails: true });
    expect(await svc.deliverForUser(USER, PROJECT, REVIEW)).toEqual({
      status: "pending", recipientCount: 2, pendingCount: 2
    });
  });

  it("refuses arbitrary history identifiers, absent committed receipts and missing callers", async () => {
    const { svc, query } = fixture({ missing: true });
    await expect(svc.deliverForUser(USER, PROJECT, "1 OR TRUE")).rejects.toMatchObject({ status: 404 });
    await expect(svc.deliverForUser(USER, PROJECT, "999999999999999999999")).rejects.toMatchObject({ status: 404 });
    await expect(svc.deliverForUser(USER, PROJECT, REVIEW)).rejects.toMatchObject({ status: 404 });
    await expect(svc.deliverForUser(null, PROJECT, REVIEW)).rejects.toMatchObject({ status: 403 });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
