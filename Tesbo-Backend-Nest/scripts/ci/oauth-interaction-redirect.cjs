"use strict";

// Exercise Tesbo's compiled issuer mount and the locked provider. A fresh synthetic
// browser request checks the first redirect. The disposable PostgreSQL job also drives
// both forms and reads a QA record with the issued token. Neither contacts external URLs.
const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync, randomBytes, randomUUID } = require("node:crypto");
const { Module } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const request = require("supertest");
const { McpOAuthServer } = require("../../dist/auth/mcp-oauth-server");
const { decryptSecret } = require("../../dist/common/crypto.util");

const origin = "https://tesbo.example";
const clientId = "https://client.example/qa";
const redirect = "https://client.example/complete";

function configureIssuer() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  Object.assign(process.env, {
    TESBO_MCP_OAUTH_ENABLED: "true",
    TESBO_MCP_OAUTH_CIMD_ENABLED: "false",
    TESBO_MCP_OAUTH_ISSUER: origin + "/oauth",
    TESBO_MCP_OAUTH_RESOURCE_ORIGIN: origin,
    TESBO_MCP_OAUTH_PRIVATE_JWKS: JSON.stringify({ keys: [
      { ...privateKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "fixture" }
    ] }),
    TESBO_MCP_OAUTH_COOKIE_KEYS_JSON: JSON.stringify([randomBytes(32), randomBytes(32)].map(k => k.toString("base64url"))),
    TESBO_MCP_OAUTH_REGISTERED_CLIENTS: JSON.stringify([{ client_id: clientId, redirect_uris: [redirect] }])
  });
  process.env.SECRETS_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
}

