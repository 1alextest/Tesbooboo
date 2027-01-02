import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateLintBaseline, validateLintBaselineShape } from "./check-quality-policy.mjs";
import { resolveBase, changedPaths, readGitFile } from "./git-quality.mjs";

test("lint allowances may shrink or retire but may not grow or move to another file/rule", () => {
  const baseline = { "a.ts": { unsafe: 2 }, "b.ts": { unused: 1 } };
  assert.deepEqual(validateLintBaseline(baseline, baseline), []);
  assert.deepEqual(validateLintBaseline({ "a.ts": { unsafe: 1 } }, baseline), []);
  assert.deepEqual(validateLintBaseline({}, baseline), []);
  assert.match(validateLintBaseline({ "a.ts": { unsafe: 3 } }, baseline).join(), /expansion/);
  assert.match(validateLintBaseline({ "c.ts": { unsafe: 1 } }, baseline).join(), /expansion/);
  assert.match(validateLintBaseline({ "a.ts": { other: 1 } }, baseline).join(), /expansion/);
  assert.match(validateLintBaseline({ "a.ts": { constructor: 1 } }, baseline).join(), /expansion/);
});

test("invalid and zero allowances cannot silently disable a quality check", () => {
  for (const current of [null, [], 1, { "a.ts": [] }, { "a.ts": { unsafe: 0 } }, { "a.ts": { unsafe: -1 } }, { "a.ts": { unsafe: "2" } }]) {
    assert.ok(validateLintBaseline(current, {}).length);
  }
});

test("a first baseline is held to structural checks, not the predecessor comparison it cannot have", () => {
  // The base carries no lint baseline on a first promotion, so validateLintBaseline would reject
  // every entry as expansion against an implicit zero. The bootstrap path validates the file's
  // shape instead and records the scope for review; it must still reject malformed allowances.
  const first = { "a.ts": { unsafe: 2 } };
  assert.deepEqual(validateLintBaselineShape(first), []);
  for (const current of [null, [], 1, { "a.ts": [] }, { "a.ts": { unsafe: 0 } }, { "a.ts": { unsafe: -1 } }, { "a.ts": { unsafe: "2" } }, { "": { unsafe: 1 } }]) {
    assert.ok(validateLintBaselineShape(current).length, JSON.stringify(current));
  }
});

test("all gates share a verified base and NUL-safe tracked-change inventory", () => {
  const base = resolveBase("HEAD");
  assert.match(base, /^[a-f\d]{40}$/i);
  assert.ok(Array.isArray(changedPaths(base)));
  assert.match(readGitFile(base, "package.json"), /license/);
  assert.equal(readGitFile(base, "this-file-does-not-exist.json"), null);
  assert.throws(() => readGitFile(base, "../outside"), /relative/);
  assert.throws(() => changedPaths("--bad"), /verified/);
});

test("missing history, option-like refs and malformed refs fail rather than return a green empty plan", () => {
  for (const ref of ["", "--help", "bad\nref", "not-a-real-ci-base-ref-903712"]) {
    assert.throws(() => resolveBase(ref), /base/);
  }
});

function verifySmokeLaneContract(workflow, groups, header, gate) {
  const require = (condition, message) => { if (!condition) throw new Error(message); };
  require(workflow.includes(header), "Both smoke lanes and distinct artifact names are mandatory");
  require(workflow.includes(gate), "Canonical smoke check must require success of every lane even after a failure or cancellation");
  const lines = workflow.split("\n");
  const start = lines.indexOf("  playwright-smoke-lanes:");
  const end = lines.indexOf("  playwright-smoke:");
  require(start >= 0 && end > start, "Missing smoke matrix or canonical aggregate");
  const laneLines = lines.slice(start,end);
  // Only this exact terminal lifecycle regression may run after a failed browser phase.
  // Its result must still propagate through the canonical aggregate; no waiver is permitted.
  const redisBlock = "      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts".split("\n");
  const redisStep = laneLines.indexOf(redisBlock[0]);
  const redisUpload = laneLines.indexOf("      - name: Capture smoke evidence");
  require(redisStep > redisUpload && redisUpload >= 0 && laneLines.lastIndexOf(redisBlock[0]) === redisStep, "Required unique Redis phase must follow evidence capture");
  require(laneLines.slice(redisStep).join("\n").trimEnd() === redisBlock.join("\n") + "\n\n  # Keep the canonical check name consumed by impact planning and assurance.", "Redis phase must remain terminal, isolated and fail closed");
  require(!laneLines.some((line, index) => index !== redisStep + 1 && /^\s*(continue-on-error|if):/.test(line) && !/^\s*if: (matrix\.lane == '(semantic|lifecycle)'|always\(\))$/.test(line)), "Unexpected condition or failure waiver on smoke lanes");
  require(laneLines.includes("          name: ${{ matrix.artifact }}"), "Artifacts must remain isolated per lane");
  const evidenceStep = laneLines.indexOf("      - name: Require retained smoke report files");
  const uploadStep = laneLines.indexOf("      - name: Capture smoke evidence");
  require(evidenceStep >= 0 && uploadStep > evidenceStep && laneLines.lastIndexOf("      - name: Require retained smoke report files") === evidenceStep, "Required report file gate must precede evidence upload");
  require(laneLines[uploadStep+1] === "        if: always()", "Partial failure evidence must still be uploaded");
  require(laneLines.slice(uploadStep).includes("          if-no-files-found: error"), "Missing smoke artifact must fail closed");
  for (const [lane, names] of Object.entries(groups)) {
    for (const name of names) {
      const step = "      - name: " + name;
      const position = laneLines.indexOf(step);
      require(position >= 0 && laneLines.lastIndexOf(step) === position, "Missing or duplicated smoke phase: " + name);
      require(laneLines[position+1] === "        if: matrix.lane == '" + lane + "'", "Incorrect lane for " + name);
    }
  }
  for (const name of ["Verify service readiness and run smoke tests","Verify Zyra product behavior with tracing disabled, unset and enabled","Exercise the pinned investigation adapter and handoff contract"]) {
    const position = laneLines.indexOf("      - name: " + name);
    require(position >= 0 && !/^\s*if:/.test(laneLines[position+1]), "Shared stack and mode bootstrap must execute in both lanes: " + name);
  }
  // A lane owns its own filesystem. A shared pinned checkout must precede both consumers.
  const checkoutStep = laneLines.indexOf("      - name: Exercise the pinned investigation adapter and handoff contract");
  const requirementStep = laneLines.indexOf("      - name: Verify requirement change bundle staging and review with impacted Zyra and Skills files");
  const compatibilityStep = laneLines.indexOf("      - name: Verify existing native Run, execution, automation and evidence journeys");
  require(checkoutStep >= 0 && checkoutStep < requirementStep && checkoutStep < compatibilityStep, "Pinned investigation checkout must precede both consumers");
  const checkout = laneLines.slice(checkoutStep, requirementStep).join("\n");
  require(checkout.includes('checkout="$RUNNER_TEMP/qa-investigation-harness"') &&
    checkout.includes('git -C "$checkout" checkout -q --detach FETCH_HEAD') &&
    /git -C "\$checkout" fetch -q --depth=1 https:\/\/github\.com\/QAtools-tech\/qa-investigation-harness\.git [a-f0-9]{40}\n/.test(checkout),
    "Both lanes must prepare the same pinned investigation checkout");
}

