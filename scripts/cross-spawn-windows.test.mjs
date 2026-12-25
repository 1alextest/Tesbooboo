import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// A Linux execution cannot qualify the Windows command-line path.
assert.equal(process.platform, "win32", "This regression requires an actual Windows runner");
const root = fileURLToPath(new URL("../", import.meta.url));

function runAsync(spawn, command, options) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, [], { ...options, signal: AbortSignal.timeout(10_000) });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status, signal) => {
      if (status !== 0 || signal !== null) {
        reject(new Error("Batch fixture failed: " + status + " / " + signal + " / " + stderr));
      } else {
        resolveResult(stdout);
      }
    });
  });
}

for (const consumer of ["Tesbo-Backend-Nest", "Tesbo-Frontend"]) {
  test(consumer + ": locked cross-spawn preserves PATH-resolved batch directory", async () => {
    const dir = join(root, consumer);
    const installed = createRequire(join(dir, "package.json"));
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    const expected = lock.packages["node_modules/cross-spawn"];
    assert(expected, "Expected installed dependency is absent from lockfile");
    const manifest = installed.resolve("cross-spawn/package.json");
    assert.equal(resolve(manifest).toLowerCase(),
      resolve(dir, "node_modules/cross-spawn/package.json").toLowerCase());
    assert.equal(installed("cross-spawn/package.json").version, expected.version);
    const spawn = installed("cross-spawn");
    const fixture = mkdtempSync(join(tmpdir(), "tesbo-spawn-"));
    try {
      const bin = join(fixture, "fixture bin");
      const cwd = join(fixture, "unrelated cwd");
      mkdirSync(bin);
      mkdirSync(cwd);
      const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
      assert(pathKey, "Windows PATH not available");
      const env = { ...process.env, [pathKey]: bin + delimiter + process.env[pathKey] };
      const expectedDirectory = resolve(bin).toLowerCase();
      assert.notEqual(resolve(cwd).toLowerCase(), expectedDirectory);
      for (const extension of [".cmd", ".bat"]) {
        const command = "tesbo-own-directory-" + extension.slice(1);
        const script = join(bin, command + extension);
        writeFileSync(script, "@echo %~dp0\r\n");
        // Direct path is a neighboring control; the bare name exercises PATH resolution.
        for (const target of [script, command]) {
          const options = { cwd, env, windowsHide: true };
          const sync = spawn.sync(target, [], { ...options, encoding: "utf8", timeout: 10_000 });
          assert.ifError(sync.error);
          assert.equal(sync.signal, null);
          assert.equal(sync.status, 0, sync.stderr);
          assert.equal(resolve(sync.stdout.trim()).toLowerCase(), expectedDirectory, target + " sync");
          const asyncOutput = await runAsync(spawn, target, options);
          assert.equal(resolve(asyncOutput.trim()).toLowerCase(), expectedDirectory, target + " async");
        }
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
}
