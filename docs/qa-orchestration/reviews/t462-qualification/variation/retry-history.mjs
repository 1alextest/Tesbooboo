// Experimental local consumer of a single, already-authorized ZyraTurnTrace.
// Returns JSON data only. Stage/attempt references are local to the caller's turn.
const outcomes = new Set(["running", "completed", "completed_with_errors", "timed_out", "failed"]);
const statuses = new Set(["active", "ok", "empty", "skipped", "blocked", "failed", "timed_out"]);
const unavailable = reason => ({ state: "unavailable", reason });

function timestamp(text) {
  if (typeof text !== "string") return NaN;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === text ? ms : NaN;
}

export function renderTrace(trace) {
  if (!trace) return unavailable("no trace");
  if (trace.version !== 1) return unavailable("unsupported version");
  const begin = timestamp(trace.startedAt);
  const finish = trace.endedAt === null ? null : timestamp(trace.endedAt);
  if (!Array.isArray(trace.steps) || !outcomes.has(trace.outcome) ||
      !Number.isFinite(begin) || (finish !== null && !(finish >= begin))) {
    return unavailable("invalid turn");
  }
  const attempts = new Map();
  const rows = [];
  let previousEnd = begin;
  for (const step of trace.steps) {
    if (!step || typeof step.stage !== "string" || !step.stage.trim() ||
        !Number.isSafeInteger(step.attempt) || step.attempt < 1 || !statuses.has(step.status)) {
      return unavailable("invalid step");
    }
    const start = timestamp(step.startedAt);
    const end = step.endedAt === null ? null : timestamp(step.endedAt);
    if (previousEnd === null || !(start >= previousEnd) ||
        (end !== null && !(end >= start)) ||
        (finish !== null && (start > finish || (end !== null && end > finish)))) {
      return unavailable("inconsistent intervals");
    }
    previousEnd = end;
    const previousAttempt = attempts.get(step.stage);
    if (previousAttempt !== undefined && step.attempt <= previousAttempt) {
      return unavailable("ambiguous attempt");
    }
    attempts.set(step.stage, step.attempt);
    rows.push({ stage: step.stage, attempt: step.attempt, status: step.status,
      observedIntervalMs: end === null ? null : end - start });
  }

  // Return every recorded attempt for a retried stage, including the first if present.
  // A gap is not reconstructed; the actual attempt numbers remain in the output.
  return { state: "available", outcome: trace.outcome,
    rows: rows.filter(row => attempts.get(row.stage) > 1) };
}
