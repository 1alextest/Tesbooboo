/*
 * Pushes this Playwright suite into a Tesbo project as automated test cases.
 *
 * Tesbo manages its own regression suite: every `test()` in e2e/ becomes a test case, linked back to
 * the spec that implements it through the automation_* columns createTestCase already carries. The
 * suite tree mirrors the folder layout — one parent suite per Playwright project (API / UI), one
 * child suite per spec file.
 *
 * The source of truth stays in e2e/. This script only reflects it, so it is safe to re-run: a spec is
 * matched against what the project already holds — first on the `[ID]` its title carries, with a
 * unique untagged legacy prose fallback. Distinct explicit IDs never substitute for each other.
 * Ambiguous matches/destinations stop before mutation; an unacknowledged write stops the run
 * pending fresh reconciliation. No creation acknowledgment proves independent persistence.
 * Current Tesbo requires human review to publish suites; this legacy client cannot grant that
 * authority. Reconcile through existing governed proposals and human review for persistent work.
 * Nothing is ever deleted; a spec removed from the repo leaves its case behind for a human to
 * retire, because deleting test cases would take
 * their execution history with them.
 *
 * Verified idempotent against the stage project on 2026-08-18: 221 created on the first pass, 0 on
 * the second. If a re-run ever proposes creating anything that has not just been added to e2e/, the
 * matching below is wrong — do not "fix" it by pushing anyway.
 *
 *   TESBO_BASE_URL=https://api-app-stage.tesbo.io \
 *   TESBO_TOKEN=tsbo_xxx \
 *   TESBO_PROJECT_ID=<uuid> \
 *   node --experimental-strip-types scripts/push-to-tesbo.ts --dry-run
 *
 * The token is a project-scoped API key (Settings → API tokens, or POST /api/projects/:id/apikeys)
 * and travels as `Authorization: Bearer`. It is read from the environment and never logged.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

interface PlaywrightSpec {
  file: string;
  line: number;
  title: string;
  suitePath: string[];
}

interface TesboCase {
  id: string;
  title: string;
  suiteId: string | null;
}

const DRY_RUN = process.argv.includes("--dry-run");
/*
 * Resolved from argv[1] rather than __dirname so the script runs under both `tsx` (CommonJS, where
 * __dirname exists) and `node --experimental-strip-types` (ES module, where it does not). Node 22+
 * can run this file directly, which is one less dependency than tsx.
 */
