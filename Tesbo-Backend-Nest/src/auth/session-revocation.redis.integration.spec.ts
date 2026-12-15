/*
 * Native Redis protocol qualification for session revocation. Canonical session rows are controlled
 * in memory; this is not PostgreSQL/HTTP/login qualification. Reuse the disposable smoke Redis
 * service, never REDIS_URL. Every token/user is synthetic and independently generated.
 */
import { createHash, randomUUID } from "node:crypto";
import Redis from "ioredis";
import type { AppConfigService } from "../config/app-config.service";
import type { DatabaseService } from "../database/database.service";
import type { EmailService } from "./email.service";
import type { WelcomeEmailService } from "../welcome-email/welcome-email.service";
import { SessionCacheService } from "../cache/session-cache.service";
import { OtpService } from "./otp.service";
import { AuthMiddleware } from "./auth.middleware";
import type { ApiTokenService } from "./api-token.service";
import type { AuthenticatedRequest } from "../common/request.types";
import type { Response } from "express";

const url = process.env.SESSION_CACHE_TEST_REDIS_URL;
const suite = url ? describe : describe.skip;
const hash = (token: string) => createHash("sha256").update(token, "utf8").digest("base64url");
const key = (token: string) => "session:" + hash(token);
const index = (uid: string) => "user-sessions:" + uid;
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
};
type Session = { user_id: string; expires_at: string };

