import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { renderTrace } from "./rank-stage-intervals.mjs";

const root = resolve(process.argv[2] ?? ".");
const recorderPath = resolve(root, "Tesbo-Backend-Nest/src/legacy/zyra-turn-trace.ts");
const pagePath = resolve(root, "Tesbo-Frontend/app/(app)/projects/[id]/agents/zyra/page.tsx");
async function pin(path, sha) {
  const data = await readFile(path);
  const hash = createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
  assert.equal(hash, sha, path + " no longer matches the recorded source. Reconcile before repeating.");
  return data.toString("utf8");
}
await pin(recorderPath, "bec1141c462bf6b623516d16d4a668550b83abaa");
const page = await pin(pagePath, "cdf96421a2ce99c2e284d31a862282a99e7c7c4b");
const { ZyraTurnTraceRecorder } = await import(pathToFileURL(recorderPath));

// Bind this isolated model of the finished disclosure's duration labels to the actual UI rules.
// These checks and labels do not render React or measure task completion by a person.
assert.ok(page.includes("Math.max(0, Math.round(ms / 1000))"));
assert.ok(page.includes("step.endedAt && step.endedAt - step.activatedAt >= 1000 ? zyraFormatDuration(step.endedAt - step.activatedAt, t) : null"));
assert.ok(page.includes('finished.steps.map((step) => <ZyraBacklogRow'));
function currentLabels(trace) {
  return trace.steps.map(step => {
    const ms = Date.parse(step.endedAt) - Date.parse(step.startedAt);
    return { stage: step.stage, attempt: step.attempt, status: step.status,
      shownSeconds: ms >= 1000 ? Math.round(ms / 1000) : null };
  });
}

const names = ["received", "routing", "generating"];
function record(intervals, stages = names, unfinished = false) {
  const RealDate = globalThis.Date;
  let clock = RealDate.parse("2026-01-01T00:00:00.000Z");
  class LabClock extends RealDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  globalThis.Date = LabClock;
  try {
    const recorder = new ZyraTurnTraceRecorder();
    for (const [i, duration] of intervals.entries()) {
      recorder.onStage(stages[i], { reason: "private-metadata-sentinel" });
      clock += duration;
    }
    return unfinished ? recorder.snapshot() : recorder.finish();
  } finally { globalThis.Date = RealDate; }
}

const cases = [
  ["clear", [100, 3200, 120], names, ["routing#1"], [null, 3, null]],
  ["subsecond", [100, 850, 200], names, ["routing#1"], [null, null, null]],
  ["rounded-collision", [100, 1210, 1390], names, ["generating#1"], [null, 1, 1]],
  ["real-tie", [100, 1250, 1250], names, ["routing#1", "generating#1"], [null, 1, 1]],
  ["retry", [1700, 1600, 100], ["generating", "generating", "routing"], ["generating#1"], [2, 2, null]],
  ["all-zero", [0, 0, 0], names, ["received#1", "routing#1", "generating#1"], [null, null, null]],
];
const id = row => row.stage + "#" + row.attempt;
const observations = [];
const nativeSamples = [];
for (const [name, durations, stages, expected, labels] of cases) {
  const trace = record(durations, stages);
  nativeSamples.push({ name, trace });
  const before = JSON.stringify(trace);
  const current = currentLabels(trace);
  const proposed = renderTrace(trace);
  assert.deepEqual(current.map(r => r.shownSeconds), labels);
  assert.equal(proposed.state, "complete");
  assert.deepEqual(proposed.rows.map(r => r.intervalMs), durations);
  assert.deepEqual(proposed.longest.map(id), expected);
  assert.equal(JSON.stringify(trace), before);
  assert.ok(!JSON.stringify(proposed).includes("private-metadata-sentinel"));
  observations.push({ name, currentSeconds: labels, preciseMs: durations, longest: expected });
}

// Two observed UI labels of 1 s encode either ordering or an exact tie. Use the exact recorder
// to establish that the uncertainty is real rather than guessing the order from a label.
const left = record([100, 1390, 1210]);
const right = record([100, 1210, 1390]);
const tied = record([100, 1300, 1300]);
assert.deepEqual(currentLabels(left), currentLabels(right));
assert.deepEqual(currentLabels(left), currentLabels(tied));
assert.deepEqual(renderTrace(left).longest.map(id), ["routing#1"]);
assert.deepEqual(renderTrace(right).longest.map(id), ["generating#1"]);
assert.deepEqual(renderTrace(tied).longest.map(id), ["routing#1", "generating#1"]);

const valid = record([10, 20, 30]);
const edit = mutator => { const t = structuredClone(valid); mutator(t); return t; };
const controls = [
  ["historical-null", null, "unavailable"],
  ["open-stage", record([100, 1600], names, true), "partial"],
  ["no-stages", record([], []), "unavailable"],
  ["unsupported-version", edit(t => { t.version = 2; }), "unavailable"],
  ["bad-date", edit(t => { t.steps[0].startedAt = "bad"; }), "unavailable"],
  ["overlap", edit(t => { t.steps[1].startedAt = t.steps[0].startedAt; }), "unavailable"],
  ["out-of-order", edit(t => { t.steps.reverse(); }), "unavailable"],
  ["duplicate-attempt", edit(t => { t.steps[1].stage = t.steps[0].stage; }), "unavailable"],
  ["missing-close", edit(t => { t.steps[1].endedAt = null; }), "unavailable"],
];
for (const [name, input, expected] of controls) {
  nativeSamples.push({ name, trace: input });
  const view = renderTrace(input);
  assert.equal(view.state, expected, name);
  assert.deepEqual(view.longest, [], name);
  if (expected === "partial") {
    assert.equal(view.rows.at(-1).intervalMs, null);
    assert.equal(view.rows[0].intervalMs, 100);
  }
}

// One actual wall-clock wait through the native recorder, with no browser, service or provider.
const live = new ZyraTurnTraceRecorder();
live.onStage("routing");
await delay(80);
const observed = renderTrace(live.finish());
assert.equal(observed.state, "complete");
assert.ok(observed.longest[0].intervalMs > 0);
if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(nativeSamples, null, 2) + "\n");
console.log(JSON.stringify({ observations, ambiguityControl: "same labels and total; three different correct answers",
  evidenceControls: controls.map(([name, , expected]) => [name, expected]),
  realWait: { scheduledMs: 80, measuredIntervalMs: observed.longest[0].intervalMs } }, null, 2));
