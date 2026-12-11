"use strict";

// Shared preflight for the existing E2E launchers and Playwright environment loader.
// Exact origins are configuration binding, NOT proof of database/storage isolation.
const APPROVAL_KEYS = ["E2E_APPROVED_API_ORIGIN", "E2E_APPROVED_WEB_ORIGIN"];

function parseOrigin(value) {
  if (typeof value !== "string") throw new Error("E2E target origin is missing");
  let url;
  try { url = new URL(value); } catch { throw new Error("E2E target must be a canonical HTTP(S) origin"); }
  // Reject credentials, paths, query, fragments, whitespace, alternate IPv4 spellings,
  // and other strings normalized by URL. A slash is not part of the canonical origin.
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) {
    throw new Error("E2E target must be a canonical HTTP(S) origin");
  }
  return url;
}

function isLoopback(url) {
  // Match the existing env.ts local transport semantics, not a hostname prefix.
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function admitE2eTargets(apiBaseUrl, webBaseUrl, env, mode = "any") {
  if (!["any", "local", "remote"].includes(mode)) throw new Error("Unknown E2E admission mode");
  if (env.E2E_ALLOW_PROD !== undefined && env.E2E_ALLOW_PROD !== "no" && env.E2E_ALLOW_PROD !== "") {
    throw new Error("E2E_ALLOW_PROD is retired; mutating E2E requires an authorized isolated target");
  }
  const api = parseOrigin(apiBaseUrl);
  const web = parseOrigin(webBaseUrl);
  const local = isLoopback(api) && isLoopback(web);
  if (isLoopback(api) !== isLoopback(web)) throw new Error("Mixed loopback and remote E2E targets are refused");
  if (mode === "local" && !local || mode === "remote" && local) {
    throw new Error("E2E target does not match the launcher's intended transport");
  }
  if (local) return { local: true };
  if (api.protocol !== "https:" || web.protocol !== "https:") {
    throw new Error("Remote E2E targets must use HTTPS");
  }
  // These two values must come from a separately configured operator/CI environment,
  // never from the same target-selection file or derived from the requested URL.
  const approvedApi = parseOrigin(env[APPROVAL_KEYS[0]]);
  const approvedWeb = parseOrigin(env[APPROVAL_KEYS[1]]);
  if (api.origin !== approvedApi.origin || web.origin !== approvedWeb.origin) {
    throw new Error("E2E target differs from the independently configured approved origin pair");
  }
  return { local: false };
}

function rejectApprovalKeysInTargetFile(values) {
  if (APPROVAL_KEYS.some(key => Object.hasOwn(values, key))) {
    throw new Error("E2E origin approvals must be supplied separately from the target environment file");
  }
}

module.exports = { admitE2eTargets, rejectApprovalKeysInTargetFile };

if (require.main === module) {
  try {
    admitE2eTargets(process.env.API_BASE_URL, process.env.WEB_BASE_URL, process.env, process.argv[2] ?? "any");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "E2E target admission failed");
    process.exitCode = 1;
  }
}