const smokeLaneGroups = {
  "semantic": [
    "Verify model draft preview and existing graph/source/QA handoff E2E",
    "Verify native testcase API and repository editor impact set",
    "Verify requirement change bundle staging and review with impacted Zyra and Skills files"
  ],
  "lifecycle": [
    "Verify notification paging and unread counts",
    "Verify session and speculative project request isolation",
    "Verify multipart comment receipt recovery",
    "Verify defect report and edit form labels",
    "Verify defect priority pagination and retain exact execution",
    "Verify platform-admin owner-only management",
    "Verify per-run report summary aggregation",
    "Verify requirement matrix bug provenance",
    "Verify persisted Model Studio revisions and mappings",
    "Verify knowledge base restore and exact human review",
    "Verify testcase embedding generation end to end",
    "Verify knowledge embedding worker and semantic retrieval",
    "Verify scheduled runs end to end",
    "Verify activity read and pagination recovery",
    "Verify log-mode email is recorded in the test outbox",
    "Verify bulk execution actions from the run table",
    "Verify fresh MCP catalog and canonical QA fields on isolated backend",
    "Verify Approved-only native run attachments",
    "Verify consent, truthful coverage and selected human publication",
    "Verify existing native Run, execution, automation and evidence journeys",
    "Verify fail-closed cache fixture commands",
    "Verify native retest, project prefetch and Run execution impact set",
    "Verify billing API and UI against read-only Stripe CI fixture",
    "Verify testcase cache metadata writers and repository consumers",
    "Verify requirement preview authorization with billing enabled and preview off/on"
  ]
};
const smokeLaneHeader = "  # Each lane owns its disposable stack. Shared setup and mode verification run in both.\n  playwright-smoke-lanes:\n    name: playwright-smoke (${{ matrix.lane }})\n    strategy:\n      fail-fast: false\n      matrix:\n        include:\n          - lane: semantic\n            artifact: ci-smoke-evidence\n          - lane: lifecycle\n            artifact: ci-smoke-evidence-lifecycle";
const smokeLaneGate = "  # Keep the canonical check name consumed by impact planning and assurance.\n  playwright-smoke:\n    name: playwright-smoke\n    needs: playwright-smoke-lanes\n    if: always()\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n      - name: Require every smoke lane to succeed\n        env:\n          SMOKE_LANES_RESULT: ${{ needs['playwright-smoke-lanes'].result }}\n        run: test \"$SMOKE_LANES_RESULT\" = success\n";

test("smoke capacity partition preserves all assigned phases, shared bootstrap, evidence and aggregate failure gate", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  assert.doesNotThrow(() => verifySmokeLaneContract(workflow, smokeLaneGroups, smokeLaneHeader, smokeLaneGate));
  for (const [from, to] of [
    ["artifact: ci-smoke-evidence-lifecycle", "artifact: ci-smoke-evidence"],
    ["      - name: Require retained smoke report files", "      - name: omitted evidence gate"],
    ["          if-no-files-found: error", "          if-no-files-found: ignore"],
    ["      - name: Exercise the pinned investigation adapter and handoff contract\n", "      - name: Exercise the pinned investigation adapter and handoff contract\n        if: matrix.lane == 'semantic'\n"],
    ['checkout="$RUNNER_TEMP/qa-investigation-harness"', 'checkout="$RUNNER_TEMP/wrong-harness"'],
    ["      - name: Verify activity read and pagination recovery", "      - name: omitted activity phase"],
    ["      - name: Verify native retest, project prefetch and Run execution impact set", "      - name: omitted phase"],
    ["      - name: Verify session and speculative project request isolation", "      - name: omitted session isolation phase"],
    ["    if: always()\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5", "    if: success()\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5"],
    ["    timeout-minutes: 45", "    continue-on-error: true\n    timeout-minutes: 45"],
    ["      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts",""],
    ["      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts","      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts\n      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts"],
    ["        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}","        if: ${{ !cancelled() && matrix.lane == 'semantic' }}"],
    ["        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}","        if: false"],
    ["        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}","        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        continue-on-error: true"],
    ["          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379","          SESSION_CACHE_TEST_REDIS_URL: redis://remote.invalid:6379"],
    ["          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts","          echo skipped"],
    ["      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts","      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts\n      - name: Other phase\n        run: echo extra"],
    ["      - name: Capture smoke evidence\n        if: always()","      - name: Capture smoke evidence\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}"],
    ["      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts","\n"],
    ["      - name: Capture smoke evidence","      - name: Verify session revocation and canonical expiry with disposable Redis\n        if: ${{ !cancelled() && matrix.lane == 'lifecycle' }}\n        working-directory: Tesbo-Backend-Nest\n        env:\n          SESSION_CACHE_TEST_REDIS_URL: redis://127.0.0.1:6379\n        run: |\n          # Run after browser evidence is retained; a failing-first Redis assertion\n          # must not prevent existing browser qualification or be suppressed.\n          npm test -- --runTestsByPath src/auth/session-revocation.redis.integration.spec.ts\n      - name: Capture smoke evidence"],
  ]) {
    assert.ok(workflow.includes(from));
    assert.throws(() => verifySmokeLaneContract(workflow.replace(from, to), smokeLaneGroups, smokeLaneHeader, smokeLaneGate));
  }
});

function verifySessionIsolationSelection(workflow) {
  const start = workflow.indexOf("      - name: Verify session and speculative project request isolation");
  assert.ok(start >= 0, "session isolation phase missing");
  const end = workflow.indexOf("\n      - name:", start);
  assert.ok(end > start, "session isolation phase boundary missing");
  const lines = workflow.slice(start, end).split("\n").map(line => line.trim());
  for (const required of [
  "selection='NAV-CACHE-(0[789]|10) '",
  "npx playwright test -c playwright.config.ts ui/navigation.spec.ts --project=ui -g \"$selection\" --list | tee \"$inventory\"",
  "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-07 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-08 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-09 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-10 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 4",
  "npx playwright test -c playwright.config.ts ui/navigation.spec.ts --project=ui --workers=1 --retries=0 --output=test-results-session-isolation -g \"$selection\""
]) {
    assert.equal(lines.filter(line => line === required).length, 1, "missing or duplicated session isolation contract: " + required);
  }
}

test("session isolation selection retains all four exact regressions with zero retries", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  assert.doesNotThrow(() => verifySessionIsolationSelection(workflow));
  for (const [from, to] of [
  [
    "selection='NAV-CACHE-(0[789]|10) '",
    "selection='NAV-CACHE-0[78] '"
  ],
  [
    "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-09 ' \"$inventory\")\" -eq 1",
    "# omitted 09"
  ],
  [
    "test \"$(grep -cE '^  \\[ui\\] › .*NAV-CACHE-10 ' \"$inventory\")\" -eq 1",
    "# omitted 10"
  ],
  [
    "test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 4",
    "test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 2"
  ],
  [
    "npx playwright test -c playwright.config.ts ui/navigation.spec.ts --project=ui --workers=1 --retries=0 --output=test-results-session-isolation -g \"$selection\"",
    "npx playwright test -c playwright.config.ts ui/navigation.spec.ts --project=ui --workers=1 --retries=1 --output=test-results-session-isolation -g \"$selection\""
  ]
]) {
    assert.ok(workflow.includes(from));
    assert.throws(() => verifySessionIsolationSelection(workflow.replace(from, to)));
  }
});

function verifyCommentReceiptSelection(workflow) {
  const marker = "      - name: Verify multipart comment receipt recovery";
  const start = workflow.indexOf(marker);
  assert.ok(start >= 0 && workflow.lastIndexOf(marker) === start);
  const end = workflow.indexOf("\n      - name:", start);
  assert.ok(end > start);
  const lines = workflow.slice(start, end).split("\n").map(line => line.trim());
  const requiredLines = [
  "selection='BUG-U-(91|92|95|118) '",
  "npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui -g \"$selection\" --list | tee \"$inventory\"",
  "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-91 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-92 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-95 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-118 ' \"$inventory\")\" -eq 1",
  "test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 4",
  "npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui --workers=1 --retries=0 --output=test-results-comment-receipt -g \"$selection\"",
  "PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report-comment-receipt"
];
  for (const required of requiredLines) {
    assert.equal(lines.filter(line => line === required).length, 1, "missing or duplicated comment receipt contract: " + required);
  }
  return requiredLines;
}

test("multipart receipt selection preserves exact native regression and positive and refusal controls", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const requiredLines = verifyCommentReceiptSelection(workflow);
  const start = workflow.indexOf("      - name: Verify multipart comment receipt recovery");
  const end = workflow.indexOf("\n      - name:", start);
  // Other smoke phases share inventory checks. Mutate only the intended phase,
  // not the first matching line anywhere in the workflow.
  const step = workflow.slice(start, end);
  for (const required of requiredLines) {
    const lines = step.split("\n");
    const index = lines.findIndex(line => line.trim() === required);
    assert.ok(index >= 0, "missing mutation target: " + required);
    const mutate = replacement => workflow.slice(0, start) +
      lines.map((line, i) => i === index ? replacement : line).join("\n") + workflow.slice(end);
    assert.throws(() => verifyCommentReceiptSelection(mutate("# omitted contract")), /missing or duplicated comment receipt contract/);
    assert.throws(() => verifyCommentReceiptSelection(mutate(lines[index] + "\n" + lines[index])), /missing or duplicated comment receipt contract/);
  }
});

