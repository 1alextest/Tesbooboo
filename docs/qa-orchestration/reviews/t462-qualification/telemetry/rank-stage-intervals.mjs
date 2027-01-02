import { readTrace } from "../trace-record.mjs";

export function renderTrace(trace) {
  const record = readTrace(trace);
  if (record.state === "unavailable") return { ...record, rows: [], longest: [] };
  const { state, rows } = record;
  if (state === "partial") return { state, rows, longest: [] };
  if (!rows.length) return { state: "unavailable", reason: "no recorded stages", rows, longest: [] };
  const max = rows.reduce((value, row) => Math.max(value, row.intervalMs), 0);
  return { state, rows, longest: rows.filter(row => row.intervalMs === max) };
}