suite("session revocation (real disposable Redis, controlled canonical rows)", () => {
  let first: Redis;
  let second: Redis;
  const owned = new Set<string>();

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.protocol !== "redis:" || !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
        (parsed.port || "6379") !== "6379" || !["", "/", "/0"].includes(parsed.pathname) ||
        parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("Refusing session test: explicit disposable unauthenticated loopback Redis on port 6379 required");
    }
    const options = { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false,
      retryStrategy: () => null, connectTimeout: 2000, commandTimeout: 2000 };
    first = new Redis(url!, options);
    second = new Redis(url!, options);
    for (const client of [first, second]) client.on("error", () => undefined);
    await Promise.all([first.connect(), second.connect()]);
    expect(await first.ping()).toBe("PONG");
    expect(await second.ping()).toBe("PONG");
    expect(await first.call("CLIENT", "ID")).not.toBe(await second.call("CLIENT", "ID"));
  });

  afterEach(async () => {
    try { if (owned.size && first?.status === "ready") await first.del(...owned); }
    finally { owned.clear(); }
  });
  afterAll(() => { first?.disconnect(); second?.disconnect(); });

  function fixture(enabled: boolean) {
    const uid = randomUUID(), otherUid = randomUUID();
    const token = randomUUID(), sibling = randomUUID(), other = randomUUID();
    for (const k of [key(token), key(sibling), key(other), index(uid), index(otherUid)]) owned.add(k);
    const expiry = new Date(Date.now() + 120_000).toISOString();
    const rows = new Map<string, Session>([
      [hash(token), { user_id: uid, expires_at: expiry }],
      [hash(sibling), { user_id: uid, expires_at: expiry }],
      [hash(other), { user_id: otherUid, expires_at: expiry }]
    ]);
    const captured = gate(), release = gate();
    let hold = false;
    const query = jest.fn(async (sql: string, args: unknown[]) => {
      const value = String(args[0]);
      if (sql === "SELECT user_id, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > now()") {
        const row = rows.get(value);
        const snapshot = row && Date.parse(row.expires_at) > Date.now() ? { ...row } : undefined;
        if (hold && value === hash(token)) {
          hold = false;
          captured.open();
          await release.promise;
        }
        return { rows: snapshot ? [snapshot] : [] };
      }
      if (sql === "DELETE FROM sessions WHERE token_hash = $1") rows.delete(value);
      else if (sql === "DELETE FROM sessions WHERE user_id = $1") {
        for (const [k, row] of rows) if (row.user_id === value) rows.delete(k);
      } else throw new Error("Unexpected SQL in controlled session fixture");
      return { rows: [] };
    });
    const config = { sessionCacheEnabled: enabled } as AppConfigService;
    const db = { query } as unknown as DatabaseService;
    const worker = (client: Redis) => new OtpService(db, config, {} as EmailService,
      new SessionCacheService(client, config), {} as WelcomeEmailService);
    return { uid, otherUid, token, sibling, other, rows, query, captured, release,
      holdNextRead: () => { hold = true; }, reader: worker(first), revoker: worker(second) };
  }

  it.each(["single", "bulk"] as const)("revokes a warm session without affecting unrelated authority: %s", async mode => {
    const f = fixture(true);
    expect(await f.reader.resolveSession(f.token)).toBe(f.uid);
    expect(await f.reader.resolveSession(f.sibling)).toBe(f.uid);
    expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
    expect(await second.get(key(f.token))).toBe(f.uid); // genuine positive cache prerequisite
    expect(await second.smembers(index(f.uid))).toEqual(expect.arrayContaining([hash(f.token), hash(f.sibling)]));
    if (mode === "single") await f.revoker.invalidateSession(f.token);
    else await f.revoker.invalidateAllSessions(f.uid);
    expect(f.rows.has(hash(f.token))).toBe(false);
    expect(await f.reader.resolveSession(f.token)).toBeNull();
    expect(await f.reader.resolveSession(f.sibling)).toBe(mode === "single" ? f.uid : null);
    expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
  });

  it.each([
    { mode: "single", enabled: true }, { mode: "bulk", enabled: true },
    { mode: "single", enabled: false }, { mode: "bulk", enabled: false },
    { mode: "none", enabled: true }
  ] as const)("fresh resolution after held canonical read: $mode, cache=$enabled", async ({ mode, enabled }) => {
    const f = fixture(enabled);
    expect(await f.reader.resolveSession(f.sibling)).toBe(f.uid);
    expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
    expect(await second.get(key(f.token))).toBeNull();
    f.holdNextRead();
    const held = f.reader.resolveSession(f.token);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        f.captured.promise,
        held.then(() => { throw new Error("Resolution settled before the canonical-read gate"); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Canonical-read gate not reached")), 3000); })
      ]);
      expect(f.rows.get(hash(f.token))?.user_id).toBe(f.uid);
      if (mode === "single") await f.revoker.invalidateSession(f.token);
      else if (mode === "bulk") await f.revoker.invalidateAllSessions(f.uid);
      expect(f.rows.has(hash(f.token))).toBe(mode === "none");
      f.release.open();
      await held; // do not grade the pre-revocation request as a fresh request
      expect(await f.revoker.resolveSession(f.token)).toBe(mode === "none" ? f.uid : null);
      expect(await f.revoker.resolveSession(f.sibling)).toBe(mode === "bulk" ? null : f.uid);
      expect(await f.revoker.resolveSession(f.other)).toBe(f.otherUid);
    } finally {
      if (timer) clearTimeout(timer);
      f.release.open();
      await held.catch(() => undefined);
    }
  }, 12000);

  it("denies a fresh resolution when a delayed Redis fill crosses canonical expiry", async () => {
    const f = fixture(true);
    const expiry = new Date(Date.now() + 2500);
    f.rows.get(hash(f.token))!.expires_at = expiry.toISOString();
    expect(await f.revoker.resolveSession(f.other)).toBe(f.otherUid);
    expect(await second.get(key(f.token))).toBeNull();
    let heldExecs = 0;
    // Use the actual Redis transaction. Only its dispatch is held, so the
    // service computes its cache lifetime before the wait. No global clock
    // or other Redis client is modified.
    const delayed = {
      multi: () => {
        const tx = first.multi();
        const exec = tx.exec.bind(tx);
        Object.defineProperty(tx, "exec", {
          value: async () => {
            expect(Date.now()).toBeLessThan(expiry.getTime());
            heldExecs++;
            await new Promise<void>(resolve =>
              setTimeout(resolve, Math.max(0, expiry.getTime() - Date.now() + 25)));
            expect(Date.now()).toBeGreaterThanOrEqual(expiry.getTime());
            return exec();
          }
        });
        return tx;
      }
    } as unknown as Redis;
    const cache = new SessionCacheService(delayed, { sessionCacheEnabled: true } as AppConfigService);
    // The row is currently eligible. This is a cache producer, not a fresh
    // request after expiry; only the independent subsequent resolution is graded.
    expect(Date.now()).toBeLessThan(expiry.getTime());
    await cache.setValid(hash(f.token), f.uid, expiry);
    expect(heldExecs).toBe(1);
    expect(f.rows.get(hash(f.token))?.expires_at).toBe(expiry.toISOString());
    expect(Date.now()).toBeGreaterThanOrEqual(expiry.getTime());
    expect(await f.revoker.resolveSession(f.token)).toBeNull();
    expect(await f.revoker.resolveSession(f.other)).toBe(f.otherUid);
  }, 12000);

  // Compose the real credential middleware with the real Redis service.
  // Canonical session rows and database unavailability remain controlled.
  function browserRequest(f: ReturnType<typeof fixture>, token = f.token) {
    const config = { sessionCookieName: "tesbo_session" } satisfies Pick<AppConfigService, "sessionCookieName">;
    const api = { authenticate: jest.fn().mockResolvedValue(null) };
    const middleware = new AuthMiddleware(config as AppConfigService, f.reader, api as unknown as ApiTokenService);
    const req = { headers: {}, cookies: { [config.sessionCookieName]: token }, userId: "untrusted-ambient" } as unknown as AuthenticatedRequest;
    const next = jest.fn();
    return { req, next, api, run: () => middleware.use(req, {} as Response, next) };
  }

  it("does not advance a warm-cookie request when canonical session verification is unavailable", async () => {
    const f = fixture(true);
    expect(await f.reader.resolveSession(f.token)).toBe(f.uid);
    expect(await second.get(key(f.token))).toBe(f.uid);
    const request = browserRequest(f);
    const outage = new Error("synthetic canonical query unavailable");
    f.query.mockClear();
    f.query.mockRejectedValueOnce(outage);
    await expect(request.run()).rejects.toBe(outage);
    expect(request.req.userId).toBeNull();
    expect(request.req.apiToken).toBeNull();
    expect(request.req.oauthAccess).toBeNull();
    expect(request.next).not.toHaveBeenCalled();
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.query).toHaveBeenCalledWith(
      "SELECT user_id, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > now()", [hash(f.token)]);
    const recovered = browserRequest(f);
    await recovered.run();
    expect(recovered.req.userId).toBe(f.uid);
    expect(recovered.next).toHaveBeenCalledTimes(1);
  });

  it("does not attach a mismatched cached identity to a browser request", async () => {
    const f = fixture(true);
    await second.set(key(f.token), f.otherUid, "EX", 60);
    expect(await second.get(key(f.token))).toBe(f.otherUid);
    expect(f.rows.get(hash(f.token))?.user_id).toBe(f.uid);
    const request = browserRequest(f);
    await request.run();
    expect(request.req.userId).toBe(f.uid);
    expect(request.req.apiToken).toBeNull();
    expect(request.req.oauthAccess).toBeNull();
    expect(request.next).toHaveBeenCalledTimes(1);
    expect(f.query).toHaveBeenCalledWith(
      "SELECT user_id, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > now()", [hash(f.token)]);
    expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
  });

  it.each(["valid", "revoked", "unavailable"] as const)(
    "uses canonical authority after a real Redis GET error: %s", async state => {
      const f = fixture(true);
      await second.lpush(key(f.token), "synthetic wrong-type value");
      expect(await second.type(key(f.token))).toBe("list");
      await expect(second.get(key(f.token))).rejects.toThrow(/WRONGTYPE/);
      if (state === "revoked") f.rows.delete(hash(f.token));
      const outage = new Error("synthetic canonical query unavailable");
      if (state === "unavailable") f.query.mockRejectedValueOnce(outage);
      const request = browserRequest(f);
      if (state === "unavailable") {
        await expect(request.run()).rejects.toBe(outage);
        expect(request.next).not.toHaveBeenCalled();
      } else {
        await request.run();
        expect(request.next).toHaveBeenCalledTimes(1);
      }
      expect(request.req.userId).toBe(state === "valid" ? f.uid : null);
      expect(request.req.apiToken).toBeNull();
      expect(request.req.oauthAccess).toBeNull();
      expect(f.query).toHaveBeenCalledTimes(1);
      expect(f.query).toHaveBeenCalledWith(
        "SELECT user_id, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > now()", [hash(f.token)]);
      expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
    });

  it("does not admit stale authority when a real SADD command error prevents indexing", async () => {
    const f = fixture(true);
    // Establish an actual runtime WRONGTYPE result, not a fabricated EXEC rejection.
    await second.set(index(f.uid), "synthetic wrong-type index", "EX", 120);
    expect(await second.type(index(f.uid))).toBe("string");
    const probe = await second.multi().sadd(index(f.uid), hash(f.token)).exec();
    expect(probe?.[0]?.[0]?.message).toMatch(/WRONGTYPE/);
    expect(await f.reader.resolveSession(f.token)).toBe(f.uid);
    expect(await f.reader.resolveSession(f.other)).toBe(f.otherUid);
    // Simulate removal of the corrupt index before the revocation walk.
    await second.del(index(f.uid));
    expect(await second.type(index(f.uid))).toBe("none");
    await f.revoker.invalidateAllSessions(f.uid);
    expect(f.rows.has(hash(f.token))).toBe(false);
    expect(await f.revoker.resolveSession(f.token)).toBeNull();
    expect(await f.revoker.resolveSession(f.other)).toBe(f.otherUid);
  });
});
