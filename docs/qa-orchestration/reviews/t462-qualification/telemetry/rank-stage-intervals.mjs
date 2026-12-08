/** Read-only qualification adapter for one already-authorized native trace. */
const terminalOutcomes = new Set(["completed", "completed_with_errors", "failed", "timed_out"]);
const closedStatuses = new Set(["ok", "empty", "skipped", "blocked", "failed", "timed_out"]);
const unavailable = reason => ({ state: "unavailable", reason, rows: [], longest: [] });

function instant(value) {
  if (typeof value !== "string") return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

export function renderTrace(trace) {
  if (trace == null) return unavailable("no trace recorded");
  if (trace.version !== 1) return unavailable("unsupported trace version");
  if (!Array.isArray(trace.steps) || !trace.steps.length) return unavailable("no recorded stages");
  const running = trace.outcome === "running";
  const start = instant(trace.startedAt);
  const end = instant(trace.endedAt);
  if (!Number.isFinite(start) || (running ? trace.endedAt !== null :
    !terminalOutcomes.has(trace.outcome) || !Number.isFinite(end) || end < start)) {
    return unavailable("inconsistent turn boundary");
  }
  let previousEnd = start;
  const attempts = new Map();
  const rows = [];
  for (const [i, step] of trace.steps.entries()) {
    if (!step || typeof step.stage !== "string" || !step.stage.length ||
        step.attempt !== (attempts.get(step.stage) ?? 0) + 1) return unavailable("invalid stage identity");
    const from = instant(step.startedAt);
    const to = instant(step.endedAt);
    const open = step.status === "active";
    if (!Number.isFinite(from) || from < previousEnd ||
        (open ? !running || step.endedAt !== null || i !== trace.steps.length - 1 :
          !closedStatuses.has(step.status) || !Number.isFinite(to) || to < from || (!running && to > end))) {
      return unavailable("inconsistent stage boundary");
    }
    attempts.set(step.stage, step.attempt);
    rows.push({ stage: step.stage, attempt: step.attempt, status: step.status, intervalMs: open ? null : to - from });
    previousEnd = to;
  }
  if (running) return { state: "partial", rows, longest: [] };
  const max = rows.reduce((v, row) => Math.max(v, row.intervalMs), 0);
  return { state: "complete", rows, longest: rows.filter(row => row.intervalMs === max) };
}