function verifyBugFormLabelSelection(workflow) {
  const marker = "      - name: Verify defect report and edit form labels";
  const start = workflow.indexOf(marker);
  assert.ok(start >= 0 && workflow.lastIndexOf(marker) === start);
  const end = workflow.indexOf("\n      - name:", start);
  assert.ok(end > start);
  const lines = workflow.slice(start, end).split("\n").map(line => line.trim());
  const requiredLines = [
    "if: matrix.lane == 'lifecycle'",
    "PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report-bug-form-labels",
    "set -euo pipefail",
    "selection='BUG-U-(46|47|51|57|61|70) '",
    "npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui -g \"$selection\" --list | tee \"$inventory\"",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-46 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-47 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-51 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-57 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-61 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › .*BUG-U-70 ' \"$inventory\")\" -eq 1",
    "test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 6",
    "npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui --workers=1 --retries=0 --output=test-results-bug-form-labels -g \"$selection\""
  ];
  for (const required of requiredLines) {
    assert.equal(lines.filter(line => line === required).length, 1, "missing or duplicated defect label contract: " + required);
  }
  return requiredLines;
}

test("defect label selection includes all affected report and edit regressions with retained evidence", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const requiredLines = verifyBugFormLabelSelection(workflow);
  const start = workflow.indexOf("      - name: Verify defect report and edit form labels");
  const end = workflow.indexOf("\n      - name:", start);
  const step = workflow.slice(start, end);
  for (const required of requiredLines) {
    const lines = step.split("\n");
    const index = lines.findIndex(line => line.trim() === required);
    assert.ok(index >= 0);
    const mutate = replacement => workflow.slice(0, start) +
      lines.map((line, i) => i === index ? replacement : line).join("\n") + workflow.slice(end);
    assert.throws(() => verifyBugFormLabelSelection(mutate("# omitted contract")), /missing or duplicated defect label contract/);
    assert.throws(() => verifyBugFormLabelSelection(mutate(lines[index] + "\n" + lines[index])), /missing or duplicated defect label contract/);
  }
});

test("smoke report file gate refuses missing, empty, wrong-lane and unknown-lane evidence", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const marker = "          node --input-type=module <<'JS'\n";
  const step = workflow.split("      - name: Require retained smoke report files\n")[1].split("      - name: Capture smoke evidence\n")[0];
  const script = step.split(marker)[1].split("\n          JS\n")[0].split("\n").map(line => line.slice(10)).join("\n");
  const inventory = {"semantic":["ci","jira-credential","observability-disabled","observability-unset","observability-enabled","zyra","testcases","testcase-issue-keys","requirements"],"lifecycle":["ci","jira-credential","observability-disabled","observability-unset","observability-enabled","notifications","session-isolation","comment-receipt","bug-form-labels","bug-priority","dashboard-recovery","plan-recovery","admin","reports","matrix","result-change-api","result-change-ui","requirement-case-link","model-studio","kb","testcase-embedding-generation","kb-embeddings","schedules","activity","email","bulk-executions","mcp","approval","governed-changes","compatibility","native-retest","native-billing","testcase-cache","preview-disabled","preview-enabled"]};
  const run = (lane, files) => {
    const cwd = mkdtempSync(join(tmpdir(), "tesbo-smoke-evidence-"));
    try {
      for (const [name, content] of files) {
        const dir = join(cwd, "playwright-report-" + name);
        mkdirSync(dir);
        if (content === null) mkdirSync(join(dir, "index.html"));
        else writeFileSync(join(dir, "index.html"), content);
      }
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd, env: { ...process.env, SMOKE_LANE: lane }, encoding: "utf8"
      });
      assert.ifError(result.error);
      return result;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
  for (const [lane, names] of Object.entries(inventory)) {
    const files = names.map(name => [name, "synthetic report placeholder"]);
    assert.equal(run(lane, files).status, 0);
    for (const invalid of [files.slice(1), [[names[0], ""], ...files.slice(1)], [[names[0], null], ...files.slice(1)],
      ...(lane === "lifecycle" ? [files.filter(([name]) => name !== "activity"), files.filter(([name]) => name !== "session-isolation"), files.filter(([name]) => name !== "comment-receipt"), files.filter(([name]) => name !== "bug-form-labels"), files.filter(([name]) => name !== "bug-priority"), files.filter(([name]) => name !== "dashboard-recovery"), files.filter(([name]) => name !== "plan-recovery"), files.filter(([name]) => name !== "result-change-api"), files.filter(([name]) => name !== "result-change-ui"), files.filter(([name]) => name !== "requirement-case-link")] : [])]) {
      const result = run(lane, invalid);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Missing or empty smoke report/);
    }
    const other = lane === "semantic" ? "lifecycle" : "semantic";
    assert.notEqual(run(other, files).status, 0);
    assert.notEqual(run("unknown", files).status, 0);
  }
});


// A file in the smoke command is not evidence that a named regression is selected.
function verifyAutomationStatusSelection(workflow){
const begin="      - name: Verify existing native Run, execution, automation and evidence journeys\n";
const end="      - name: Verify fail-closed cache fixture commands\n";
const section=workflow.split(begin)[1]?.split(end)[0]??"";
const selected=(section.match(/^\s*selection="([^"]+)"$/m)?.[1]??"").split("|");
for(const title of ["AUT-20 every accepted wire status maps to a stored status","AUT-21 an unrecognised, missing, or over-long status is refused, never stored"]){
if(!selected.includes(title)||!section.includes(`grep -F '${title}' "$inventory"`)) throw Error("Missing automation status selection or collection guard: "+title);
}
if((section.match(/--workers=1 --retries=0 --output=test-results-compatibility/g)??[]).length!==2 || (section.match(/-g "\$selection"/g)??[]).length!==2 || !section.includes('-g "$selection" --list | tee "$inventory"')) throw Error("Missing collection or retry-zero execution");
}

test("automation status compatibility smoke selects both native controls and refuses missing inventory or retry-zero execution", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  verifyAutomationStatusSelection(workflow);
  for (const title of ["AUT-20 every accepted wire status maps to a stored status","AUT-21 an unrecognised, missing, or over-long status is refused, never stored"]) {
    assert.throws(() => verifyAutomationStatusSelection(workflow.replace("|" + title + "|", "|")), /Missing automation status/);
    assert.throws(() => verifyAutomationStatusSelection(workflow.replace(`grep -F '${title}' "$inventory"`, "echo omitted")), /Missing automation status/);
  }
  assert.throws(() => verifyAutomationStatusSelection(workflow.replace("--workers=1 --retries=0 --output=test-results-compatibility", "--workers=1 --retries=1 --output=test-results-compatibility")), /Missing collection/);
  assert.throws(() => verifyAutomationStatusSelection(workflow.replace(/(Verify existing native Run, execution, automation and evidence journeys[\s\S]*?)-g "\$selection" --list \| tee "\$inventory"/, '$1--list | tee "$inventory"')), /Missing collection/);
});

// Guard named KB browser coverage, not merely the presence of its spec file.
const kbStep = "      - name: Verify knowledge base restore and exact human review\n";
const kbRun = 'npx playwright test -c playwright.config.ts api/knowledge-base.spec.ts api/kb-files.spec.ts ui/knowledge-base.spec.ts --workers=10 --output=test-results-kb -g "$selection"';
const kbCollect = kbRun + ' --list > "$inventory"';
const kbIds = "for id in KBU-63 KBU-37b KBU-37e KBU-ROAD-01 KBU-ROAD-02 KBU-ROAD-03; do";
const kbCount = 'test "$(grep -Ec "^  \\\\[ui\\\\] › .* $id " "$inventory")" = 1';

const kbDocxCount = "test \"$(grep -cE '^  \\[api\\] › .*KBF-A-07 ' \"$inventory\")\" -eq 1";