const SCRIPT_DIR = path.dirname(path.resolve(process.argv[1] ?? "e2e/scripts/push-to-tesbo.ts"));
const E2E_ROOT = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. See the header of this file for the three it needs.`);
    process.exit(2);
  }
  return value;
}

const BASE_URL = required("TESBO_BASE_URL").replace(/\/$/, "");
const TOKEN = required("TESBO_TOKEN");
const PROJECT_ID = required("TESBO_PROJECT_ID");

/** The repo the specs live in, so a case in Tesbo points back at real source. */
function repoUrl(): string {
  if (process.env.TESBO_REPO) return process.env.TESBO_REPO;
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
    }).trim();
  } catch {
    return "";
  }
}

/* ─────────────────────────────── reading the suite ─────────────────────────────── */

function validCollectedSpecPath(file: string): boolean {
  // The JSON reporter supplies POSIX paths relative to its configured rootDir.
  // Reject ambiguous classification and noncanonical paths before deriving suite or automation identity.
  if (/^[A-Za-z]:|[\x00-\x1f\x7f\\]/.test(file)) return false;
  const parts = file.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..")) return false;
  const name = parts[parts.length - 1];
  if (!name.endsWith(".spec.ts") || !name.slice(0, -".spec.ts".length).split("-").some(word => word.trim())) return false;
  const directories = parts.slice(0, -1);
  return directories.includes("api") !== directories.includes("ui");
}

/**
 * `playwright test --list --reporter=json` rather than parsing the spec files: parametrised tests
 * (ui/theme.spec.ts generates 49 from 18 `test(` calls) only exist after the files are evaluated, so
 * grepping the source undercounts every file that builds its cases in a loop.
 */
function readSuite(): PlaywrightSpec[] {
  // Playwright config prints a human-readable environment banner to stdout even for --list.
  // Use the reporter's own output-file contract, never parse or strip arbitrary console text.
  const temporary = mkdtempSync(path.join(tmpdir(), "tesbo-sync-collection-"));
  let report: any;
  try {
    const reportPath = path.join(temporary, "list.json");
    execFileSync("npx", ["playwright", "test", "--list", "--reporter=json"], {
      cwd: E2E_ROOT,
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        // Let the existing Playwright environment resolver own target selection and admission.
        // Collection evaluates test modules but has no need for this client's native write
        // authority or reporter authentication. Explicit blanks also prevent env-file fallback.
        TESBO_TOKEN: "",
        TESBO_API_TOKEN: "",
        TESBO_REPORTER_ENABLED: "0",
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
      },
    });
    report = JSON.parse(readFileSync(reportPath, "utf-8"));
  } catch {
    throw new Error("Could not verify the Playwright collection. Run the normal --list command and correct its prerequisites; no changes were made.");
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  if (!report || !Array.isArray(report.suites) || !Array.isArray(report.errors) || report.errors.length) {
    throw new Error("Could not verify the Playwright collection: missing inventory or reported collection errors. No changes were made.");
  }
  const out: PlaywrightSpec[] = [];

  const invalid = () => new Error("Could not verify the Playwright collection: malformed suite or test identity. No changes were made.");
  const walk = (node: any, trail: string[]): void => {
    if (!node || typeof node.title !== "string" ||
        (node.specs !== undefined && !Array.isArray(node.specs)) ||
        (node.suites !== undefined && !Array.isArray(node.suites))) throw invalid();
    for (const spec of node.specs ?? []) {
      if (!spec || typeof spec.file !== "string" || !spec.file.trim() ||
          typeof spec.title !== "string" || !spec.title.trim() ||
          !Number.isSafeInteger(spec.line) || spec.line < 1) throw invalid();
      if (!validCollectedSpecPath(spec.file)) throw new Error("Could not verify the Playwright collection: invalid or ambiguous source path. No changes were made.");
      out.push({
        file: spec.file,
        line: spec.line,
        title: spec.title,
        // The first trail entry is the file name Playwright uses as the root suite; drop it, the
        // file is already carried on its own.
        suitePath: trail.slice(1),
      });
    }
    for (const child of node.suites ?? []) {
      if (!child || typeof child.title !== "string") throw invalid();
      walk(child, [...trail, child.title]);
    }
  };

  for (const file of report.suites) {
    if (!file || typeof file.title !== "string") throw invalid();
    walk(file, [file.title]);
  }
  if (!out.length) throw new Error("Could not verify the Playwright collection: no tests collected. No changes were made.");
  return out;
}

/* ─────────────────────────────── the Tesbo side ─────────────────────────────── */

class ApiError extends Error {
  readonly status: number;
  readonly humanReviewRequired: boolean;
  constructor(method: string, urlPath: string, status: number, humanReviewRequired: boolean) {
    super(`${method} ${urlPath} → HTTP ${status}`);
    this.status = status;
    this.humanReviewRequired = humanReviewRequired;
  }
}

async function api(method: string, urlPath: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await res.text();
  if (!res.ok) {
    let humanReviewRequired = false;
    if (res.status === 403) {
      try { humanReviewRequired = JSON.parse(text)?.code === "HUMAN_REVIEW_REQUIRED"; }
      catch { /* An unreadable error response does not establish a specific refusal. */ }
    }
    throw new ApiError(method, urlPath, res.status, humanReviewRequired);
  }
  return text ? JSON.parse(text) : null;
}

/**
 * The leading identifier a spec title carries, e.g. "THM-04", "PRJ-V-01/02", "ZYR-A-31", "KB-A-59".
 *
 * Most of the suite labels its tests this way and it is the only stable handle a case keeps once its
 * prose has been edited in Tesbo, so it is the primary match key below.
 */
// Include named sections (KBU-ROAD-01, BUG-A-SEV-01) and phase IDs (KBU-P1).
const SPEC_ID_RE = /^([A-Z]{2,4}(?:-[A-Z]{1,4}){0,2}-P?\d+[0-9A-Za-z/-]*)\s+(.*)$/;

function splitSpecId(title: string): { id: string | null; body: string } {
  const m = SPEC_ID_RE.exec(title);
  return m ? { id: m[1], body: m[2] } : { id: null, body: title };
}

// Preserve the original comparison only to catch possible collisions. A lossy
// ASCII match alone must never cause a test to be skipped or written.
function legacyTitle(title: string): string {
  return (title ?? "")
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .replace(/^verify that\s+/i, "")
    .replace(/^verify\s+/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface StageIndex {
  byId: Map<string, Set<string>>;
  byText: Map<string, Set<string>>;
  byLegacyText: Map<string, Set<string>>;
  nativeIds: Set<string>;
  total: number;
}

function addMatch(index: Map<string, Set<string>>, key: string, identity: string): void {
  const matches = index.get(key) ?? new Set<string>();
  matches.add(identity);
  index.set(key, matches);
}

// Native cases can keep the original leading ID or move it to a terminal
// bracket. A qualifier such as [owner] is part of the scenario, not an ID.
function nativeIdentity(title: string): { id: string | null; body: string } {
  const text = title.trim().replace(/^verify (?:that )?/i, "");
  const tag = /\[([^\]]+)\]\s*$/.exec(text);
  const value = tag?.[1].trim();
  const trailing = value && splitSpecId(`${value} placeholder`).id === value ? value : null;
  const leading = splitSpecId(trailing && tag ? text.slice(0, tag.index).trim() : text);
  if (leading.id && trailing && leading.id !== trailing) {
    throw new Error("Conflicting case identifiers. Review the leading and trailing IDs before syncing. No changes were made.");
  }
  return { id: trailing ?? leading.id, body: leading.body };
}

function proseKeys(title: string, body: string): string[] {
  const normalized = body.replace(/^verify (?:that )?/i, "").normalize("NFC").toLowerCase()
    .replace(/\s+/gu, " ").trim();
  // Only allow familiar prose formatting for a plain sequence of words. A title containing
  // an API path, a negative number, a qualifier, etc. may have literal-sensitive punctuation.
  // Keep the former Unicode punctuation-stripped key as a weak collision detector: a weak
  // match alone must refuse the plan rather than skip or create a potentially different case.
  const plainProse = /^[\p{L}\p{M}]+(?:,? [\p{L}\p{M}]+)*[.!?]?$/u.test(normalized);
  const meaningful = plainProse ? normalized.replace(/, /g, " ").replace(/[.!?]$/, "") : normalized;
  const shadow = normalized.replace(/[^\p{L}\p{M}\p{N}\p{S}\[\]\u200c\u200d]+/gu, " ").trim();
  return ["text:" + meaningful, "shadow:" + shadow, "legacy:" + legacyTitle(title)];
}

// Use exactly the same interpretation for observed and prospective rows.
function indexCase(index: Pick<StageIndex, "byId" | "byText" | "byLegacyText">, identity: string, title: string): void {
  const { id, body } = nativeIdentity(title);
  if (id) addMatch(index.byId, id, identity);
  for (const key of proseKeys(title, body)) {
    if (!id) addMatch(index.byLegacyText, key, identity);
    addMatch(index.byText, key, identity);
  }
}

/**
 * What the project already holds, indexed so a re-run adds only what is genuinely new.
 *
 * NOT keyed on `suiteId::title`, which an earlier version of this script used and which is unsafe
 * here for two independent reasons, both observed against the stage project on 2026-08-18:
 *
 *   1. The 885 cases already there have been re-phrased into this project's house style —
 *      "THM-04 exactly one of the two buttons reads as pressed" is stored as
 *      "Verify that exactly one of the two buttons reads as pressed [THM-04]". A raw title compare
 *      matches none of them.
 *   2. Their suites are Title Case ("Knowledge Base"), while `suiteNameFor` produced lower case
 *      ("knowledge base"), so every suite would have been created a second time and the whole tree
 *      duplicated alongside itself.
 *
 * Keying on the id, and falling back to normalized prose, survives both. (automationPath /
 * automationTestName would be the ideal key and cannot be used: `GET /testcases` does not project
 * those columns — only automationStatus and automationTags survive the list projection.)
 */
async function stageIndex(suites: Array<{ id: string }>): Promise<StageIndex> {
  const index = {
    byId: new Map<string, Set<string>>(),
    byText: new Map<string, Set<string>>(),
    byLegacyText: new Map<string, Set<string>>(),
  };
  const seenIds = new Map<string, { title: string; suiteId: string | null }>();

  /*
   * Read per suite rather than by offset.
   *
   * `?limit=500&offset=N` is NOT a stable window here: paging the project three times returned 1106
   * rows carrying only 1086 distinct ids — 20 rows duplicated across pages and 20 others never
   * returned at all, because the list has no deterministic tie-break for rows sharing a sort value.
   * An index built that way silently omits cases, and every omission becomes a duplicate on the next
   * push. Partitioning by suite keeps each request within the checked page ceiling; it does not
   * establish an atomic snapshot. Refuse wrong/moved membership and inconsistent totals before writing.
   */
  const scopes = [...suites.map((s) => s.id), null];
  for (const suiteId of scopes) {
    const scope = `suiteId=${suiteId === null ? "none" : encodeURIComponent(suiteId)}`;
    const rows: TesboCase[] = await api(
      "GET",
      `/api/projects/${PROJECT_ID}/testcases?limit=500&${scope}`,
    );
    if (!Array.isArray(rows)) {
      throw new Error("Could not verify the test case inventory: expected a case collection. No changes were made.");
    }
    if (rows.length >= 500) {
      throw new Error(
        `A suite returned ${rows.length} cases, at or past the page ceiling (${scope}). ` +
          `Paging would be needed here and this index does not do it — split the suite or add paging.`,
      );
    }
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !row.id.trim() ||
          typeof row.title !== "string" || !row.title.trim()) {
        throw new Error("Could not verify the test case inventory: invalid case identity or title. No changes were made.");
      }
      // The list response projects suiteId, including explicit null for unassigned cases.
      // A matching distinct total cannot validate inconsistent membership across reads.
      if (row.suiteId !== suiteId) {
        throw new Error("Could not verify the test case inventory: case membership does not match the requested suite. No changes were made.");
      }
      const previous = seenIds.get(row.id);
      if (previous) {
        if (previous.suiteId !== row.suiteId) {
          throw new Error("Could not verify the test case inventory: case membership changed during discovery. No changes were made; refresh and try again.");
        }
        if (previous.title !== row.title) {
          throw new Error("Could not verify the test case inventory: conflicting titles for one case identity. No changes were made.");
        }
        continue;
      }
      seenIds.set(row.id, { title: row.title, suiteId: row.suiteId });
      indexCase(index, row.id, row.title);
    }
  }

  // The project's own total, so an index that came back short fails loudly instead of duplicating.
  const head = await fetch(`${BASE_URL}/api/projects/${PROJECT_ID}/testcases?limit=1`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!head.ok) {
    throw new Error(`Could not verify the test case inventory (HTTP ${head.status}). Refresh and try again; no changes were made.`);
  }
  const count = head.headers.get("x-total-count");
  const reported = Number(count);
  if (count === null || !/^\d+$/.test(count) || !Number.isSafeInteger(reported)) {
    throw new Error("Could not verify the test case inventory: the project did not return a valid total count. No changes were made.");
  }
  if (seenIds.size !== reported) {
    throw new Error(
      `Indexed ${seenIds.size} test cases but the project reports ${reported}. ` +
        "The inventory is incomplete or changed during discovery. No changes were made; refresh and try again.",
    );
  }

  return { ...index, nativeIds: new Set(seenIds.keys()), total: seenIds.size };
}

/**
 * Every wording this spec could already be stored under.
 *
 * Two forms exist in the project, and both have to be recognised or the push duplicates them:
 *
 *   "Verify that <title> [ID]"        — for a test carrying an id
 *   "Verify <describe path> <title>"  — for one that does not, e.g.
 *                                       "Verify test suite CRUD supports create -> list -> rename"
 *
 * The second is why the describe path is folded in: without it the stored key keeps the describe
 * words and the spec's own key does not, so 13 CRUD cases matched nothing and would have been
 * created a second time.
 */
function candidateKeys(spec: PlaywrightSpec): string[] {
  const { body } = splitSpecId(spec.title);
  const context = spec.suitePath.join(" ");
  const keys = proseKeys(body, body);
  if (context) {
    const full = `${context} ${body}`;
    keys.push(...proseKeys(full, full));
  }
  return keys;
}

/** Exact source identifiers outrank prose; only genuinely untagged legacy cases may be
 * considered by prose for an explicitly identified spec. Matching returns the native identity,
 * so the entire plan can detect competing claims before making a single write. */
function existingCase(index: StageIndex, spec: PlaywrightSpec): string | undefined {
  const { id } = splitSpecId(spec.title);
  const exact = id ? index.byId.get(id) : undefined;
  const allowedText = id ? index.byLegacyText : index.byText;
  const keys = candidateKeys(spec);
  const matches = exact ?? new Set(keys.flatMap(key => [...(allowedText.get(key) ?? [])]));
  const match = matches.values().next().value;
  if (!match) return undefined;
  const confirmed = exact || keys.some(key =>
    key.startsWith("text:") && key !== "text:" && allowedText.get(key)?.has(match));
  if (matches.size > 1 || !confirmed) {
    throw new Error(`Ambiguous case identity for "${spec.title}". Review the existing cases; no changes were made.`);
  }
  return match;
}

interface TesboSuite { id: string; name: string; parentId: string | null }
interface SuiteTree { byKey: Map<string, Set<string>>; nativeIds: Set<string>; suites: TesboSuite[] }

function suiteKey(name: string, parentId: string | null): string {
  return JSON.stringify([parentId, name.trim().toLowerCase()]);
}

function suiteTree(raw: unknown): SuiteTree {
  if (!Array.isArray(raw)) throw new Error("Could not verify the suite inventory: expected a suite collection. No changes were made.");
  const byKey = new Map<string, Set<string>>();
  const byId = new Map<string, TesboSuite>();
  for (const suite of raw) {
    if (!suite || typeof suite.id !== "string" || !suite.id.trim() ||
        typeof suite.name !== "string" || !suite.name.trim() ||
        (suite.parentId !== null && (typeof suite.parentId !== "string" || !suite.parentId.trim()))) {
      throw new Error("Could not verify the suite inventory: invalid suite identity, name or parent. No changes were made.");
    }
    const existing = byId.get(suite.id);
    if (existing && (existing.name !== suite.name || existing.parentId !== suite.parentId)) {
      throw new Error("Could not verify the suite inventory: conflicting data for one suite identity. No changes were made.");
    }
    if (existing) continue;
    byId.set(suite.id, suite);
    addMatch(byKey, suiteKey(suite.name, suite.parentId), suite.id);
  }
  // A newly created root must never appear to resolve to an existing child from an incomplete
  // inventory. The backend lists live project suites, including all live parents.
  for (const suite of byId.values()) {
    if (suite.parentId !== null && !byId.has(suite.parentId)) {
      throw new Error("Could not verify the suite inventory: parent is missing. No changes were made.");
    }
  }
  return { byKey, nativeIds: new Set(byId.keys()), suites: [...byId.values()] };
}

function existingSuite(tree: SuiteTree, name: string, parentId: string | null): string | undefined {
  const matches = tree.byKey.get(suiteKey(name, parentId));
  if (matches && matches.size > 1) {
    throw new Error(`Ambiguous suite destination "${name}". Review the matching suites; no changes were made.`);
  }
  return matches?.values().next().value;
}

/** An unacknowledged write is not a confirmed failure: the backend may commit before the HTTP
 * response or cache invalidation fails. Stop, preserve previously acknowledged operations and
 * require reconciliation instead of retrying or issuing subsequent writes on a stale inventory. */
async function createAcknowledged(
  resource: "suites" | "testcases",
  label: string,
  body: Record<string, unknown>,
  nativeIds: Set<string>,
  matches: (response: any) => boolean,
): Promise<string> {
  let response: any;
  try {
    response = await api("POST", `/api/projects/${PROJECT_ID}/${resource}`, body);
  } catch (error) {
    if (resource === "suites" && error instanceof ApiError && error.humanReviewRequired) {
      throw new Error(`Suite "${label}" requires human review before publication. Use the existing governed review workflow; no further writes attempted.`);
    }
    const detail = error instanceof ApiError ? ` (HTTP ${error.status})` : "";
    throw new Error(`Creation of "${label}" not confirmed${detail}. Refresh and reconcile the current records before retrying; no further writes attempted.`);
  }
  if (!response || typeof response.id !== "string" || !response.id.trim() ||
      nativeIds.has(response.id) || !matches(response)) {
    throw new Error(`Creation of "${label}" not confirmed: invalid, repeated or mismatched acknowledgment. Refresh and reconcile before retrying; no further writes attempted.`);
  }
  nativeIds.add(response.id);
  return response.id;
}

async function ensureSuite(tree: SuiteTree, name: string, parentId: string | null): Promise<string> {
  const found = existingSuite(tree, name, parentId);
  if (found) return found;
  const created = await createAcknowledged("suites", name, { name, parentId }, tree.nativeIds,
    response => response.name === name && response.parentId === parentId);
  addMatch(tree.byKey, suiteKey(name, parentId), created);
  return created;
}

/* ─────────────────────────────── mapping ─────────────────────────────── */

/**
 * Which Playwright project a spec belongs to, decided the same way playwright.config.ts decides it.
 *
 * The config's `testMatch` is /ui\/.*\.spec\.ts/ — unanchored, so it claims `regression/ui/...` for
 * the `ui` project as well as `ui/...`. Testing the path prefix instead does NOT: that sent all 43
 * regression/ui tests to the API root suite and tagged them `api`, and it also merged
 * regression/api/tickets-reports with regression/ui/tickets-reports into one suite, since the two
 * files share a basename and only their parent told them apart.
 */
function isUiSpec(file: string): boolean {
  return /(^|\/)ui\//.test(file);
}

/**
 * "api/knowledge-base.spec.ts" → "Knowledge Base" — the spec file is the unit a suite maps to.
 *
 * Title Case to match the suites the project already has. `ensureSuite` folds case before comparing,
 * so this only decides how a NEW suite is spelled; it can never split an existing one.
 */
function suiteNameFor(spec: PlaywrightSpec): string {
  return path
    .basename(spec.file)
    .replace(/\.spec\.ts$/, "")
    .split("-")
    .filter(Boolean)
    .map((word) => (word.toLowerCase() === "rbac" ? "RBAC" : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}

/**
 * The house style the project's existing 885 cases are written in:
 *
 *   "THM-04 exactly one of the two buttons reads as pressed"
 *     → "Verify that exactly one of the two buttons reads as pressed [THM-04]"
 *
 * The id moves to the end in brackets, which is also what `stageIndex` keys on — so a case pushed
 * today is recognised on the next run even if somebody rewrites its prose in the UI afterwards.
 */
function caseTitle(spec: PlaywrightSpec): string {
  const { id, body } = splitSpecId(spec.title);
  if (id) return `Verify that ${body} [${id}]`.replace(/\s+/g, " ").trim();

  // No id: fold in the describe path the way the project's own CRUD cases do, because these titles
  // are usually verb fragments ("supports create -> list -> rename") that read as nothing on their
  // own. "Verify test suite CRUD supports create -> list -> rename".
  const context = spec.suitePath.join(" ").trim();
  return (context ? `Verify ${context} ${body}` : `Verify that ${body}`).replace(/\s+/g, " ").trim();
}

function caseBody(spec: PlaywrightSpec, suiteId: string, repo: string) {
  const testName = [...spec.suitePath, spec.title].join(" › ");
  const automationPath = `e2e/${spec.file}`;
  const project = isUiSpec(spec.file) ? "ui" : "api";

  return {
    suiteId,
    title: caseTitle(spec),
    description:
      `Automated in \`${automationPath}:${spec.line}\`.\n\n` +
      (spec.suitePath.length ? `Playwright suite: ${spec.suitePath.join(" › ")}\n\n` : "") +
      `This case is generated from the Playwright suite by scripts/push-to-tesbo.ts. ` +
      `Edit the spec, not this description — a re-run does not overwrite it.`,
    type: "Functional",
    priority: "P2",
    automationStatus: "Automated",
    automationFramework: "Playwright",
    automationRepo: repo,
    automationPath,
    automationTestName: testName,
    automationTags: project,
    steps: [],
  };
}

