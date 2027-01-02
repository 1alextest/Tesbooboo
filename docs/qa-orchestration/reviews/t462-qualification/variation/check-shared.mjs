import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderTrace } from "./retry-history.mjs";

const samples = JSON.parse(readFileSync(process.argv[2], "utf8"));
const seen = new Set();
const withTrace = new Set(["clear", "subsecond", "rounded-collision", "real-tie", "retry", "all-zero", "open-stage", "no-stages"]);
const refused = new Set(["historical-null", "unsupported-version", "bad-date", "overlap", "out-of-order", "duplicate-attempt", "missing-close"]);
for (const { name, trace } of samples) {
  assert(!seen.has(name) && (withTrace.has(name) || refused.has(name)), name);
  seen.add(name);
  const view = renderTrace(trace);
  const expectedState = name === "open-stage" ? "partial" : withTrace.has(name) ? "available" : "unavailable";
  assert.equal(view.state, expectedState, name);
  if (name === "retry") {
    assert.deepEqual(view.rows.map(row => [row.stage,row.attempt,row.status,row.observedIntervalMs]),
      [["generating",1,"ok",1700],["generating",2,"ok",1600]]);
  } else if (withTrace.has(name)) {
    assert.deepEqual(view.rows, [], name);
  }
}
assert.equal(seen.size, withTrace.size + refused.size);
console.log("Retry renderer consumed all 15 shared samples; two observed generating attempts.");
