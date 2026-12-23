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
