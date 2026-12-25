// Editable, human-owned result fields. No persisted draft or new authority.
export type ExecutionResultDraft = {
  status: string;
  actualResult: string;
  assigneeId: string;
};

export function executionResultDraft(record: {
  status?: string | null;
  actualResult?: string | null;
  assigneeId?: string | null;
}): ExecutionResultDraft {
  return {
    status: record.status || "Untested",
    actualResult: record.actualResult || "",
    assigneeId: record.assigneeId || "",
  };
}

export function sameExecutionResult(a: ExecutionResultDraft, b: ExecutionResultDraft): boolean {
  return a.status === b.status && a.actualResult === b.actualResult && a.assigneeId === b.assigneeId;
}

// A defect association is a separate decision. It must not commit an observation,
// discard valid unfinished work, or silently rebase over someone else's result.
export function reconcileExecutionResult(
  previous: ExecutionResultDraft,
  draft: ExecutionResultDraft,
  refreshed: ExecutionResultDraft,
): { draft: ExecutionResultDraft; conflict: boolean } {
  if (sameExecutionResult(previous, draft)) return { draft: refreshed, conflict: false };
  if (sameExecutionResult(draft, refreshed)) return { draft: refreshed, conflict: false };
  return { draft, conflict: !sameExecutionResult(previous, refreshed) };
}

type ExecutionIdentity = { id: string; cycleItemId: string; testcaseId: string };
type SavedExecution = ExecutionIdentity & { status: string; actualResult: string | null; assigneeId: string | null };

// A 2xx response is not evidence that the intended, complete saved row was returned.
export function selectRefreshedExecution<T extends SavedExecution>(
  rows: readonly T[] | undefined,
  expected: ExecutionIdentity,
): T | undefined {
  if (!Array.isArray(rows)) return undefined;
  const matches = rows.filter(row => row && row.id === expected.id);
  if (matches.length !== 1) return undefined;
  const row = matches[0];
  if (!expected.cycleItemId || !expected.testcaseId ||
      row.cycleItemId !== expected.cycleItemId || row.testcaseId !== expected.testcaseId ||
      !["Untested", "Passed", "Failed", "Skipped", "Blocked", "Retest"].includes(row.status) ||
      (row.actualResult !== null && typeof row.actualResult !== "string") ||
      (row.assigneeId !== null && (typeof row.assigneeId !== "string" || !row.assigneeId.trim()))) return undefined;
  return row;
}

// Initial entry has a route identity, but no previously verified saved-row identity.
export function selectInitialExecution<T extends SavedExecution>(
  rows: readonly T[] | undefined,
  executionId: string,
): T | undefined {
  if (!Array.isArray(rows) || typeof executionId !== "string" || !executionId.trim()) return undefined;
  const matches = rows.filter(row => row && row.id === executionId);
  if (matches.length !== 1) return undefined;
  const row = matches[0];
  if (![row.cycleItemId, row.testcaseId].every(value => typeof value === "string" && value.trim())) return undefined;
  return selectRefreshedExecution(rows, row);
}

// The run card counts live execution rows, independently of the detail list.
// Reject partial or ambiguous reads before treating another observation as removed.
export function verifiedRunInventory(
  rows: readonly (SavedExecution & { title: string; externalId?: string; priority?: string; type?: string })[],
  runs: readonly { id: string; totalCases: number }[],
  cycleId: string,
): boolean {
  if (!Array.isArray(rows) || !Array.isArray(runs)) return false;
  const summaries = runs.filter(run => run?.id === cycleId);
  if (summaries.length !== 1 || summaries[0].totalCases !== rows.length) return false;
  const executions = new Set<string>();
  const cases = new Set<string>();
  const items = new Set<string>();
  for (const row of rows) {
    if (!row || ![row.id, row.testcaseId, row.cycleItemId, row.title].every(value => typeof value === "string" && value.trim()) ||
        ![row.externalId, row.priority, row.type].every(value => value == null || typeof value === "string") ||
        executions.has(row.id) || cases.has(row.testcaseId) || items.has(row.cycleItemId) ||
        !selectRefreshedExecution([row], row)) return false;
    executions.add(row.id);
    cases.add(row.testcaseId);
    items.add(row.cycleItemId);
  }
  return true;
}

// Preserve the original positions of usable execution instructions. A malformed
// snapshot must not become invented instructions or a genuinely empty snapshot.
export function normalizeExecutionSteps(value: unknown) {
  let parsed = value;
  if (typeof value === "string") {
    if (!value.trim()) return { state: "empty", steps: [] };
    try { parsed = JSON.parse(value); }
    catch {
      // Preserve the existing raw-text snapshot contract.
      return { state: "valid", steps: [{ index: 1, action: value, expected: "" }] };
    }
  }
  if (parsed == null) return { state: "empty", steps: [] };
  if (!Array.isArray(parsed)) return { state: "unavailable", steps: [] };
  if (!parsed.length) return { state: "empty", steps: [] };
  const steps: Array<{ index: number; action: string; expected: string }> = [];
  for (const [index, item] of parsed.entries()) {
    if (typeof item === "string") {
      if (item.trim()) steps.push({ index: index + 1, action: item, expected: "" });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const action = [row.action, row.step, row.description].find(v => v != null && v !== "");
    const expected = [row.expected, row.expectedResult, row.result].find(v => v != null && v !== "") ?? "";
    if (typeof action !== "string" || !action.trim() || typeof expected !== "string") continue;
    steps.push({ index: index + 1, action, expected });
  }
  return { state: steps.length === parsed.length ? "valid" : steps.length ? "partial" : "unavailable", steps };
}
