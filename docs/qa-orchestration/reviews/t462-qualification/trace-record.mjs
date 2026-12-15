// Accepted input: one whole native v1 snapshot read under the caller's current authority.
// Attempt numbers identify stage openings in this snapshot. Filter only after validation.
const closedStatuses = new Set(["ok", "empty", "skipped", "blocked", "failed", "timed_out"]);
const terminalOutcomes = new Set(["completed", "completed_with_errors", "timed_out", "failed"]);
const unavailable = reason => ({ state: "unavailable", reason });

function timestamp(value) {
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

export function readTrace(trace) {
  if (trace == null) return unavailable("no trace");
  if (trace.version !== 1) return unavailable("unsupported version");
  const running = trace.outcome === "running";
  const turnStart = timestamp(trace.startedAt);
  const turnEnd = timestamp(trace.endedAt);
  if (!Array.isArray(trace.steps) || !Number.isFinite(turnStart) ||
      (running ? trace.endedAt !== null : !terminalOutcomes.has(trace.outcome) || !(turnEnd >= turnStart))) {
    return unavailable("invalid turn");
  }

  const rows = [];
  const occurrences = new Map();
  let previousEnd = turnStart;
  for (const [index, step] of trace.steps.entries()) {
    if (!step || typeof step.stage !== "string" || !step.stage.trim()) return unavailable("invalid step");
    if (step.attempt !== (occurrences.get(step.stage) ?? 0) + 1) return unavailable("ambiguous attempt");
    const open = running && index === trace.steps.length - 1;
    const start = timestamp(step.startedAt);
    const end = timestamp(step.endedAt);
    if (!(start >= previousEnd) || (open ? step.status !== "active" || step.endedAt !== null :
        !closedStatuses.has(step.status) || !(end >= start) || (!running && end > turnEnd))) {
      return unavailable("inconsistent intervals");
    }
    occurrences.set(step.stage, step.attempt);
    rows.push({stage: step.stage, attempt: step.attempt, status: step.status, intervalMs: open ? null : end - start});
    previousEnd = end;
  }
  return { state: running ? "partial" : "complete", outcome: trace.outcome, rows, occurrences };
}
