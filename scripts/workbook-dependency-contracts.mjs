// Installed ExcelJS dependency contracts, shared by the existing backend and frontend security lanes.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough } from "node:stream";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import test from "node:test";

test("ExcelJS correction is identical in both independent Docker contexts", async () => {
  const scripts = await Promise.all(["Tesbo-Backend-Nest", "Tesbo-Frontend"].map(async app => {
    const root = new URL("../" + app + "/", import.meta.url);
    const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
    assert.equal(manifest.scripts.prepare, "node fix-exceljs-stream.mjs");
    assert.equal(manifest.scripts.prebuild, manifest.scripts.prepare);
    return readFile(new URL("fix-exceljs-stream.mjs", root), "utf8");
  }));
  assert.equal(scripts[0], scripts[1]);
});

export function registerWorkbookDependencyContracts(requireApplication, scope) {
  const ExcelJS = requireApplication("exceljs");
  const requireExcel = createRequire(requireApplication.resolve("exceljs/package.json"));
  const unzipper = requireExcel("unzipper");
  const JSZip = requireExcel("jszip");

  async function withTemp(run) {
    const root = await mkdtemp(join(tmpdir(), "tesbo-workbook-contract-"));
    try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
  }

  test(scope + ": installed ExcelJS ordinary and streaming readers preserve workbook values", { timeout: 20000 }, async () => {
    await withTemp(async root => {
      const filename = join(root, "workbook.xlsx");
      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet("Data").addRows([["label", "amount"], ["shared value", 42], ["shared value", 7]]);
      workbook.addWorksheet("Second").addRow(["second sheet"]);
      await workbook.xlsx.writeFile(filename, { useSharedStrings: true });
      const normal = new ExcelJS.Workbook();
      await normal.xlsx.readFile(filename);
      assert.equal(normal.getWorksheet("Data").getCell("B2").value, 42);
      assert.equal(normal.getWorksheet("Second").getCell("A1").value, "second sheet");
      const reader = new ExcelJS.stream.xlsx.WorkbookReader(filename, {
        worksheets: "emit", sharedStrings: "cache", styles: "cache", hyperlinks: "ignore",
      });
      const rows = [];
      for await (const sheet of reader) {
        for await (const row of sheet) rows.push(row.values.slice(1));
      }
      assert.deepEqual(rows, [["label", "amount"], ["shared value", 42], ["shared value", 7], ["second sheet"]]);
    });
  });

  // Deterministic event-order control for ExcelJS #3064. This injects the
  // premature notification; it does not assert that a particular ZIP caused it.
  test(scope + ": installed ExcelJS iterator retains buffered entries until readable completion", { timeout: 10000 }, async () => {
    const iterateStream = requireApplication("exceljs/lib/utils/iterate-stream.js");
    for (const premature of [false, true]) {
      const input = new PassThrough({ objectMode: true, highWaterMark: 32 });
      const received = [];
      const watchdog = setTimeout(() => input.destroy(new Error("Iterator completion probe timed out")), 3000);
      try {
        const consuming = (async () => {
          for await (const entry of iterateStream(input)) {
            received.push(entry);
            if (received.length === 1) {
              assert.equal(input.isPaused(), true);
              for (let index = 2; index <= 5; index++) input.write(index);
              if (premature) {
                assert.equal(input.readableEnded, false);
                input.emit("end");
              }
              input.end();
              await new Promise(resolve => setImmediate(resolve));
            }
          }
        })();
        input.write(1);
        await consuming;
        assert.deepEqual(received, [1, 2, 3, 4, 5], premature ? "Premature notification lost buffered entries" : "Ordinary completion lost entries");
        assert.equal(input.readableEnded, true);
      } finally {
        clearTimeout(watchdog);
        input.destroy();
      }
    }
  });

  test(scope + ": ExcelJS completes empty streams and propagates errors after an early end", { timeout: 10000 }, async () => {
    const iterateStream = requireApplication("exceljs/lib/utils/iterate-stream.js");
    const empty = new PassThrough({ objectMode: true });
    empty.end();
    assert.deepEqual(await iterateStream(empty).next(), { value: undefined, done: true });

    const input = new PassThrough({ objectMode: true });
    const failure = new Error("Workbook input failed");
    const iterator = iterateStream(input);
    try {
      const first = iterator.next();
      input.write(1);
      assert.deepEqual(await first, { value: 1, done: false });
      assert.equal(input.readableEnded, false);
      input.emit("end");
      const rejected = assert.rejects(iterator.next(), error => error === failure);
      input.destroy(failure);
      await rejected;
    } finally {
      input.destroy();
      await iterator.return();
    }
  });

  test(scope + ": installed ExcelJS repeated file and stream readers retain every sheet", { timeout: 60000 }, async () => {
    await withTemp(async root => {
      const filename = join(root, "multi-sheet.xlsx");
      const workbook = new ExcelJS.Workbook();
      const expected = Array.from({ length: 5 }, (_, index) => ({
        name: "Sheet " + (index + 1),
        rows: [["shared value", index + 1], ["shared value", 100 + index]],
      }));
      for (const sheet of expected) workbook.addWorksheet(sheet.name).addRows(sheet.rows);
      await workbook.xlsx.writeFile(filename, { useSharedStrings: true });
      const bytes = await readFile(filename);
      const normal = new ExcelJS.Workbook();
      await normal.xlsx.readFile(filename);
      assert.deepEqual(normal.worksheets.map(sheet => ({
        name: sheet.name, rows: [sheet.getRow(1).values.slice(1), sheet.getRow(2).values.slice(1)],
      })), expected);
      // Fixed independent repetitions, no retry-to-green or swallowed exceptions.
      for (const mode of ["file", "stream"]) {
        for (let attempt = 0; attempt < 10; attempt++) {
          const input = mode === "file" ? filename : Readable.from([Buffer.from(bytes)]);
          const reader = new ExcelJS.stream.xlsx.WorkbookReader(input, {
            worksheets: "emit", sharedStrings: "cache", styles: "cache", hyperlinks: "ignore",
          });
          const actual = [];
          for await (const sheet of reader) {
            const rows = [];
            for await (const row of sheet) rows.push(row.values.slice(1));
            actual.push({ name: sheet.name, rows });
          }
          assert.deepEqual(actual, expected, mode + " sample " + (attempt + 1));
        }
      }
    });
  });

  for (const mode of ["stream", "directory"]) {
    test(scope + ": installed unzipper " + mode + " extraction contains local archive fixtures", { timeout: 20000 }, async (context) => {
      await withTemp(async root => {
        const output = join(root, "out");
        await mkdir(output);
        async function archive(name) {
          const zip = new JSZip();
          zip.file(name, "contained fixture", { createFolders: false });
          const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
          // Verify the generated archive actually preserves the requested entry; otherwise
          // a sanitizing fixture generator could make the negative control vacuously pass.
          const directory = await unzipper.Open.buffer(bytes);
          assert.deepEqual(directory.files.map(entry => entry.path), [name]);
          return bytes;
        }
        async function extract(bytes) {
          if (mode === "stream") {
            const extractor = unzipper.Extract({ path: output });
            // Input transfer can finish before Extract has finished writing files.
            // Subscribe before starting the transfer; close is the documented disk-completion event.
            const closed = once(extractor, "close", { signal: context.signal });
            await Promise.all([
              closed,
              pipeline(Readable.from([bytes]), extractor, { signal: context.signal }),
            ]);
          } else {
            await (await unzipper.Open.buffer(bytes)).extract({ path: output });
          }
        }
        await extract(await archive("valid.txt"));
        assert.equal(await readFile(join(output, "valid.txt"), "utf8"), "contained fixture");
        const denied = await archive("../out-sibling/probe.txt");
        // The installed release skips an invalid entry. Require terminal completion,
        // not an arbitrary error that could hide an unfinished or broken extraction.
        await extract(denied);
        await assert.rejects(stat(join(root, "out-sibling", "probe.txt")), { code: "ENOENT" });
        assert.equal(await readFile(join(output, "valid.txt"), "utf8"), "contained fixture");
      });
    });
  }
}
