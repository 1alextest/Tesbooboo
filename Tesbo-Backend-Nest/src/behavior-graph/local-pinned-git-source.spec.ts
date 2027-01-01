import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPinnedGitSourceReader } from "./local-pinned-git-source";
import { captureVerifiedSourceDeclarations } from "./implementation-source-verifier";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

describe.each(["sha1", "sha256"])("real local pinned Git source reader (%s)", (objectFormat) => {
  let root: string;
  let commit: string;
  let reader: LocalPinnedGitSourceReader;
  const source = "export const route = '/login';\n";
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "tesbo-graph-git-"));
    execFileSync("git", ["init", "-b", "development", `--object-format=${objectFormat}`, root], { stdio: "pipe" });
    git("config", "user.name", "Tesbo CI");
    git("config", "user.email", "tesbo@invalid.test");
    writeFileSync(join(root, "login.ts"), source);
    git("add", "login.ts");
    git("commit", "-m", "baseline");
    commit = git("rev-parse", "HEAD");
    reader = await LocalPinnedGitSourceReader.fromConfiguredCheckout("test/application", root);
  });

  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("resolves a real immutable branch and verifies bytes against Git, not the worktree", async () => {
    expect(await reader.resolveRef("development")).toBe(commit);
    expect(await reader.listFilesAtCommit(commit)).toEqual(["login.ts"]);
    writeFileSync(join(root, "login.ts"), "uncommitted modifications");
    expect((await reader.readFileAtCommit(commit, "login.ts")).toString()).toBe(source);
    const observation = await captureVerifiedSourceDeclarations(reader, {
      projectId: "p1", refName: "development", expectedCommitSha: commit,
      proposedConcepts: [{
        kind: "route", key: "GET /login", filePath: "login.ts",
        lineStart: 1, lineEnd: 1, declarationSha256: digest(source.trimEnd())
      }]
    });
    expect(observation.files[0].contentSha256).toBe(digest(source));
    expect(observation.concepts).toHaveLength(1);
  });

  it("refuses branch movement between requested version and actual Git HEAD", async () => {
    writeFileSync(join(root, "login.ts"), "changed implementation\n");
    git("add", "login.ts");
    git("commit", "-m", "changed");
    await expect(captureVerifiedSourceDeclarations(reader, {
      projectId: "p1", refName: "development", expectedCommitSha: commit,
      proposedConcepts: []
    })).rejects.toThrow("ref moved");
  });

  it("ignores inherited Git environment overrides that could redirect the approved repository", async () => {
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = "/definitely/not/the/configured/git/dir";
    try {
      expect(await reader.resolveRef("development")).toBe(commit);
      expect((await reader.readFileAtCommit(commit, "login.ts")).toString()).toBe(source);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });

  it("rejects invalid ref names and unavailable paths rather than running Git arguments", async () => {
    await expect(reader.resolveRef("--upload-pack=/bin/sh")).rejects.toThrow("Invalid");
    await expect(reader.resolveRef("../main")).rejects.toThrow("Invalid");
    await expect(reader.readFileAtCommit(commit, "../.git/config")).rejects.toThrow("Invalid");
    await expect(reader.readFileAtCommit(commit, "untracked.txt")).rejects.toThrow("not in");
  });

  it("fails closed on symlinks in the pinned tree", async () => {
    // The reader inspects committed Git objects, not filesystem links. Create
    // a real symlink tree entry without requiring Windows symlink privileges.
    const target = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
      input: "login.ts", encoding: "utf8"
    }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${target},alias.ts`);
    git("commit", "-m", "symlink");
    const latest = git("rev-parse", "HEAD");
    expect(git("ls-tree", latest, "--", "alias.ts")).toBe(`120000 blob ${target}\talias.ts`);
    await expect(reader.listFilesAtCommit(latest)).rejects.toThrow("Unsupported Git object");
  });

  it.each(["commit", "tree", "blob"])("ignores local %s replacement metadata during source verification", async (replacement) => {
    const originalBlob = git("rev-parse", `${commit}:login.ts`);
    const originalTree = git("rev-parse", `${commit}^{tree}`);
    const changed = "export const route = '/changed';\n";
    git("checkout", "--detach");
    writeFileSync(join(root, "login.ts"), changed);
    writeFileSync(join(root, "extra.ts"), "extra\n");
    git("add", ".");
    git("commit", "-m", "successor");
    const successor = git("rev-parse", "HEAD");
    const changedBlob = git("rev-parse", "HEAD:login.ts");
    if (replacement === "commit") git("replace", commit, successor);
    else if (replacement === "tree") git("replace", originalTree, git("rev-parse", `${successor}^{tree}`));
    else git("replace", originalBlob, changedBlob);

    // The original branch still points at the original object. Prove the
    // substitution fixture actually affects ordinary Git reads.
    expect(git("rev-parse", "refs/heads/development")).toBe(commit);
    expect(git("show", `${commit}:login.ts`)).toBe(changed.trimEnd());
    const request = {
      projectId: "p1", refName: "development", expectedCommitSha: commit,
      proposedConcepts: [{
        kind: "route" as const, key: "GET /login", filePath: "login.ts",
        lineStart: 1, lineEnd: 1, declarationSha256: digest(source.trimEnd())
      }]
    };
    const observation = await captureVerifiedSourceDeclarations(reader, request);
    expect(observation.commitSha).toBe(commit);
    expect(observation.files).toEqual([{ path: "login.ts", contentSha256: digest(source) }]);
    expect(observation.concepts).toHaveLength(1);
    expect(await reader.listFilesAtCommit(commit)).toEqual(["login.ts"]);
    await expect(reader.readFileAtCommit(commit, "extra.ts")).rejects.toThrow("not in the selected Git commit");
    await expect(captureVerifiedSourceDeclarations(reader, {
      ...request,
      proposedConcepts: [{
        ...request.proposedConcepts[0], declarationSha256: digest(changed.trimEnd())
      }]
    })).rejects.toThrow("declaration bytes do not match source");
  });
});
