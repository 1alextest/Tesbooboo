import { strict as assert } from "node:assert";
import { renderTrace } from "./retry-history.mjs";

const time = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const step = (stage, attempt, status, start, end) =>
  ({ stage, attempt, status, startedAt: time(start), endedAt: end === null ? null : time(end),
     meta: { prompt: "EXCLUDED-METADATA" } });
const trace = (steps, end = 30) => ({ version: 1, outcome: end === null ? "running" : "completed",
  startedAt: time(0), endedAt: end === null ? null : time(end), steps });
const failed = step("custom.search", 1, "failed", 0, 10);
const unrelated = step("rank", 1, "ok", 10, 20);
const retry = step("custom.search", 2, "ok", 20, 30);
const example = trace([failed, unrelated, retry]);
const original = JSON.stringify(example);
const report = renderTrace(example);
assert.deepEqual(report.rows, [
  {stage: "custom.search", attempt: 1, status: "failed", observedIntervalMs: 10},
  {stage: "custom.search", attempt: 2, status: "ok", observedIntervalMs: 10} ]);
assert.equal(JSON.stringify(report).includes("EXCLUDED-METADATA"), false);
assert.deepEqual(renderTrace(trace([unrelated])).rows, []);
assert.deepEqual(renderTrace(null), {state:"unavailable",reason:"no trace"});
assert.equal(renderTrace({...example,version:2}).state, "unavailable");
const open = step("custom.search", 2, "active", 10, null);
const running = renderTrace(trace([failed,open], null));
assert.equal(running.rows[1].observedIntervalMs, null);
assert.equal(running.rows[1].status, "active");
assert.equal(renderTrace(trace([failed,step("custom.search",2,"ok",10,10)])).rows[1].observedIntervalMs,0);
assert.equal(renderTrace(trace([failed,step("custom.search",1,"ok",10,15)])).reason,"ambiguous attempt");
assert.equal(renderTrace(trace([unrelated,failed])).reason,"inconsistent intervals");
assert.equal(renderTrace(trace([failed,step("next",1,"ok",5,20)])).reason,"inconsistent intervals");
assert.equal(renderTrace(trace([failed,open,unrelated],null)).reason,"inconsistent intervals");
assert.equal(renderTrace(trace([{...failed,endedAt:"garbage"}])).state,"unavailable");
assert.equal(renderTrace(trace([null])).state,"unavailable");
assert.equal(renderTrace(trace([retry])).reason, "ambiguous attempt");

// Optional renderer omitted: local retained source remains independently readable.
// These are ordinary in-memory/JSON operations, not an installed Tesbo lifecycle.
assert.equal(JSON.stringify(example), original);
assert.equal(JSON.parse(original).steps[0].status,"failed");
assert.deepEqual(renderTrace(JSON.parse(original)), report);
console.log("Independent retry view and source-retention assertions passed.");
