import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { StorageService } from "./storage.service";

/*
 * exists() deliberately answers true for S3 without contacting the bucket ("checked lazily via
 * the signed URL request itself"). verify() is the honest counterpart used where the product
 * claims bytes were checked: it stats locally, HEADs S3, and compares the metadata row's
 * recorded size so a truncated object is not reported as intact.
 */

function localConfig(uploadDir: string): Record<string, unknown> {
  return {
    storageDriver: "local",
    uploadDir,
    s3Bucket: "",
    s3BucketFolder: "",
    s3Region: "",
    s3Endpoint: undefined,
    s3ForcePathStyle: false,
    s3AccessKeyId: "",
    s3SecretAccessKey: ""
  };
}

function s3Service(): { service: StorageService; send: jest.Mock } {
  const service = new StorageService({
    ...localConfig("/unused"),
    storageDriver: "s3",
    s3Bucket: "evidence-bucket",
    s3BucketFolder: "staging",
    s3Region: "us-east-1"
  } as never);
  const send = jest.fn();
  (service as unknown as { s3: { send: jest.Mock } }).s3 = { send };
  return { service, send };
}

describe("StorageService.verify", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-storage-verify-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports a local object's real size and flags a metadata mismatch", async () => {
    const service = new StorageService(localConfig(dir) as never);
    fs.mkdirSync(path.join(dir, "evidence"), { recursive: true });
    fs.writeFileSync(path.join(dir, "evidence", "object.txt"), "1234567890");

    await expect(service.verify("evidence/object.txt", 10)).resolves.toEqual({
      available: true,
      bytes: 10,
      byteMismatch: false
    });
    await expect(service.verify("evidence/object.txt", 11)).resolves.toMatchObject({
      available: true,
      bytes: 10,
      byteMismatch: true
    });
  });

  it("reports a missing local object instead of throwing", async () => {
    const service = new StorageService(localConfig(dir) as never);
    await expect(service.verify("evidence/missing.txt", null)).resolves.toEqual({
      available: false,
      bytes: null,
      byteMismatch: false
    });
  });

  it("HEADs the prefixed S3 key and uses ContentLength", async () => {
    const { service, send } = s3Service();
    send.mockResolvedValueOnce({ ContentLength: 42 });

    await expect(service.verify("evidence/object.txt", 42)).resolves.toEqual({
      available: true,
      bytes: 42,
      byteMismatch: false
    });
    const command = send.mock.calls[0][0] as { constructor: { name: string }; input: Record<string, unknown> };
    expect(command.constructor.name).toBe("HeadObjectCommand");
    expect(command.input).toMatchObject({ Bucket: "evidence-bucket", Key: "staging/evidence/object.txt" });
  });

  it("reports an S3 object the HEAD cannot find as unavailable", async () => {
    const { service, send } = s3Service();
    send.mockRejectedValueOnce(Object.assign(new Error("NotFound"), { name: "NotFound" }));
    await expect(service.verify("evidence/missing.txt", null)).resolves.toEqual({
      available: false,
      bytes: null,
      byteMismatch: false
    });
  });

  it("compares an S3 ContentLength against the recorded size", async () => {
    const { service, send } = s3Service();
    send.mockResolvedValueOnce({ ContentLength: 7 });
    await expect(service.verify("evidence/object.txt", 12)).resolves.toMatchObject({
      available: true,
      bytes: 7,
      byteMismatch: true
    });
  });
});