/* ─────────────────────────────── the run ─────────────────────────────── */

async function main(): Promise<void> {
  console.log(`Reading the Playwright suite…`);
  const specs = readSuite();
  console.log(`  ${specs.length} tests in ${new Set(specs.map((s) => s.file)).size} files\n`);

  // The idempotency key is (spec file → suite, title). If two tests in one file ever share a title,
  // the second would look like the first on a re-run and silently never be created. Fail here
  // instead: it is a one-word fix in the spec, and undetectable once it reaches Tesbo.
  const pairs = new Map<string, number>();
  for (const s of specs) {
    const k = `${s.file}::${s.title}`;
    pairs.set(k, (pairs.get(k) ?? 0) + 1);
  }
  const collisions = [...pairs].filter(([, n]) => n > 1);
  if (collisions.length) {
    console.error(`${collisions.length} test title(s) are duplicated within their spec file:`);
    for (const [k, n] of collisions.slice(0, 20)) console.error(`  ×${n}  ${k}`);
    console.error(`\nRename them — the push keys on (file, title) and cannot tell these apart.`);
    process.exit(1);
  }

  console.log(`Target: ${BASE_URL}  project ${PROJECT_ID}${DRY_RUN ? "  (dry run)" : ""}`);
  // The suite list is fetched first because stageIndex() partitions its read by suite.
  const tree = suiteTree(await api("GET", `/api/projects/${PROJECT_ID}/suites`));
  const seen = await stageIndex(tree.suites);
  console.log(
    `  ${seen.total} test cases already in the project ` +
      `(${seen.byId.size} recognized source IDs), ${tree.nativeIds.size} suites\n`,
  );

  // Preflight the complete case identity and destination plan before the first write. It is
  // still an observed inventory, not a transaction or authorization to publish native records.
  const sourceIds = new Set<string>();
  const claimedNative = new Set<string>();
  const expectedMatches = new Map<PlaywrightSpec, string>();
  const missingText = new Map<string, { hasId: boolean; title: string }>();
  const plan: PlaywrightSpec[] = [];
  let skipped = 0;
  for (const spec of specs) {
    const { id } = splitSpecId(spec.title);
    if (id) {
      if (sourceIds.has(id)) throw new Error(`Duplicate explicit test identity "${id}" in the Playwright collection. No changes were made.`);
      sourceIds.add(id);
    }
    const native = existingCase(seen, spec);
    if (native) {
      if (claimedNative.has(native)) throw new Error(`Ambiguous case matching: multiple source tests claim one existing case ("${spec.title}"). No changes were made.`);
      claimedNative.add(native);
      expectedMatches.set(spec, native);
      skipped++;
      continue;
    }
    for (const key of candidateKeys(spec)) {
      const prior = missingText.get(key);
      if (prior && (!prior.hasId || !id)) {
        throw new Error(`Ambiguous untagged test matching for "${spec.title}" and "${prior.title}". Review their identities; no changes were made.`);
      }
      missingText.set(key, { hasId: !!id, title: spec.title });
    }
    const root = existingSuite(tree, isUiSpec(spec.file) ? "UI" : "API", null);
    if (root) existingSuite(tree, suiteNameFor(spec), root);
    plan.push(spec);
  }

  // Validate the prospective inventory using the same matcher as the next run.
  // A planned case can make an already matched untagged source ambiguous.
  const copyMatches = (matches: Map<string, Set<string>>) =>
    new Map([...matches].map(([key, identities]) => [key, new Set(identities)] as const));
  const prospective: StageIndex = {
    ...seen,
    byId: copyMatches(seen.byId),
    byText: copyMatches(seen.byText),
    byLegacyText: copyMatches(seen.byLegacyText),
    nativeIds: new Set(seen.nativeIds),
  };
  let sequence = 0;
  for (const spec of plan) {
    let identity: string;
    do { identity = "planned:" + sequence++; } while (prospective.nativeIds.has(identity));
    prospective.nativeIds.add(identity);
    indexCase(prospective, identity, caseTitle(spec));
    expectedMatches.set(spec, identity);
  }
  for (const spec of specs) {
    if (existingCase(prospective, spec) !== expectedMatches.get(spec)) {
      throw new Error(`Ambiguous prospective case matching for "${spec.title}". Review the existing cases; no changes were made.`);
    }
  }

  let created = 0;
  const initialSuiteCount = tree.nativeIds.size;
  const repo = repoUrl();
  if (DRY_RUN) created = plan.length;
  else {
    // Report the already acknowledged count on interruption without claiming the uncertain
    // operation failed or that prior writes were rolled back.
    try {
      for (const spec of plan) {
        const root = await ensureSuite(tree, isUiSpec(spec.file) ? "UI" : "API", null);
        const suiteId = await ensureSuite(tree, suiteNameFor(spec), root);
        const body = caseBody(spec, suiteId, repo);
        await createAcknowledged("testcases", body.title, body, seen.nativeIds,
          response => response.title === body.title && response.suiteId === suiteId && response.projectId === PROJECT_ID);
        created++;
      }
    } catch (error) {
      console.error(`Test cases acknowledged before stop: ${created}; suites acknowledged: ${tree.nativeIds.size - initialSuiteCount}. Review current records before resuming.`);
      throw error;
    }
  }

  if (plan.length) {
    const byFile = new Map<string, PlaywrightSpec[]>();
    for (const spec of plan) {
      if (!byFile.has(spec.file)) byFile.set(spec.file, []);
      byFile.get(spec.file)!.push(spec);
    }
    console.log(`${DRY_RUN ? "Would create" : "Creating"}, by spec file:\n`);
    for (const [file, specs2] of [...byFile].sort()) {
      const dest = `${isUiSpec(file) ? "UI" : "API"} › ${suiteNameFor(specs2[0])}`;
      console.log(`  ${file}  (${specs2.length})  →  ${dest}`);
      for (const spec of specs2) console.log(`      ${caseTitle(spec)}`);
    }
    console.log("");
  }

  console.log(`${DRY_RUN ? "Would create" : "Created"}: ${created}${DRY_RUN ? "" : " (acknowledged by server, not independently read back)"}`);
  console.log(`Already present, left alone: ${skipped}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
