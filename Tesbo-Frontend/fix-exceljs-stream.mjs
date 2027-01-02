// ExcelJS #3064. unzipper 0.12.5 also emits "end" on writable finish,
// while the paused readable side may still have queued workbook entries.
// These apps have independent Docker contexts. The workbook contracts enforce
// parity with the backend copy. Re-evaluate and remove on upstream upgrade.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const requireApp = createRequire(import.meta.url);
const excel = requireApp.resolve("exceljs/package.json");
const requireExcel = createRequire(excel);
if (requireApp(excel).version !== "4.4.0" || requireExcel("unzipper/package.json").version !== "0.12.5") {
  throw new Error("Requalify ExcelJS streaming before changing ExcelJS or unzipper versions");
}

const path = requireExcel.resolve("./lib/utils/iterate-stream.js");
const source = readFileSync(path, "utf8");
const original = "80bef10ff2990d16694efc43193d842f968479d379ac292ba95643e5e9e09f52";
const corrected = "24ba928575018f1e6c0163f554410b6ad322275680ab00b19122ea7d9ff88b3b";
const digest = text => createHash("sha256").update(text).digest("hex");
if (digest(source) !== corrected) {
  const patched = source.replace("    ended = true;", "    if (stream.readableEnded === false) return;\n    ended = true;");
  if (digest(source) !== original || digest(patched) !== corrected) {
    throw new Error("Unexpected ExcelJS iterator source or patch result");
  }
  writeFileSync(path, patched);
}