function verifyKbTextRecoverySelection(workflow) {
  const section = workflow.split(kbStep)[1]?.split("\n      - name:")[0] ?? "";
  const script = section.split("\n        run: |\n")[1] ?? "";
  const lines = script.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const selection = lines[0]?.match(/^selection="([^"]+)"$/)?.[1];
  // Keep this small, pinned shell step straight-line. Presence and relative order
  // alone still accept an early exit or a disabled branch around the actual run.
  const expected = [
    'inventory="$(mktemp)"',
    "trap 'rm -f \"$inventory\"' EXIT",
    kbCollect,
    'cat "$inventory"',
    kbDocxCount,
    "grep -F 'KB-A-ARCH-01 project-shared architecture' \"$inventory\"",
    "grep -F 'KBU-ARCH-01 Architecture template' \"$inventory\"",
    kbIds, kbCount, "done", kbRun,
  ];
  if (!selection || !new RegExp(selection).test("KBU-63 an ordinary document keeps its editor, editable title, Save and Delete") ||
      !new RegExp(selection).test("KBF-A-07 extracts text from supported files") ||
      lines.length !== expected.length + 1 || expected.some((command, i) => lines[i + 1] !== command)) {
    throw new Error("Missing KBU-63 collection or execution contract");
  }
}

test("KB text-only editor recovery is selected and its inventory is mandatory", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  verifyKbTextRecoverySelection(workflow);
  const start = workflow.indexOf(kbStep);
  const end = workflow.indexOf("\n      - name:", start + 1) + 1;
  assert.ok(start >= 0 && end > start);
  const section = workflow.slice(start, end);
  for (const [from, to] of [
    ["KBU-6[3-9]", "KBU-6[4-9]"],
    ["KBF-A-07 |", ""],
    [kbDocxCount, "# " + kbDocxCount],
    [kbDocxCount, kbDocxCount.replace("-eq 1", "-eq 0")],
    [kbIds, kbIds.replace("KBU-63 ", "")],
    [kbCollect, kbCollect.replace('-g "$selection" ', "")],
    [kbCollect, "# " + kbCollect],
    [kbCount, "# " + kbCount],
    [kbCount, kbCount.replace("= 1", "= 0")],
    [kbRun + "\n", "# " + kbRun + "\n"],
    [kbRun + "\n", kbRun + " --list\n"],
    [kbRun + "\n", "exit 0\n          " + kbRun + "\n"],
    [kbRun + "\n", "if false; then\n          " + kbRun + "\n          fi\n"],
    [kbCollect, "exit 0\n          " + kbCollect],
  ]) {
    assert.equal(section.split(from).length, 2, "Mutation must target exactly one KB command");
    const changed = workflow.slice(0, start) + section.replace(from, () => to) + workflow.slice(end);
    assert.throws(() => verifyKbTextRecoverySelection(changed), /Missing KBU-63 collection or execution contract/);
  }
});


test("BUG-U-19b requires its own actual retry-zero result, not a green neighbor or collection alone", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const marker = "      - name: Verify defect priority pagination and retain exact execution\n";
  const section = workflow.split(marker)[1]?.split("\n      - name:")[0] ?? "";
  const collect = 'npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui -g "$selection" --list --reporter=list | tee "$inventory"';
  const run = 'npx playwright test -c playwright.config.ts ui/bugs.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-bug-priority -g "$selection"';
  const billing = "      - name: Verify billing API and UI against read-only Stripe CI fixture\n";
  const preview = "      - name: Verify requirement preview authorization with billing enabled and preview off/on\n";
  function verify(candidate) {
    const position = candidate.indexOf(marker);
    assert.ok(position >= 0 && candidate.indexOf(billing) > position && candidate.indexOf(preview) > position, "Priority regression must run before backend replacement");
    const part = candidate.split(marker)[1]?.split("\n      - name:")[0] ?? "";
    const commands = part.split("\n").map(line=>line.trim()).filter(Boolean);
    const index = commands.indexOf(collect);
    assert.ok(index >= 0 && commands.indexOf(run) > index);
    assert.equal(commands.filter(line=>line===collect).length, 1);
    assert.equal(commands.filter(line=>line===run).length, 1);
    assert.ok(commands.includes("selection='BUG-U-19b '"));
    assert.ok(commands.includes("priority_html_sha=\"$(sha256sum playwright-report-bug-priority/index.html | cut -d' ' -f1)\""));
    assert.ok(commands.includes("test \"$(sha256sum playwright-report-bug-priority/index.html | cut -d' ' -f1)\" = \"$priority_html_sha\""));
    assert.ok(commands.includes('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'));
    assert.ok(commands.includes('const execution = validatePriorityReport(JSON.parse(bytes));'));
    assert.ok(commands.includes('if (revision !== process.env.GITHUB_SHA) throw new Error("Execution revision changed");'));
    assert.ok(commands.some(line=>line.startsWith('writeFileSync("test-results-bug-priority/acceptance.json"')));
    assert.ok(!commands.some(line=>/^(exit|if false;|continue-on-error)/.test(line)));
  }
  verify(workflow);
  const misplaced = workflow.replace(marker + section + "\n", "").replace("      - name: Require retained smoke report files\n", marker + section + "\n      - name: Require retained smoke report files\n");
  assert.throws(() => verify(misplaced), /before backend replacement/);
  for (const [from, to] of [[collect, "# " + collect], [collect, collect.replace(" --reporter=list", "")], [run, run+" --list"], [run,"exit 0\n"+run], [run,run.replace("--retries=0","--retries=1")], ["selection='BUG-U-19b '","selection='BUG-U-19 '"], ['const execution = validatePriorityReport(JSON.parse(bytes));', '// omitted receipt validation']]) {
    assert.ok(section.includes(from));
    const mutated = workflow.replace(section, section.replace(from, to));
    assert.throws(()=>verify(mutated));
  }
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =",start);
  assert.ok(start>=0 && end>start);
  const verifier = section.slice(start,end).split("\n").map(line=>line.slice(10)).join("\n");
  const runReport = report => spawnSync(process.execPath, ["--input-type=module","-e",verifier+"\nvalidatePriorityReport(JSON.parse(process.argv[1]));",JSON.stringify(report)], {encoding:"utf8"});
  function fixture() { return {errors:[],stats:{expected:1,unexpected:0,flaky:0,skipped:0},suites:[{specs:[],suites:[{specs:[{title:"BUG-U-19b priority filtering from page two returns the matching defect and resets pagination",file:"ui/bugs.spec.ts",ok:true,tests:[{projectName:"ui",expectedStatus:"passed",status:"expected",results:[{status:"passed",retry:0,duration:23,errors:[],steps:["Prepare sixteen synthetic defects: one P1 and fifteen P2; verify stored identity and priority","Open List and navigate to page two; verify both pages cover exactly the stored defects","Select P1 while on page two; expect exactly the matching defect and no hidden page-two state","Select unmatched P0, then clear priority; expect the true empty state and the original first page"].map(title=>({title,duration:1}))}]}]}]}]}]};}
  assert.equal(runReport(fixture()).status,0);
  const mutants = [r=>r.suites=[],
    r=>r.stats.skipped=1,
    r=>r.errors.push({message:"error"}),
    r=>r.suites[0].suites[0].specs.push(r.suites[0].suites[0].specs[0]),
    r=>r.suites[0].suites[0].specs[0].title="BUG-U-19 neighbor",
    r=>r.suites[0].suites[0].specs[0].file="ui/other.spec.ts",
    r=>r.suites[0].suites[0].specs[0].tests[0].projectName="api",
    r=>r.suites[0].suites[0].specs[0].tests[0].expectedStatus="failed",
    r=>r.suites[0].suites[0].specs[0].tests[0].status="skipped",
    r=>r.suites[0].suites[0].specs[0].tests[0].results=[],
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].status="failed",
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].retry=1,
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].duration=0,
    r=>r.suites[0].suites[0].specs[0].tests[0].results.push({status:"passed",retry:1,duration:23}),
    r=>delete r.suites[0].suites[0].specs[0].tests[0].results[0].steps,
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].steps=[],
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].steps.splice(2,1),
    r=>{const steps=r.suites[0].suites[0].specs[0].tests[0].results[0].steps;steps[2]=steps[1];},
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].steps.reverse(),
    r=>delete r.suites[0].suites[0].specs[0].tests[0].results[0].steps[0].duration,
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].steps[0].error={message:"error"},
    r=>r.suites[0].suites[0].specs[0].tests[0].results[0].errors=[{message:"error"}],
    r=>delete r.suites[0].suites[0].specs[0].tests[0].results[0].errors];
  for(const mutate of mutants){const report=fixture();mutate(report);const result=runReport(report);assert.ifError(result.error);assert.notEqual(result.status,0);assert.match(result.stderr,/lacks a unique first-attempt passing UI execution/);}
});

