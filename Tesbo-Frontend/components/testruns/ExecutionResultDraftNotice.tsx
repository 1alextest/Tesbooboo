"use client";

import { Button } from "@/components/ui";
import { sameExecutionResult, type ExecutionResultDraft } from "@/lib/executionResultDraft";

export type ResultRefreshState = "refreshing" | "unavailable" | "conflict" | null;

export function ExecutionResultDraftNotice({
  saved, draft, refreshState, onRetry, onDiscard,
}: {
  saved: ExecutionResultDraft;
  draft: ExecutionResultDraft;
  refreshState: ResultRefreshState;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  if (refreshState === "refreshing") {
    return <p role="status" className="text-xs text-[var(--muted)]">Checking the saved result after logging the bug…</p>;
  }
  if (refreshState === "unavailable") {
    return <div className="space-y-2 rounded-lg border border-[var(--border)] p-3 text-sm">
      <p role="alert">Bug linked, but the current saved result could not be checked. Your unsaved work is still here. Retry before saving the result.</p>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry}>Retry result check</Button>
    </div>;
  }
  if (refreshState === "conflict") {
    return <div className="space-y-2 rounded-lg border border-[var(--border)] p-3 text-sm">
      <p role="alert">The saved result changed while you were editing. Your draft is preserved. Review or copy your notes before discarding it. The latest saved status is {saved.status}.</p>
      <details className="text-xs">
        <summary className="cursor-pointer">Review latest saved notes</summary>
        <p className="mt-2 whitespace-pre-wrap break-words">{saved.actualResult || "No saved notes."}</p>
      </details>
      <Button type="button" variant="secondary" size="sm" onClick={onDiscard}>Discard draft and use saved result</Button>
    </div>;
  }
  if (sameExecutionResult(saved, draft)) return null;
  return <p role="status" className="text-xs text-[var(--muted)]">Unsaved changes. Saved result: {saved.status}. Logging a bug does not save these changes.</p>;
}