describe("StorageService local path confinement", () => {
  let dir = "";
  let outside = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-storage-root-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-storage-outside-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("refuses a key that resolves outside the upload directory", async () => {
    // Keys are generated server-side today, but this is the boundary that turns one into a
    // filesystem path for every read, write and delete. A mistake there must fail loudly rather
    // than read, overwrite or unlink a file next to the upload directory.
    const service = new StorageService(localConfig(dir) as never);
    const escape = path.relative(dir, path.join(outside, "stolen.txt"));

    // Either barrier may answer first: the key allowlist rejects the characters, and the
    // containment check rejects a normalized path outside the root. Both are refusals.
    const refused = /unsupported characters|escapes the upload directory/;
    await expect(service.put(escape, Buffer.from("x"), "text/plain")).rejects.toThrow(refused);
    expect(fs.existsSync(path.join(outside, "stolen.txt"))).toBe(false);
    await expect(service.getBuffer("../outside.txt")).rejects.toThrow(refused);
    await expect(service.delete(escape)).rejects.toThrow(refused);
  });

  it("reports local unlink failures for strict compensation without changing default callers", async () => {
    const service = new StorageService(localConfig(dir) as never);
    const key = "evidence/object.txt";
    const target = path.join(dir, key);
    fs.mkdirSync(target, { recursive: true });
    await expect(service.delete(key)).resolves.toBeUndefined();
    await expect(service.delete(key, { throwOnFailure: true })).rejects.toMatchObject({ code: expect.any(String) });
    expect(fs.existsSync(target)).toBe(true);
    fs.rmdirSync(target);
    await expect(service.delete(key, { throwOnFailure: true })).resolves.toBeUndefined();
    await service.put(key, Buffer.from("evidence"), "text/plain");
    await expect(service.delete(key, { throwOnFailure: true })).resolves.toBeUndefined();
    expect(fs.existsSync(target)).toBe(false);
  });

  it("still reads and writes a normal nested key", async () => {
    const service = new StorageService(localConfig(dir) as never);
    await service.put("executions/project/run/file.txt", Buffer.from("ok"), "text/plain");
    await expect(service.getBuffer("executions/project/run/file.txt")).resolves.toEqual(Buffer.from("ok"));
  });
});


describe("StorageService.assertStoredBytes", () => {
  it("detects same-length substitution, truncation, excess and absence on actual local storage", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-storage-bytes-"));
    try {
      const service = new StorageService(localConfig(dir) as never);
      const key = "evidence/object.txt";
      const expected = Buffer.from("abcd");
      await service.put(key, expected, "text/plain");
      await expect(service.assertStoredBytes(key, expected)).resolves.toBeUndefined();
      for (const content of ["abce", "abc", "abcde"]) {
        await service.put(key, Buffer.from(content), "text/plain");
        if (content.length === expected.length) {
          await expect(service.verify(key, expected.length)).resolves.toMatchObject({ available: true, byteMismatch: false });
        }
        await expect(service.assertStoredBytes(key, expected)).rejects.toThrow("Stored evidence byte verification failed");
      }
      await service.delete(key);
      await expect(service.assertStoredBytes(key, expected)).rejects.toThrow("Stored evidence byte verification failed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the exact prefixed S3 key and compares bytes across stream chunks", async () => {
    const { service, send } = s3Service();
    send.mockResolvedValueOnce({ Body: Readable.from([Buffer.from("ab"), Buffer.from("cd")]), ContentLength: 4 });
    await expect(service.assertStoredBytes("evidence/object.txt", Buffer.from("abcd"))).resolves.toBeUndefined();
    expect(send.mock.calls[0][0].constructor.name).toBe("GetObjectCommand");
    expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: "evidence-bucket", Key: "staging/evidence/object.txt" });
  });

  it("refuses S3 mismatch even with matching length and destroys a rejected stream", async () => {
    const { service, send } = s3Service();
    const body = Readable.from([Buffer.from("abce"), Buffer.from("extra")]);
    send.mockResolvedValueOnce({ Body: body, ContentLength: 4 });
    await expect(service.assertStoredBytes("evidence/object.txt", Buffer.from("abcd"))).rejects.toThrow("Stored evidence byte verification failed");
    expect(body.destroyed).toBe(true);
  });

  it("refuses missing, oversized, truncated and interrupted S3 bodies without exposing provider errors", async () => {
    const { service, send } = s3Service();
    for (const result of [
      { Body: undefined },
      { Body: Readable.from([Buffer.from("abcde")]) },
      { Body: Readable.from([Buffer.from("abc")]) },
      { Body: Readable.from((async function* () {
        yield Buffer.from("abcd");
        throw Error("private provider diagnostic");
      })()) }
    ]) {
      send.mockResolvedValueOnce(result);
      await expect(service.assertStoredBytes("evidence/object.txt", Buffer.from("abcd"))).rejects.toThrow(/^Stored evidence byte verification failed$/);
    }
    send.mockRejectedValueOnce(Error("private provider diagnostic"));
    await expect(service.assertStoredBytes("evidence/object.txt", Buffer.from("abcd"))).rejects.toThrow(/^Stored evidence byte verification failed$/);
  });
});