function authorization(resource, state, verifier) {
  return { client_id: clientId, redirect_uri: redirect, response_type: "code",
    scope: "openid mcp:read", resource, state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function main() {
  configureIssuer();
  const project = randomUUID();
  let interaction;
  const db = {
    async query(sql, args) {
      if (sql.startsWith("SELECT settings FROM projects")) {
        assert.equal(args[0], project);
        return { rows: [{ settings: { externalMcpAccess: { enabled: true, revision: 1, clients: [
          { kind: "oauth_client", oauthClientId: clientId, clientName: "Fixture reader",
            scopes: ["read"], allowedTools: null, expiresAt: null }
        ] } } }] };
      }
      if (sql.startsWith("INSERT INTO mcp_oauth_provider_artifacts")) {
        assert.ok(["Interaction", "Session"].includes(args[0]), "Unexpected provider model at login");
        if (args[0] === "Interaction") interaction = JSON.parse(decryptSecret(args[2]));
        return { rows: [{ id_fingerprint: args[1] }] };
      }
      throw new Error("Unexpected database operation during initial OAuth redirect");
    }
  };
  class RedirectFixture {}
  Module({})(RedirectFixture);
  const app = await NestFactory.create(RedirectFixture, { logger: false });
  try {
    const issuer = new McpOAuthServer(db);
    await issuer.mount(app);
    await app.init();
    const verifier = randomBytes(32).toString("base64url");
    const response = await request(app.getHttpServer()).get("/oauth/auth")
      .set("Host", new URL(origin).host).set("X-Forwarded-Proto", "https")
      .query(authorization(issuer.resource(project), randomUUID(), verifier))
      .redirects(0);
    assert.equal(response.status, 303, "A valid authorization request must redirect to login");
    assert.equal(interaction?.prompt?.name, "login");
    assert.ok(typeof interaction.jti === "string" && interaction.jti.length > 0);
    const destination = new URL(response.headers.location, origin);
    assert.equal(destination.origin, origin);
    assert.ok(destination.pathname === "/api/oauth/interactions/" + encodeURIComponent(interaction.jti),
      "Valid authorization request did not reach Tesbo's login and consent route");
    process.stdout.write("Compiled Tesbo issuer redirected the valid PKCE request to its saved login interaction.\n");
  } finally {
    await app.close();
  }
}

// The PostgreSQL job supplies an existing disposable member, project and current owner approval.
async function verifyBrowserConsentRead(db, accountId, projectId) {
  const { Test } = require("@nestjs/testing");
  const { APP_GUARD } = require("@nestjs/core");
  const { json, urlencoded } = require("express");
  const cookieParser = require("cookie-parser");
  const { CookieJar, CookieAccessInfo } = require("cookiejar"); // the jar used by supertest's HTTP client
  const { AuthMiddleware } = require("../../dist/auth/auth.middleware");
  const { ApiTokenRestGuard } = require("../../dist/auth/api-token-rest.guard");
  const { ApiTokenService } = require("../../dist/auth/api-token.service");
  const { OtpService } = require("../../dist/auth/otp.service");
  const { SessionCacheService } = require("../../dist/cache/session-cache.service");
  const { AppConfigService } = require("../../dist/config/app-config.service");
  const { DatabaseService } = require("../../dist/database/database.service");
  const { LegacyService } = require("../../dist/legacy/legacy.service");
  const { McpController } = require("../../dist/mcp/mcp.controller");
  const { McpOAuthInteractionController } = require("../../dist/mcp/mcp-oauth-interaction.controller");
  const { McpService } = require("../../dist/mcp/mcp.service");
  const { ProjectWriteLockGuard } = require("../../dist/plan-limits/project-write-lock.guard");
  const { ProjectLookupService } = require("../../dist/request-cache/project-lookup.service");
  const { PlanLimitsService } = require("../../dist/plan-limits/plan-limits.service");
  const { ForbiddenException } = require("@nestjs/common");
  const { RequestCacheService } = require("../../dist/request-cache/request-cache.service");

  configureIssuer();
  const frontendOrigin = "https://app.tesbo.example";
  process.env.FRONTEND_URL = frontendOrigin;
  process.env.SESSION_CACHE_ENABLED = "false"; // resolve the real, persisted Tesbo session directly
  // A controlled billing boundary, not a real billing fixture. If a request enters
  // the lock path, prove the ordinary write would be denied and record the lookup.
  let billingChecks = 0;
  const lookup = { getProjectBasics: async id => {
    assert.equal(id, projectId);
    return { organizationId: "disposable-locked-workspace", archivedAt: null };
  } };
  const lockedPlan = { assertProjectWritable: async () => {
    billingChecks++;
    throw new ForbiddenException("Disposable billing lock control");
  } };
  const moduleRef = await Test.createTestingModule({
    controllers: [McpOAuthInteractionController, McpController],
    providers: [AppConfigService, AuthMiddleware, OtpService, ApiTokenService, SessionCacheService,
      McpOAuthServer, McpService, LegacyService, RequestCacheService,
      { provide: DatabaseService, useValue: db },
      { provide: ProjectLookupService, useValue: lookup },
      { provide: PlanLimitsService, useValue: lockedPlan },
      { provide: APP_GUARD, useClass: ApiTokenRestGuard },
      { provide: APP_GUARD, useClass: ProjectWriteLockGuard }]
  }).useMocker(() => ({})).compile(); // unused integrations (email, billing, workers) stay disconnected
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  try {
    const issuer = app.get(McpOAuthServer);
    const middleware = app.get(AuthMiddleware);
    app.set("trust proxy", 1);
    app.use(json(), urlencoded({ extended: true }), cookieParser());
    const cache = app.get(RequestCacheService);
    app.use((_req, _res, next) => cache.run(next));
    await issuer.mount(app);
    app.use((req, res, next) => middleware.use(req, res, next).catch(next));
    await app.listen(0, "127.0.0.1");
    const local = request(app.getHttpServer());
    const host = new URL(origin).hostname;
    const resource = issuer.resource(projectId);
    const state = randomUUID();
    const verifier = randomBytes(32).toString("base64url");
    const jar = new CookieJar();

    function localRequest(method, url) {
      assert.equal(url.origin, origin, "Only the test issuer may receive HTTP requests");
      return local[method](url.pathname + url.search).set("Host", host).set("X-Forwarded-Proto", "https").redirects(0);
    }
    async function navigate(method, url, form) {
      const call = localRequest(method, url).accept("html");
      const cookies = jar.getCookies(new CookieAccessInfo(host, url.pathname, true)).toValueString();
      if (cookies) call.set("Cookie", cookies);
      if (form) call.set("Origin", origin).type("form").send(form);
      const response = await call;
      for (const cookie of response.headers["set-cookie"] || []) jar.setCookie(cookie, host, url.pathname);
      return response;
    }
    function destination(response, stage) {
      assert.ok([302, 303].includes(response.status) && response.headers.location,
        stage + " must redirect (HTTP " + response.status + ")");
      return new URL(response.headers.location, origin);
    }

    const start = new URL("/oauth/auth", origin);
    start.search = new URLSearchParams(authorization(resource, state, verifier)).toString();
    let page = destination(await navigate("get", start), "Authorization");
    const signedOut = await navigate("get", page);
    assert.equal(signedOut.status, 303, "A signed-out browser must be sent to Tesbo sign-in");
    const login = destination(signedOut, "Tesbo sign-in");
    const returnPath = login.searchParams.get("redirect");
    assert.ok(login.origin === frontendOrigin && login.pathname === "/login" && !login.hash &&
      login.searchParams.size === 1 && returnPath === page.pathname && page.search === "" &&
      /^\/api\/oauth\/interactions\/[^/]+$/.test(returnPath), "Sign-in must retain exactly the provider-issued interaction path");
    // The frontend sign-in UI has separate browser coverage. Resume with a real saved session.
    const session = await app.get(OtpService).createSession(accountId);
    jar.setCookie(app.get(AppConfigService).sessionCookieName + "=" + session + "; Path=/; HttpOnly; Secure", host, "/");
    page = new URL(returnPath, origin);
    // Use the authoritative disposable fixture facts, not a page-wide substring.
    const context = (await db.query(
      `SELECT p.id AS project_id,p.key AS project_key,p.name AS project_name,
              o.id AS workspace_id,o.name AS workspace_name
         FROM projects p JOIN organizations o ON o.id=p.organization_id
        WHERE p.id=$1`, [projectId])).rows[0];
    assert.ok(context && context.project_name === "Disposable OAuth CI" &&
      context.workspace_name === "OAuth CI" && context.project_key === "OA18",
      "The review must use the dedicated OAuth fixture");
    function reviewField(document, label) {
      const fields = [...document.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g)]
        .filter(match => match[1] === label);
      assert.equal(fields.length, 1, "Exactly one review field: " + label);
      // Compare literal markup from the trusted synthetic fixture; never strip or render unknown HTML.
      return fields[0][2];
    }
    // Discriminating controls: unexpected markup must not be normalized into a pass.
    assert.equal(reviewField('<dt>Client</dt><dd>Disposable reader</dd>', "Client"), "Disposable reader");
    assert.throws(() => assert.equal(
      reviewField('<dt>Client</dt><dd><b>Disposable reader</b></dd>', "Client"), "Disposable reader"),
      { name: "AssertionError" });
    assert.throws(() => reviewField('<dt>Client</dt><dd>a</dd><dt>Client</dt><dd>b</dd>', "Client"),
      { name: "AssertionError" });
    assert.equal(reviewField('<dt>Workspace</dt><dd>OAuth CI <span class="muted">(id)</span></dd>', "Workspace"),
      'OAuth CI <span class="muted">(id)</span>');
    async function reviewForm(label, workspaceName) {
      assert.ok(page.pathname.startsWith("/api/oauth/interactions/"), "Expected Tesbo's review page");
      const response = await navigate("get", page);
      assert.equal(response.status, 200, label + " page");
      assert.ok(response.text.includes(label), "The review must name the requested action");
      assert.equal(reviewField(response.text, "Client"), "Disposable reader");
      assert.equal(reviewField(response.text, "Client ID"), clientId);
      assert.equal(reviewField(response.text, "Callback origin"), new URL(redirect).origin);
      assert.equal(reviewField(response.text, "Workspace"),
        workspaceName + ' <span class="muted">(' + context.workspace_id + ')</span>');
      assert.equal(reviewField(response.text, "Project"),
        context.project_name + ' <span class="muted">(' + context.project_key + " · " + context.project_id + ')</span>');
      const action = /<form method="post" action="([^"]+)"/.exec(response.text)?.[1];
      const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(response.text)?.[1];
      const review = /name="review" value="([a-f0-9]{64})"/.exec(response.text)?.[1];
      assert.ok(action === page.pathname && csrf && review, "Expected the session-bound approval form");
      return { action, csrf, review };
    }
    async function approve(form) {
      return navigate("post", new URL(form.action, page),
        { action: "approve", csrf: form.csrf, review: form.review });
    }
    async function bindingCount() {
      return (await db.query(
        "SELECT count(*)::int AS count FROM mcp_oauth_grant_approval_bindings WHERE project_id=$1 AND account_id=$2",
        [projectId, accountId])).rows[0].count;
    }
    for (const label of ["Continue as this Tesbo user", "Authorize read-only access"]) {
      const form = await reviewForm(label, context.workspace_name);
      let accepted;
      if (label === "Authorize read-only access") {
        // Only the existing disposable CI job may execute this controlled mutation.
        const dbTarget = new URL(process.env.DATABASE_URL || "");
        assert.equal(process.env.GITHUB_ACTIONS, "true");
        assert.ok(["localhost", "127.0.0.1"].includes(dbTarget.hostname) &&
          dbTarget.pathname === "/tesbo_ci" && !dbTarget.search,
          "Refuse workspace mutation outside the disposable CI database");
        const renamed = "OAuth CI renamed " + randomUUID();
        const before = await bindingCount();
        const changed = await db.query("UPDATE organizations SET name=$1 WHERE id=$2 AND name=$3",
          [renamed, context.workspace_id, context.workspace_name]);
        assert.equal(changed.rowCount, 1, "Rename only the identified disposable workspace");
        try {
          const stale = await approve(form);
          assert.equal(stale.status, 403, "A previously reviewed workspace name cannot authorize after it changes");
          assert.match(stale.text, /review context changed/i, "Refusal must be caused by stale review, not setup");
          assert.equal(await bindingCount(), before, "Stale review must not create an OAuth grant binding");
          const fresh = await reviewForm(label, renamed);
          assert.notEqual(fresh.review, form.review, "The review fingerprint must reflect the current workspace");
          accepted = await approve(fresh);
          assert.ok([302, 303].includes(accepted.status), "A fresh affirmative review must succeed");
          assert.equal(await bindingCount(), before + 1, "Only the fresh review may create a binding");
        } finally {
          const restored = await db.query("UPDATE organizations SET name=$1 WHERE id=$2 AND name=$3",
            [context.workspace_name, context.workspace_id, renamed]);
          assert.equal(restored.rowCount, 1, "Restore the disposable workspace name");
        }
      } else {
        accepted = await approve(form);
      }
      const resume = destination(accepted, label);
      page = destination(await navigate("get", resume), "Resume after " + label);
    }
    process.stdout.write("Verified exact consent fields and rejected stale workspace review before fresh approval.\n");
    assert.ok(page.origin + page.pathname === redirect, "Expected registered callback after consent");
    assert.ok(page.searchParams.get("state") === state && page.searchParams.get("code"), "Expected matching state and code");
    const exchange = await localRequest("post", new URL("/oauth/token", origin)).type("form").send({
      grant_type: "authorization_code", client_id: clientId, redirect_uri: redirect,
      code: page.searchParams.get("code"), code_verifier: verifier, resource
    });
    assert.equal(exchange.status, 200, "The browser-issued code and original verifier must exchange successfully");
    assert.ok(exchange.body.token_type?.toLowerCase() === "bearer" && exchange.body.access_token, "Expected a bearer token");

    const title = "Reviewed OAuth fixture " + randomUUID();
    const fixture = await db.query("INSERT INTO testcases(project_id,external_id,title) VALUES ($1,'OA18-1',$2) RETURNING id",
      [projectId, title]);
    const version = "2026-07-28";
    const readWithIssuedBearer = () => localRequest("post", new URL(resource))
      .set("Authorization", "Bearer " + exchange.body.access_token)
      .set("MCP-Protocol-Version", version).set("Mcp-Method", "tools/call").set("Mcp-Name", "list_testcases")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_testcases", arguments: { search: title },
        _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } } });
    const read = await readWithIssuedBearer();
    assert.equal(read.status, 200, "The issued bearer must authorize the project read without a session cookie");
    assert.equal(read.body.result?.resultType, "complete");
    const data = JSON.parse(read.body.result.content[0].text);
    assert.ok(data.rows.length === 1 && data.rows[0].id === fixture.rows[0].id && data.rows[0].title === title,
      "The read must return the QA case persisted for this project");
    process.stdout.write("Verified the sign-in return path. A persisted session resumed it, approved both forms, exchanged its PKCE code and read the matching disposable QA case.\n");
    // Exercise the actual human control-plane HTTP routes with the same session
    // and the actual issued bearer, not a synthetic grant or a known DB fingerprint.
    const historyUrl = new URL("/api/projects/" + projectId + "/mcp-oauth-consents", origin);
    const policyBefore = (await db.query("SELECT settings FROM projects WHERE id=$1", [projectId])).rows[0].settings;
    const history = await navigate("get", historyUrl);
    assert.equal(history.status, 200, "The human can discover the consent they just authorized");
    const matches = history.body.consents.filter(row => row.clientId === clientId && row.status === "consent_current");
    assert.equal(matches.length, 1, "Exactly one current consent for the fixture client");
    const consent = matches[0];
    assert.ok(/^[a-f0-9]{64}$/.test(consent.id), "History returns an opaque consent reference");
    assert.equal(consent.resource, resource);
    assert.ok(!JSON.stringify(history.body).includes(exchange.body.access_token),
      "Consent history must not disclose the issued bearer");
    const revokeUrl = new URL(historyUrl.pathname + "/" + encodeURIComponent(consent.id), origin);
    const auditCount = async () => (await db.query(
      "SELECT count(*)::int AS count FROM audit_logs WHERE project_id=$1 AND actor_id=$2 AND entity_id=$3 AND action='mcp_oauth_user_consent_revoked'",
      [projectId, accountId, consent.id])).rows[0].count;
    assert.equal(await auditCount(), 0);
    const guard = new ProjectWriteLockGuard(lookup, lockedPlan);
    const guardContext = (method, path) => ({ switchToHttp: () => ({ getRequest: () => ({ method, path }) }) });
    for (const [method, path] of [
      ["POST", revokeUrl.pathname], ["DELETE", revokeUrl.pathname + "/nested"],
      ["DELETE", "/api/projects/" + projectId + "/testcases/example"]
    ]) {
      await assert.rejects(guard.canActivate(guardContext(method, path)), /Disposable billing lock control/);
    }
    assert.equal(billingChecks, 3, "Adjacent writes must retain billing enforcement");
    billingChecks = 0;
    const deniedHistory = await localRequest("get", historyUrl).set("Authorization", "Bearer " + exchange.body.access_token);
    assert.equal(deniedHistory.status, 403, "An OAuth bearer cannot read human consent history");
    const deniedRevoke = await localRequest("delete", revokeUrl).set("Authorization", "Bearer " + exchange.body.access_token);
    assert.equal(deniedRevoke.status, 403, "An OAuth bearer cannot revoke human consent");
    // Even a real session cookie cannot promote a bearer request into a human mutation.
    const sessionCookies = jar.getCookies(new CookieAccessInfo(host, revokeUrl.pathname, true)).toValueString();
    assert.ok(sessionCookies, "The real session remains available");
    const mixedRevoke = await localRequest("delete", revokeUrl).set("Cookie", sessionCookies)
      .set("Authorization", "Bearer " + exchange.body.access_token);
    assert.equal(mixedRevoke.status, 403, "A browser cookie must not override machine identity");
    const anonymous = await localRequest("delete", revokeUrl);
    assert.equal(anonymous.status, 403, "Anonymous consent revocation must reach the human-only boundary, status " + anonymous.status);
    assert.equal(anonymous.body.error, "OAuth consents require a human Tesbo browser session");
    // The disposable database guard above has already executed. Challenge the
    // human control plane with two independently authorized identities/scopes,
    // rather than accepting a generic authentication or membership refusal.
    const otherAccountId = (await db.query(
      "INSERT INTO users(email,name) VALUES ($1,'Other disposable OAuth member') RETURNING id",
      [`oauth-${randomUUID()}@tesbo.invalid`])).rows[0].id;
    assert.notEqual(otherAccountId, accountId);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES ($1,$2,'member')",
      [context.workspace_id, otherAccountId]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'qa_engineer')",
      [projectId, otherAccountId]);
    const otherSession = await app.get(OtpService).createSession(otherAccountId);
    const otherCookie = app.get(AppConfigService).sessionCookieName + "=" + otherSession;
    const otherHistory = await localRequest("get", historyUrl).set("Cookie", otherCookie);
    assert.equal(otherHistory.status, 200, "The other account must have real project access");
    assert.deepEqual(otherHistory.body.consents, [], "Another member cannot discover the original account's consent");
    const otherRevoke = await localRequest("delete", revokeUrl).set("Cookie", otherCookie);
    assert.equal(otherRevoke.status, 404, "An authorized member cannot revoke another account's consent");
    assert.equal(otherRevoke.body.error, "OAuth consent was not found");

    const otherProjectId = (await db.query(
      "INSERT INTO projects(organization_id,key,name) VALUES ($1,'OA19','Other disposable OAuth project') RETURNING id",
      [context.workspace_id])).rows[0].id;
    assert.notEqual(otherProjectId, projectId);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'owner')",
      [otherProjectId, accountId]);
    const otherProjectHistory = new URL("/api/projects/" + otherProjectId + "/mcp-oauth-consents", origin);
    const ownOtherHistory = await navigate("get", otherProjectHistory);
    assert.equal(ownOtherHistory.status, 200, "The original account must have real access to the other project");
    assert.deepEqual(ownOtherHistory.body.consents, [], "The other project cannot disclose the original project's consent");
    const otherProjectRevoke = await navigate("delete",
      new URL(otherProjectHistory.pathname + "/" + encodeURIComponent(consent.id), origin));
    assert.equal(otherProjectRevoke.status, 404, "An authorized project owner cannot revoke a different project's consent");
    assert.equal(otherProjectRevoke.body.error, "OAuth consent was not found");
    const foreignAuditCount = (await db.query(
      "SELECT count(*)::int AS count FROM audit_logs WHERE entity_id=$1 AND action='mcp_oauth_user_consent_revoked'",
      [consent.id])).rows[0].count;
    assert.equal(foreignAuditCount, 0, "Neither cross-scope refusal may create a revocation audit receipt");
    assert.equal((await readWithIssuedBearer()).status, 200, "Cross-scope denials must preserve the original bearer");
    process.stdout.write("Verified real HTTP same-project foreign-account and same-account foreign-project consent isolation.\n");

    const malformed = await navigate("delete", new URL(historyUrl.pathname + "/invalid-id", origin));
    assert.equal(malformed.status, 404, "Malformed consent references must refuse");
    assert.equal(await auditCount(), 0, "Rejected mutations must not create a revocation receipt");
    assert.equal((await readWithIssuedBearer()).status, 200, "Refused mutations must leave the valid bearer usable");

    const revoked = await navigate("delete", revokeUrl);
    assert.equal(revoked.status, 200, "The actual human session can revoke its own consent");
    assert.deepEqual(revoked.body, { id: consent.id, status: "revoked", replayed: false });
    assert.equal(await auditCount(), 1);
    const after = await readWithIssuedBearer();
    assert.equal(after.status, 401, "The same previously working bearer must now refuse at the real MCP route");
    assert.ok(!after.body?.result, "Revoked access must not return a QA result");
    const replay = await navigate("delete", revokeUrl);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, { id: consent.id, status: "revoked", replayed: true });
    assert.equal(await auditCount(), 1, "Repeated revocation must not duplicate the receipt");
    assert.equal(billingChecks, 0, "Personal revoke and its denials must never enter billing mutation checks");
    const updated = await navigate("get", historyUrl);
    assert.equal(updated.status, 200);
    const record = updated.body.consents.find(row => row.id === consent.id);
    assert.ok(record && record.status === "revoked" && record.revokedAt && record.currentAllowedTools === null,
      "The authoritative history must show the revoked consent without current permissions");
    assert.deepEqual((await db.query("SELECT settings FROM projects WHERE id=$1", [projectId])).rows[0].settings,
      policyBefore, "Personal revocation must not change the owner's policy");
    assert.equal((await readWithIssuedBearer()).status, 401, "Idempotent replay must not revive the bearer");
    process.stdout.write("Verified real human HTTP self-revocation, machine and mixed-identity refusal, one audit receipt, and denial of the previously issued bearer.\n");
  } finally {
    await app.close();
  }
}

module.exports = { verifyBrowserConsentRead };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