test("DSH-U-38b/c/d recovery and denied/missing controls require distinct actual executions", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const marker = "      - name: Verify defect priority pagination and retain exact execution\n";
  const section = workflow.split(marker)[1]?.split("\n      - name:")[0] ?? "";
  const commands = section.split("\n").map(line => line.trim());
  const collect = 'npx playwright test -c playwright.config.ts ui/project-dashboard.spec.ts --project=ui -g "$dashboard_selection" --list --reporter=list | tee "$inventory"';
  const run = "PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-dashboard-recovery PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-dashboard-recovery/actual.json npx playwright test -c playwright.config.ts ui/project-dashboard.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-dashboard-recovery -g \"$dashboard_selection\"";
  const verify = candidate => {
    const lines = candidate.split("\n").map(line => line.trim());
    assert.ok(lines.includes("dashboard_selection='DSH-U-38[bcd] |recent results distinguish skipped and pending, and severity rows reopen the same bug scope|a mismatched roadmap stays hidden, retry opens the pinned revision, multiple plans require a choice'"));
    assert.equal(lines.filter(line => line === collect).length, 1);
    assert.equal(lines.filter(line => line === run).length, 1);
    assert.ok(lines.indexOf(collect) < lines.indexOf(run));
    assert.ok(lines.includes("test \"$(grep -cE '^  \\[ui\\] › .*DSH-U-38b ' \"$inventory\")\" -eq 1"));
    assert.ok(lines.includes("test \"$(grep -cE '^  \\[ui\\] › .*DSH-U-38c ' \"$inventory\")\" -eq 1"));
    assert.ok(lines.includes("test \"$(grep -cE '^  \\[ui\\] › .*DSH-U-38d ' \"$inventory\")\" -eq 3"));
    assert.ok(lines.includes("test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 7"));
    assert.ok(lines.includes("test \"$(grep -cF 'a mismatched roadmap stays hidden, retry opens the pinned revision, multiple plans require a choice' \"$inventory\")\" -eq 1"));
    assert.ok(lines.includes("test \"$(grep -cF 'recent results distinguish skipped and pending, and severity rows reopen the same bug scope' \"$inventory\")\" -eq 1"));
    assert.ok(lines.includes("const executions = validateDashboardReport(JSON.parse(dashboardBytes));"));
    assert.ok(lines.some(line => line.startsWith('writeFileSync("test-results-dashboard-recovery/acceptance.json"')));
  };
  verify(section);
  for (const [from,to] of [["a mismatched roadmap stays hidden, retry opens the pinned revision, multiple plans require a choice","omitted roadmap title"],[collect,"# "+collect],[collect,collect.replace(" --reporter=list", "")],[run,run+" --list"],[run,run.replace("--retries=0","--retries=1")],["const executions = validateDashboardReport(JSON.parse(dashboardBytes));","// omitted validation"]]) {
    assert.throws(() => verify(section.replace(from,to)));
  }
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =", start);
  assert.ok(start>=0 && end>start);
  const verifier = section.slice(start,end).split("\n").map(line=>line.slice(10)).join("\n");
  const titles = ["DSH-U-38d an unavailable dashboard summary preserves the project and retries without showing stale counts","DSH-U-38d a 403 dashboard summary still returns to the projects list","DSH-U-38d a 404 dashboard summary still returns to the projects list", "recent results distinguish skipped and pending, and severity rows reopen the same bug scope", "DSH-U-38b a failing recent activity panel does not send the user back to the list", "DSH-U-38c a failing recent runs panel does not send the user back to the list", "a mismatched roadmap stays hidden, retry opens the pinned revision, multiple plans require a choice"];
  const severitySteps = ["Prepare and independently read back the isolated project, run and complete defect population", "Open Project Home; see the saved run's skipped and pending results and the full row fits", "Distinguish visually equivalent run choices without changing their destinations", "Follow High (2); see exactly the open and reopened High defects", "Follow Not selected (1); verify only the open untriaged defect before and after refresh", "Clear all; restore all six defects and verify that navigation did not change persisted records"];
  const report = () => ({errors:[],stats:{expected:7,unexpected:0,flaky:0,skipped:0},suites:[{specs:titles.map(title=>({title,file:"ui/project-dashboard.spec.ts",ok:true,tests:[{projectName:"ui",expectedStatus:"passed",status:"expected",results:[{status:"passed",retry:0,duration:23,errors:[],...(title===titles[3]?{steps:severitySteps.map(title=>({title,duration:12}))}:{})}]}]}))}]});
  const runReport = value => spawnSync(process.execPath, ["--input-type=module","-e",verifier+"\nvalidateDashboardReport(JSON.parse(process.argv[1]));",JSON.stringify(value)], {encoding:"utf8"});
  assert.equal(runReport(report()).status,0);
  for(const mutate of [r=>r.suites[0].specs.pop(),r=>{r.suites[0].specs.pop();r.stats.expected=6;},r=>r.suites[0].specs[6].title=titles[3],r=>r.suites[0].specs[6].tests[0].results[0].retry=1,r=>{r.suites[0].specs.splice(4,1);r.stats.expected=6;},r=>{r.suites[0].specs.splice(5,1);r.stats.expected=6;},r=>{r.suites[0].specs.splice(4,2);r.stats.expected=5;},r=>r.suites[0].specs[4].title=titles[5],r=>r.suites[0].specs[5].tests[0].projectName="api",r=>delete r.suites[0].specs[3].tests[0].results[0].steps,r=>r.suites[0].specs[3].tests[0].results[0].steps.pop(),r=>r.suites[0].specs[3].tests[0].results[0].steps.splice(2,1),r=>r.suites[0].specs[3].tests[0].results[0].steps[1].title=severitySteps[0],r=>r.suites[0].specs[3].tests[0].results[0].steps.reverse(),r=>r.suites[0].specs[3].tests[0].results[0].steps[0].error={message:"error"},r=>r.suites[0].specs[1].title=titles[0],r=>r.stats.skipped=1,r=>r.suites[0].specs[0].tests[0].results[0].retry=1,r=>r.suites[0].specs[0].tests[0].results[0].status="failed",r=>r.suites[0].specs[0].file="ui/other.spec.ts",r=>r.suites[0].specs[0].tests[0].results[0].errors=[{message:"error"}],r=>delete r.suites[0].specs[0].tests[0].results[0].errors]){
    const candidate=report();mutate(candidate);const result=runReport(candidate);assert.ifError(result.error);assert.notEqual(result.status,0);assert.match(result.stderr,/lack seven distinct first-attempt passing UI executions/);
  }
});