describe("StorageService.compareStoredDigest", () => {
  const expected = Buffer.from("abcd");
  const digest = createHash("sha256").update(expected).digest("hex");

  it("compares retained digest and actual length on local storage, including same-size substitution", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesbo-admission-digest-"));
    try {
      const service = new StorageService(localConfig(dir) as never);
      const key = "evidence/object.txt";
      await service.put(key, expected, "text/plain");
      await expect(service.compareStoredDigest(key, expected.length, digest)).resolves.toBe("matched");
      for (const content of ["abce", "abc", "abcde"]) {
        await service.put(key, Buffer.from(content), "text/plain");
        if (content.length === expected.length) {
          await expect(service.verify(key, expected.length)).resolves.toMatchObject({ available: true, byteMismatch: false });
        }
        await expect(service.compareStoredDigest(key, expected.length, digest)).resolves.toBe("mismatched");
      }
      await service.delete(key);
      await expect(service.compareStoredDigest(key, expected.length, digest)).resolves.toBe("unavailable");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("hashes actual S3 chunks and withholds a match on interrupted, oversized or substituted streams", async () => {
    const { service, send } = s3Service();
    const signal = new AbortController().signal;
    const good = Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
    send.mockResolvedValueOnce({ Body: good, ContentLength: 4 });
    await expect(service.compareStoredDigest("evidence/object.txt", 4, digest, signal)).resolves.toBe("matched");
    expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: "evidence-bucket", Key: "staging/evidence/object.txt" });
    expect(send.mock.calls[0][1]).toEqual({ abortSignal: signal });
    for (const [body, outcome] of [
      [Readable.from([Buffer.from("abce")]), "mismatched"],
      [Readable.from([Buffer.from("abc")]), "mismatched"],
      [Readable.from([Buffer.from("abcde")]), "mismatched"],
      [Readable.from((async function* () { yield expected; throw Error("private diagnostic"); })()), "unavailable"]
    ] as const) {
      send.mockResolvedValueOnce({ Body: body, ContentLength: 4 });
      await expect(service.compareStoredDigest("evidence/object.txt", 4, digest)).resolves.toBe(outcome);
      expect(body.destroyed).toBe(true);
    }
    send.mockRejectedValueOnce(Error("private provider diagnostic"));
    await expect(service.compareStoredDigest("evidence/object.txt", 4, digest)).resolves.toBe("unavailable");
  });

  it("rejects invalid or already aborted bases without storage I/O", async () => {
    const { service, send } = s3Service();
    const controller = new AbortController();
    controller.abort();
    for (const length of [0, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(service.compareStoredDigest("evidence/object.txt", length, digest)).resolves.toBe("unavailable");
    }
    await expect(service.compareStoredDigest("evidence/object.txt", 4, "not-a-digest")).resolves.toBe("unavailable");
    await expect(service.compareStoredDigest("evidence/object.txt", 4, digest, controller.signal)).resolves.toBe("unavailable");
    expect(send).not.toHaveBeenCalled();
  });

  it("aborts a pending body read and does not turn partially consumed bytes into a match", async () => {
    const { service, send } = s3Service();
    const controller = new AbortController();
    const body = new Readable({ read() { this.push(expected); controller.abort(); } });
    send.mockResolvedValueOnce({ Body: body });
    await expect(service.compareStoredDigest("evidence/object.txt", 4, digest, controller.signal)).resolves.toBe("unavailable");
    expect(body.destroyed).toBe(true);
  });
});
