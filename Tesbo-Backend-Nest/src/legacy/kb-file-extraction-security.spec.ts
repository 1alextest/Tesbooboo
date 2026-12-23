import { spawnSync } from "node:child_process";

// CVE-2026-105219: exercise the installed Mammoth tokenizer, not a copied
// regular expression or a deployed upload endpoint. Keep the upstream
// regression isolated so a dependency regression cannot hang Jest.
// Upstream fix: mammoth.js dc49225425c2c07de0a6dc3529f2386c82a032b4.
describe("KB DOCX dependency tokenizer regression", () => {
  it("preserves escaped strings and terminates malformed style-map tokenization", () => {
    const cases = [
      ["'Tristan'", "string", "Tristan"],
      ["'Tristan", "unterminated-string", "Tristan"],
      ["'Tristan\\''", "string", "Tristan\\'"],
      ["'Tristan\\\\'", "string", "Tristan\\\\"],
      ["'Tristan\\'", "unterminated-string", "Tristan\\'"],
      ["'Tristan\\", "unterminated-string", "Tristan\\"],
      ["'" + "\\a".repeat(50), "unterminated-string", "\\a".repeat(50)]
    ];
    const script = [
      'const { tokenise } = require(process.argv[1]);',
      'const inputs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));',
      'const tokens = inputs.map(input => tokenise(input).map(({ name, value }) => [name, value]));',
      'process.stdout.write(JSON.stringify(tokens));'
    ].join("\n");

    const result = spawnSync(
      process.execPath,
      ["-e", script, require.resolve("mammoth/lib/styles/parser/tokeniser")],
      {
        input: JSON.stringify(cases.map(([input]) => input)),
        encoding: "utf8",
        timeout: 3000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      cases.map(([, name, value]) => [[name, value], ["end", null]])
    );
  }, 10000);
});
