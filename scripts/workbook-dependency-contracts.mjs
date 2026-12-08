// Installed ExcelJS dependency contracts, shared by the existing backend and frontend security lanes.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";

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

  for (const mode of ["stream", "directory"]) {
    test(scope + ": installed unzipper " + mode + " extraction contains local archive fixtures", { timeout: 20000 }, async () => {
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
            await pipeline(Readable.from([bytes]), unzipper.Extract({ path: output }));
          } else {
            await (await unzipper.Open.buffer(bytes)).extract({ path: output });
          }
        }
        await extract(await archive("valid.txt"));
        assert.equal(await readFile(join(output, "valid.txt"), "utf8"), "contained fixture");
        const denied = await archive("../out-sibling/probe.txt");
        // A refusal or a safely skipped entry are both acceptable. The observed boundary is
        // the filesystem state, not an undocumented upstream error string.
        try { await extract(denied); } catch { /* rejection is permitted */ }
        await assert.rejects(stat(join(root, "out-sibling", "probe.txt")), { code: "ENOENT" });
        assert.equal(await readFile(join(output, "valid.txt"), "utf8"), "contained fixture");
      });
    });
  }
}
