import { readTrace } from "../trace-record.mjs";

// Repeated stage openings within one snapshot, regardless of their recorded status.
export function renderTrace(trace) {
  const record = readTrace(trace);
  if (record.state === "unavailable") return record;
  const rows = record.rows.filter(row => record.occurrences.get(row.stage) > 1)
    .map(({ stage, attempt, status, intervalMs }) => ({ stage, attempt, status, observedIntervalMs: intervalMs }));
  return { state: record.state === "partial" ? "partial" : "available", outcome: record.outcome, rows };
}
