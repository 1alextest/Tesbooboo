// Informed follow-up. Pass an original consumer directory as argument 3 to reproduce frozen behavior.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const original = Boolean(process.argv[3]);
const modules = original ? pathToFileURL(resolve(process.argv[3]) + "/") : new URL("../", import.meta.url);
const { renderTrace: repeat } = await import(new URL("variation/retry-history.mjs",modules));
const { renderTrace: rank } = await import(new URL("telemetry/rank-stage-intervals.mjs",modules));

const nativePath = resolve(process.argv[2], "Tesbo-Backend-Nest/src/legacy/zyra-turn-trace.ts");
const code = await readFile(nativePath);
assert.equal(createHash("sha1").update("blob " + code.length + "\0").update(code).digest("hex"),
  "bec1141c462bf6b623516d16d4a668550b83abaa");
const { ZyraTurnTraceRecorder } = await import(pathToFileURL(nativePath));
const recorder = new ZyraTurnTraceRecorder();
const items = Array.from({length:25}, (_, n) => ({title: String(n).padEnd(210, "a")}));
for (let i = 0; i < 25; i++) recorder.onStage("read", {items});
recorder.onStage("read", {flag: true}, "update");
const native = recorder.finish();
assert.equal(native.steps.length,25);
assert.equal(native.steps.at(-1).attempt,25);
assert.equal(native.steps.at(-1).meta.items.length,20);
assert.equal(native.steps.at(-1).meta.count,25);
assert.equal(native.steps.at(-1).meta.items[0].title.length,201); // prefix plus ellipsis
assert.equal(rank(native).state,"complete");
assert.equal(repeat(native).rows.length,25);

const resume = new ZyraTurnTraceRecorder();
resume.onStage("resuming", {attempt:3});
const resumed = resume.finish();
assert.equal(resumed.steps[0].attempt,1);
assert.equal(resumed.steps[0].meta.attempt,3);
assert.equal(repeat(resumed).rows.length,0);
assert.equal(rank(null).state,"unavailable");
assert.equal(repeat(null).state,"unavailable");

const rules = [
  ["running, terminal turn timestamp", t => t.outcome="running", "unavailable", "available"],
  ["terminal, missing turn timestamp", t => t.endedAt=null, "unavailable", "available"],
  ["terminal, final active and open", t => Object.assign(t.steps.at(-1),{status:"active",endedAt:null}), "unavailable", "available"],
  ["closed status, missing step end", t => t.steps.at(-1).endedAt=null, "unavailable","available"],
  ["active status, closed step", t => t.steps.at(-1).status="active", "unavailable","available"],
  ["omitted middle occurrence", t => t.steps.splice(1,1), "unavailable","available"],
  ["running, all observed stages closed", t => Object.assign(t,{outcome:"running",endedAt:null}), "partial","available"],
];
for (const [label,mutate,rankState,retryState] of rules) {
  const t=structuredClone(native); mutate(t);
  assert.equal(rank(t).state, original ? rankState : "unavailable", label);
  assert.equal(repeat(t).state, original ? retryState : "unavailable", label);
  console.log(JSON.stringify({constructed:label,ranking:rank(t).state,repeatView:repeat(t).state}));
}
console.log("Native controls: 25 repeated openings; capped metadata retained 20/25; resume observation 1 with independent meta.attempt=3; historical null unavailable.");

const emptyRecorder = new ZyraTurnTraceRecorder();
const beforeFirstStage = emptyRecorder.snapshot();
assert.equal(rank(beforeFirstStage).state, original ? "unavailable" : "partial");
assert.equal(repeat(beforeFirstStage).state, original ? "available" : "partial");
assert.deepEqual(repeat(beforeFirstStage).rows, []);
const terminalEmpty = emptyRecorder.finish("failed");
assert.equal(rank(terminalEmpty).state,"unavailable");
assert.equal(repeat(terminalEmpty).state,"available");
assert.equal(repeat(terminalEmpty).outcome,"failed");
assert.deepEqual(repeat(terminalEmpty).rows, []);
const runningRecorder = new ZyraTurnTraceRecorder();
runningRecorder.onStage("read");
runningRecorder.onStage("read");
const running = runningRecorder.snapshot();
assert.equal(rank(running).state, "partial");
assert.equal(repeat(running).state, original ? "available" : "partial");
assert.equal(repeat(running).rows.at(-1).observedIntervalMs, null);
console.log("Checked empty running, empty failed and a live repeat without inventing a final interval.");