// Reuse the exact mandatory UI evidence validator for the Plan recovery cohort.
function verifyPlanRecoverySelection(workflow) {
  const section = workflow.split("      - name: Verify defect priority pagination and retain exact execution\n")[1]?.split("\n      - name:")[0] ?? "";
  const lines = section.split("\n").map(line => line.trim());
  const required = ["plan_selection='plan detail (retains edit and retries unavailable (runs|summary) without redirecting|retries a transient primary read without inventing a missing plan|retains the existing redirect for a primary (403|404))|plan list (stays in project and preserves create draft through unsuccessful retries|labels cached rows after a failed revisit and recognizes confirmed empty on retry|retires a held read after a refused workspace switch and enables a fresh retry|preserves the existing redirect for access refusal (403|404) and purges the warm cache|prevents duplicate creation and opens the acknowledged plan|preserves draft after unconfirmed creation and requires list review|allows correction after definite rejection but gates uncertain repeat creation|verifies uncertain deletion by exact identity without resurrecting rows)'","npx playwright test -c playwright.config.ts ui/plans.spec.ts --project=ui -g \"$plan_selection\" --list --reporter=list | tee \"$inventory\"","test \"$(grep -cE '^  \\[ui\\] › .*plan detail ' \"$inventory\")\" -eq 5","test \"$(grep -cE '^  \\[ui\\] › .*plan list ' \"$inventory\")\" -eq 9","test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 14","PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-plan-recovery PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-plan-recovery/actual.json npx playwright test -c playwright.config.ts ui/plans.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-plan-recovery -g \"$plan_selection\"","test \"$(sha256sum playwright-report-dashboard-recovery/index.html | cut -d' ' -f1)\" = \"$dashboard_html_sha\"","const planExecutions = validatePlanReport(JSON.parse(planBytes));"];
  let previous = -1;
  for (const command of required) {
    const index = lines.indexOf(command);
    if (index <= previous || lines.lastIndexOf(command) !== index) throw Error("AC-052 mandatory Plan recovery selection or execution missing: " + command);
    previous = index;
  }
  if (!lines.some(line => line.startsWith('writeFileSync("test-results-plan-recovery/acceptance.json"')) ||
      !workflow.includes('"dashboard-recovery","plan-recovery","admin"')) throw Error("AC-052 mandatory Plan recovery receipt or report missing");
  return section;
}
test("AC-052 recovery requires all fourteen selected Plan UI executions and retained evidence", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const section = verifyPlanRecoverySelection(workflow);
  const collect = "npx playwright test -c playwright.config.ts ui/plans.spec.ts --project=ui -g \"$plan_selection\" --list --reporter=list | tee \"$inventory\"";
  const run = "PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-plan-recovery PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-plan-recovery/actual.json npx playwright test -c playwright.config.ts ui/plans.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-plan-recovery -g \"$plan_selection\"";
  for (const [from, to] of [["test \"$(grep -cE '^  \\[ui\\] › .*plan list ' \"$inventory\")\" -eq 9", "echo omitted list control"],[collect, "# " + collect], [run, run + " --list"], [run, run.replace("--retries=0", "--retries=1")], ["test \"$(grep -cE '^  \\[ui\\] › ' \"$inventory\")\" -eq 14", "echo omitted"], ["const planExecutions = validatePlanReport(JSON.parse(planBytes));", "// omitted validation"], ['"dashboard-recovery","plan-recovery","admin"', '"dashboard-recovery","admin"']]) {
    assert.throws(() => verifyPlanRecoverySelection(workflow.replace(from, () => to)), /AC-052 mandatory Plan recovery/);
  }
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =", start);
  assert.ok(start >= 0 && end > start);
  const verifier = section.slice(start, end).split("\n").map(line => line.slice(10)).join("\n");
  const titles = ["plan detail retains edit and retries unavailable runs without redirecting","plan detail retains edit and retries unavailable summary without redirecting","plan detail retries a transient primary read without inventing a missing plan","plan detail retains the existing redirect for a primary 403","plan detail retains the existing redirect for a primary 404","plan list stays in project and preserves create draft through unsuccessful retries","plan list labels cached rows after a failed revisit and recognizes confirmed empty on retry","plan list retires a held read after a refused workspace switch and enables a fresh retry","plan list preserves the existing redirect for access refusal 403 and purges the warm cache","plan list preserves the existing redirect for access refusal 404 and purges the warm cache","plan list prevents duplicate creation and opens the acknowledged plan","plan list preserves draft after unconfirmed creation and requires list review","plan list allows correction after definite rejection but gates uncertain repeat creation","plan list verifies uncertain deletion by exact identity without resurrecting rows"];
  const fixture = () => ({errors:[],stats:{expected:14,unexpected:0,flaky:0,skipped:0},suites:[{specs:titles.map(title=>({title,file:"ui/plans.spec.ts",ok:true,tests:[{projectName:"ui",expectedStatus:"passed",status:"expected",results:[{status:"passed",retry:0,duration:23,errors:[]}]}]}))}]});
  const runReport = value => spawnSync(process.execPath, ["--input-type=module","-e",verifier+"\nvalidatePlanReport(JSON.parse(process.argv[1]));",JSON.stringify(value)], {encoding:"utf8"});
  assert.equal(runReport(fixture()).status,0);
  for(const mutate of [r=>r.suites[0].specs.pop(),r=>r.suites[0].specs[9].title=titles[8],r=>r.suites[0].specs[7].tests[0].results[0].retry=1,r=>r.suites[0].specs[1].title=titles[0],r=>r.stats.skipped=1,r=>r.suites[0].specs[0].tests[0].results[0].retry=1,r=>r.suites[0].specs[0].tests[0].results[0].status="failed",r=>r.suites[0].specs[0].file="ui/other.spec.ts",r=>r.suites[0].specs[0].tests[0].results[0].errors=[{message:"error"}],r=>delete r.suites[0].specs[0].tests[0].results[0].errors]){
    const candidate=fixture();mutate(candidate);const result=runReport(candidate);assert.ifError(result.error);assert.notEqual(result.status,0);assert.match(result.stderr,/AC-052 lacks fourteen distinct first-attempt passing Plan UI executions/);
  }
});

test("mandatory UI report metadata binds each actual cohort to checkout, run and attempt", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const config = readFileSync(new URL("../e2e/playwright.config.ts", import.meta.url), "utf8");
  const section = workflow.split("      - name: Verify defect priority pagination and retain exact execution\n")[1].split("\n      - name:")[0];
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =", start);
  assert.ok(start >= 0 && end > start);
  const verifier = section.slice(start, end).split("\n").map(line => line.slice(10)).join("\n");
  const identity = { revision: "a".repeat(40), tree: "b".repeat(40), runId: "123", runAttempt: "2" };
  const run = (report, expected) => spawnSync(process.execPath, ["--input-type=module", "-e", verifier+"\nvalidateReportProvenance(...JSON.parse(process.argv[1]));", JSON.stringify([report, expected])], {encoding:"utf8"});
  const lines = section.split("\n").map(line => line.trim());
  const treeAssignment = "TESBO_MANDATORY_REPORT_TREE=\"$(git rev-parse 'HEAD^{tree}')\"";
  const treeExport = "export TESBO_MANDATORY_REPORT_TREE";
  const treeIndex = lines.indexOf(treeAssignment);
  assert.ok(treeIndex >= 0 && lines[treeIndex + 1] === treeExport);
  const captureTree = lines.slice(treeIndex, treeIndex + 2).join("\n");
  const failedTree = spawnSync("bash", ["-c", "set -euo pipefail\ngit() { return 7; }\n" + captureTree + "\necho unexpectedly-continued"], {encoding:"utf8"});
  assert.ifError(failedTree.error);
  assert.equal(failedTree.status, 7);
  assert.doesNotMatch(failedTree.stdout, /unexpectedly-continued/);
  const goodTree = spawnSync("bash", ["-c", "set -euo pipefail\ngit() { printf '%s' example-tree; }\n" + captureTree + "\nbash -c 'test \"$TESBO_MANDATORY_REPORT_TREE\" = example-tree'"], {encoding:"utf8"});
  assert.ifError(goodTree.error);
  assert.equal(goodTree.status, 0, goodTree.stderr);
  for (const [cohort, file, bytes, outcome] of [["bug-priority","ui/bugs.spec.ts","bytes","const execution ="],["dashboard-recovery","ui/project-dashboard.spec.ts","dashboardBytes","const executions ="],["plan-recovery","ui/plans.spec.ts","planBytes","const planExecutions ="],["result-change-api","api/reports.spec.ts","reportsApiBytes","const reportApiExecutions ="],["result-change-ui","ui/reports.spec.ts","reportsUiBytes","const reportUiExecutions ="],["requirement-case-link","ui/requirements.spec.ts","requirementBytes","const requirementExecutions ="]]) {
    const expected = {...identity, cohort};
    const fixture = () => ({config:{metadata:{tesboMandatoryEvidence:{...expected}}}});
    const good = run(fixture(), expected);
    assert.ifError(good.error); assert.equal(good.status, 0, good.stderr);
    const mutants = [r=>delete r.config, r=>delete r.config.metadata, r=>delete r.config.metadata.tesboMandatoryEvidence,
      ...Object.keys(expected).map(key=>r=>delete r.config.metadata.tesboMandatoryEvidence[key]),
      ...Object.keys(expected).map(key=>r=>{r.config.metadata.tesboMandatoryEvidence[key]="wrong";}),
      r=>{r.config.metadata.tesboMandatoryEvidence.runAttempt=2;}];
    for (const mutate of mutants) {
      const report=fixture(); mutate(report); const bad=run(report,expected);
      assert.ifError(bad.error); assert.notEqual(bad.status,0); assert.match(bad.stderr,/Mandatory UI report provenance mismatch/);
    }
    const invalid=run(fixture(),{...expected,runId:""});
    assert.ifError(invalid.error); assert.notEqual(invalid.status,0);
    const invocation=lines.findIndex(line=>line.includes(file) && line.includes("--reporter=list,html,json"));
    assert.ok(invocation>0);
    assert.equal(lines[invocation-1],"export TESBO_MANDATORY_REPORT_COHORT="+cohort);
    assert.equal(lines[invocation+1],"unset TESBO_MANDATORY_REPORT_COHORT");
    const check=lines.indexOf('validateReportProvenance(JSON.parse('+bytes+'), { ...expected, cohort: "'+cohort+'" });');
    assert.ok(check>invocation && check<lines.findIndex(line=>line.startsWith(outcome)));
  }
  assert.match(config,/metadata:\s*\{\s*tesboMandatoryEvidence:/);
  for (const [key, env] of [["revision","GITHUB_SHA"],["tree","TESBO_MANDATORY_REPORT_TREE"],["runId","GITHUB_RUN_ID"],["runAttempt","GITHUB_RUN_ATTEMPT"],["cohort","TESBO_MANDATORY_REPORT_COHORT"]]) {
    assert.ok(config.includes(key+": process.env."+env));
  }
});

test("Reports mandatory cohorts require exact selected API identities, UI steps and first-attempt receipts", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const section = workflow.split("      - name: Verify defect priority pagination and retain exact execution\n")[1].split("\n      - name:")[0];
  const apiTitles = ["RPT-A-31 the trend delta compares the newest run in the window against the oldest", "RPT-A-34 the AI summary names the flaky suite, the coverage gap and the trend direction", "RPT-A-57 the execution export is the execution report, row for row", "RPT-A-58 the export carries the tab's filter, not the whole project", "RPT-A-59 the traceability export matches the matrix row for row"];
  const tags = ['tesbo.testId("TES-TC-491")', 'tesbo.testId("TES-TC-494")', 'tesbo.testId("TES-TC-1200")', 'tesbo.testId("TES-TC-1201")', 'tesbo.testId("TES-TC-1202")'];
  const uiTitle = "result-change findings explain recorded evidence and open the exact current test case";
  const recoveryTitle = "execution coverage and traceability identify their actual evidence and preserve a failed search";
  const executionTitle = "RPT-U-06 the Execution Report's filter travels with its export";
  const executionTag = 'tesbo.testId("TES-TC-1365")';
  const navigationTitle = "RPT-U-03 switching tabs switches what gets exported";
  const navigationTag = 'tesbo.testId("TES-TC-1362")';
  const navigationSteps = ["Verify keyboard selection and both export formats for every report view"];
  const executionSteps = ["Explain overlapping tag-group counts without claiming distinct executions or changing export scope", "Keep the selected execution scope when an older request completes and retry an unavailable report", "Retire the report and its export during an unconfirmed authority transition, then recover"];
  const recoverySteps = ["Verify each headline reflects its own inventory and retries without losing the selected run", "Distinguish same-name persisted run and bug targets without changing row identities", "Verify unavailable traceability retains search, retries and opens the exact case"];
  const uiSteps = ["Seed isolated run histories and verify persisted results", "Verify overview and trends use rated endpoints and percentage points", "Verify run-status pairs and exact case navigation"];
  const expectedCommands = [
    "report_api_selection='" + [...apiTitles.slice(0,2), "RPT-A-57 the execution export", "RPT-A-58 the export carries", "RPT-A-59 the traceability export"].join("|") + "'",
    "report_ui_selection='" + [uiTitle,recoveryTitle,"RPT-U-06 the Execution Report",navigationTitle].join("|") + "'",
    'test "$(grep -cE \'^  \\[api\\] › .*RPT-A-31 the trend delta\' "$inventory")" -eq 1',
    'test "$(grep -cE \'^  \\[api\\] › .*RPT-A-34 the AI summary\' "$inventory")" -eq 1',
    "test \"$(grep -cF 'RPT-A-57 the execution export' \"$inventory\")\" -eq 1",
    "test \"$(grep -cF 'RPT-A-58 the export carries' \"$inventory\")\" -eq 1",
    "test \"$(grep -cF 'RPT-A-59 the traceability export' \"$inventory\")\" -eq 1",
    'test "$(grep -cE \'^  \\[api\\] › \' "$inventory")" -eq 5',
    "test \"$(grep -cF '" + uiTitle + "' \"$inventory\")\" -eq 1",
    "test \"$(grep -cF '" + recoveryTitle + "' \"$inventory\")\" -eq 1",
    "test \"$(grep -cF 'RPT-U-06 the Execution Report' \"$inventory\")\" -eq 1",
    "test \"$(grep -cF '" + navigationTitle + "' \"$inventory\")\" -eq 1",
    'test "$(grep -cE \'^  \\[ui\\] › ui/reports\\.spec\\.ts:\' "$inventory")" -eq 4',
    'PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-result-change-api PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-result-change-api/actual.json npx playwright test -c playwright.config.ts api/reports.spec.ts --project=api --workers=10 --retries=0 --reporter=list,html,json --output=test-results-result-change-api -g "$report_api_selection"',
    'PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-result-change-ui PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-result-change-ui/actual.json npx playwright test -c playwright.config.ts ui/reports.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-result-change-ui -g "$report_ui_selection"',
    "const reportApiExecutions = validateResultChangeApiReport(JSON.parse(reportsApiBytes));",
    "const reportUiExecutions = validateResultChangeUiReport(JSON.parse(reportsUiBytes));"
  ];
  const verify = text => {
    const lines = text.split("\n").map(line => line.trim());
    for (const expected of expectedCommands) assert.equal(lines.filter(line => line === expected).length, 1, expected);
    for (const cohort of ["api","ui"]) {
      const selection = '$report_' + cohort + '_selection';
      const collect = 'npx playwright test -c playwright.config.ts ' + cohort + '/reports.spec.ts --project=' + cohort + ' -g "' + selection + '" --list --reporter=list | tee "$inventory"';
      assert.equal(lines.filter(line => line === collect).length, 1);
      assert.ok(lines.indexOf(collect) < lines.findIndex(line => line.includes("PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-result-change-" + cohort)));
      assert.ok(lines.some(line => line.startsWith('writeFileSync("test-results-result-change-' + cohort + '/acceptance.json"')));
    }
  };
  verify(section);
  for (const command of expectedCommands) assert.throws(() => verify(section.replace(command, () => "# omitted " + command)));
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =", start);
  assert.ok(start >= 0 && end > start);
  const verifier = section.slice(start, end).split("\n").map(line => line.slice(10)).join("\n");
  const fixture = (project, titles) => ({
    errors:[], stats:{expected:titles.length, unexpected:0, flaky:0, skipped:0},
    suites:[{specs:titles.map((title,i)=>({title,file:project+"/reports.spec.ts",tags:project==="api"?[tags[i]]:title===executionTitle?[executionTag]:title===navigationTitle?[navigationTag]:[],ok:true,tests:[{projectName:project,expectedStatus:"passed",status:"expected",results:[{status:"passed",retry:0,duration:23,errors:[],...(project==="ui"?{steps:(title===uiTitle?uiSteps:title===recoveryTitle?recoverySteps:title===executionTitle?executionSteps:navigationSteps).map(title=>({title,duration:1}))}:{})}]}]}))}]
  });
  const run = (project, report) => spawnSync(process.execPath, ["--input-type=module", "-e", verifier+"\nvalidateResultChange"+(project==="api"?"Api":"Ui")+"Report(JSON.parse(process.argv[1]));", JSON.stringify(report)], {encoding:"utf8"});
  for (const [project, titles] of [["api",apiTitles],["ui",[uiTitle,recoveryTitle,executionTitle,navigationTitle]]]) {
    const good = run(project,fixture(project,titles)); assert.ifError(good.error); assert.equal(good.status,0,good.stderr);
    // Required literals are necessary, but a second distinct native case ID must not be accepted.
    const taggedIndex = project === "api" ? 0 : 2;
    const expectedMarker = project === "api" ? tags[0] : executionTag;
    const conflictingMarker = project === "api" ? tags[1] : navigationTag;
    const markerSets = [
      [[expectedMarker], true],
      [[expectedMarker, "category"], true],
      [[expectedMarker, expectedMarker.replace(/"/g, "'")], true],
      [[expectedMarker, "@" + expectedMarker], true],
      [[expectedMarker, expectedMarker], false],
      [[conflictingMarker], false],
      [[expectedMarker, conflictingMarker], false],
      [[conflictingMarker, expectedMarker], false],
      [[expectedMarker, conflictingMarker.replace(/"/g, "'")], false],
      [[expectedMarker, conflictingMarker.replace("(", "( ").replace(")", " )")], false],
      [[expectedMarker, "@" + conflictingMarker], false],
      [[expectedMarker, 42], false]
    ];
    for (const [markers, accepted] of markerSets) {
      const report = fixture(project, titles);
      report.suites[0].specs[taggedIndex].tags = markers;
      const result = run(project, report);
      assert.ifError(result.error);
      assert.equal(result.status === 0, accepted, project + " marker identity: " + JSON.stringify(markers));
    }
    for (const mutate of [
      r=>r.suites[0].specs.pop(), r=>r.suites[0].specs.push(r.suites[0].specs[0]),
      r=>r.suites[0].specs[0].title="similar but unselected", r=>r.suites[0].specs[0].file=project+"/other.spec.ts",
      r=>r.stats.skipped=1, r=>r.stats.flaky=1, r=>r.suites[0].specs[0].tests[0].projectName=project==="api"?"ui":"api",
      r=>r.suites[0].specs[0].tests[0].results[0].retry=1, r=>r.suites[0].specs[0].tests[0].results[0].status="failed",
      r=>r.suites[0].specs[0].tests[0].results[0].errors=[{message:"error"}],
      ...(project==="api"?[r=>r.suites[0].specs[0].tags=[],r=>r.suites[0].specs[0].tags=[tags[1]],r=>r.suites[0].specs[0].tags=[tags[0],tags[0]],r=>r.suites[0].specs[2].tags=[tags[3]],r=>r.suites[0].specs[4].tags=[],r=>r.suites[0].specs[4].tags=[tags[3]],r=>r.suites[0].specs[4].tags=[tags[4],tags[4]],r=>{r.suites[0].specs.pop();r.stats.expected=4;}]:[
        r=>delete r.suites[0].specs[0].tests[0].results[0].steps,
        r=>r.suites[0].specs[0].tests[0].results[0].steps.pop(),
        r=>r.suites[0].specs[0].tests[0].results[0].steps.reverse(),
        r=>delete r.suites[0].specs[1].tests[0].results[0].steps,
        r=>r.suites[0].specs[1].tests[0].results[0].steps.pop(),
        r=>r.suites[0].specs[1].tests[0].results[0].steps.reverse(),
        r=>r.suites[0].specs[1].tests[0].results[0].steps.splice(1,1),
        r=>r.suites[0].specs[1].tests[0].results[0].steps[1].error={message:"recognition failed"},
        r=>r.suites[0].specs[1].tests[0].results[0].steps[0].title="unrelated recovery",
        r=>r.suites[0].specs[1].tests[0].results[0].steps[0].error={message:"error"},
        r=>{r.suites[0].specs.pop();r.stats.expected=2;},
        r=>{r.suites[0].specs.shift();r.stats.expected=2;},
        r=>r.suites[0].specs[2].tags=[],
        r=>r.suites[0].specs[2].tags=[executionTag,executionTag],
        r=>r.suites[0].specs[2].tests[0].results[0].steps=[],
        r=>r.suites[0].specs[2].tests[0].results[0].steps.pop(),
        r=>r.suites[0].specs[2].tests[0].results[0].steps.shift(),
        r=>{const steps=r.suites[0].specs[2].tests[0].results[0].steps; [steps[0],steps[1]]=[steps[1],steps[0]];},
        r=>r.suites[0].specs[2].tests[0].results[0].steps[0].error={message:"error"},
        r=>r.suites[0].specs[2].tests[0].results[0].steps.reverse(),
        r=>r.suites[0].specs[2].tests[0].results[0].steps[1].error={message:"error"},
        r=>r.suites[0].specs[2].tests[0].results[0].steps[0].title="unrelated execution scope",
        r=>{r.suites[0].specs.pop();r.stats.expected=3;},
        r=>r.suites[0].specs[3].tags=[],
        r=>r.suites[0].specs[3].tags=[executionTag],
        r=>r.suites[0].specs[3].tags=[navigationTag,navigationTag],
        r=>r.suites[0].specs[3].tests[0].results[0].steps=[],
        r=>r.suites[0].specs[3].tests[0].results[0].steps[0].title="unrelated navigation",
        r=>r.suites[0].specs[3].tests[0].results[0].steps[0].error={message:"error"}
      ])
    ]) {
      const report=fixture(project,titles); mutate(report); const bad=run(project,report); assert.ifError(bad.error); assert.notEqual(bad.status,0); assert.match(bad.stderr,/Reports lacks/);
    }
  }
});

test("merged REQ-U-02 linked-case navigation has its own actual UI receipt", () => {
  const workflow = readFileSync(new URL("../.github/workflows/smoke-security-quality.yml", import.meta.url), "utf8");
  const section = workflow.split("      - name: Verify defect priority pagination and retain exact execution\n")[1].split("\n      - name:")[0];
  const title = "REQ-U-02 linked cases and AI test preparation are independent; the count opens the exact cases";
  const commands = [
    "requirement_selection='" + title + "'",
    'npx playwright test -c playwright.config.ts ui/requirements.spec.ts --project=ui -g "$requirement_selection" --list --reporter=list | tee "$inventory"',
    'test "$(grep -cF "$requirement_selection" "$inventory")" -eq 1',
    'PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report-requirement-case-link PLAYWRIGHT_JSON_OUTPUT_FILE=test-results-requirement-case-link/actual.json npx playwright test -c playwright.config.ts ui/requirements.spec.ts --project=ui --workers=1 --retries=0 --reporter=list,html,json --output=test-results-requirement-case-link -g "$requirement_selection"',
    "const requirementExecutions = validateRequirementCaseLinkReport(JSON.parse(requirementBytes));"
  ];
  const verify = text => {
    const lines = text.split("\n").map(line => line.trim());
    for (const cmd of commands) assert.equal(lines.filter(line => line === cmd).length,1,cmd);
    assert.ok(lines.indexOf(commands[1])<lines.indexOf(commands[3]));
    assert.ok(lines.some(line=>line.startsWith('writeFileSync("test-results-requirement-case-link/acceptance.json"')));
  };
  verify(section);
  for(const command of commands) assert.throws(()=>verify(section.replace(command,()=>"# omitted "+command)));
  const start = section.indexOf("          function validatePriorityReport(report) {");
  const end = section.indexOf("\n          const bytes =", start);
  assert.ok(start>=0 && end>start);
  const verifier=section.slice(start,end).split("\n").map(line=>line.slice(10)).join("\n");
  const fixture=()=>({errors:[],stats:{expected:1,unexpected:0,flaky:0,skipped:0},suites:[{specs:[{title,file:"ui/requirements.spec.ts",ok:true,tests:[{projectName:"ui",expectedStatus:"passed",status:"expected",results:[{status:"passed",retry:0,duration:23,errors:[]}]}]}]}]});
  const run = report=>spawnSync(process.execPath,["--input-type=module","-e",verifier+"\nvalidateRequirementCaseLinkReport(JSON.parse(process.argv[1]));",JSON.stringify(report)],{encoding:"utf8"});
  const good=run(fixture());assert.ifError(good.error);assert.equal(good.status,0,good.stderr);
  for(const mutate of [r=>r.suites[0].specs.pop(),r=>r.suites[0].specs[0].title="REQ-U-coverage neighboring case",r=>r.stats.skipped=1,r=>r.stats.flaky=1,r=>r.suites[0].specs[0].tests[0].results[0].retry=1,r=>r.suites[0].specs[0].tests[0].results[0].status="failed",r=>r.suites[0].specs[0].tests[0].results[0].errors=[{message:"error"}]]) {
    const report=fixture();mutate(report);const bad=run(report);assert.ifError(bad.error);assert.notEqual(bad.status,0);assert.match(bad.stderr,/REQ-U-02 lacks/);
  }
});
