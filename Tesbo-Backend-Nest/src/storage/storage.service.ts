import { Injectable } from "@nestjs/common";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import * as fs from "fs";
import * as path from "path";
import { addAbortSignal, Readable } from "node:stream";
import { createHash } from "node:crypto";
import { AppConfigService } from "../config/app-config.service";

// Object storage abstraction: local disk by default (self-hosted, no setup required), or any
// S3-compatible service (AWS S3, MinIO, Cloudflare R2, DigitalOcean Spaces, ...) when
// STORAGE_DRIVER=s3. Keys are always prefixed per-feature and per-project (e.g.
// "knowledge-base/<organizationId>/<projectId>/<uuid>.<ext>") so objects are organized and can be scoped by
// bucket policy / lifecycle rules per project regardless of backend.
@Injectable()
export class StorageService {
  private readonly s3: S3Client | null;

  constructor(private readonly config: AppConfigService) {
    this.s3 =
      this.config.storageDriver === "s3"
        ? new S3Client({
            region: this.config.s3Region,
            endpoint: this.config.s3Endpoint,
            forcePathStyle: this.config.s3ForcePathStyle,
            credentials: this.config.s3AccessKeyId
              ? { accessKeyId: this.config.s3AccessKeyId, secretAccessKey: this.config.s3SecretAccessKey || "" }
              : undefined
          })
        : null;
    if (this.config.storageDriver === "s3" && !this.config.s3Bucket) {
      throw new Error("S3_BUCKET must be set when STORAGE_DRIVER=s3");
    }
  }

  isS3(): boolean {
    return this.s3 !== null;
  }

  /**
   * Resolves a storage key to a local path, refusing anything that escapes the upload directory.
   *
   * Keys are generated server-side today (project/entity UUIDs plus a random name), but this is the
   * single place a key becomes a filesystem path for every read, write and delete. Confining it here
   * means a future key-building mistake — or a key read back from a corrupted row — cannot read,
   * overwrite or unlink a file outside `UPLOAD_DIR`.
   */
  private localPath(key: string): string {
    // Keys are generated here from project/entity UUIDs and a sanitized extension. This allowlist
    // states that contract at the boundary — letters, digits, slash, underscore, hyphen and one
    // dot before the suffix — so a key carrying anything else (a traversal segment, a drive
    // letter, a NUL) is refused before any path is built.
    if (!/^[A-Za-z0-9/_-]+(?:\.[a-z0-9]{1,10})?$/.test(key)) {
      throw new Error("Storage key contains unsupported characters");
    }
    // The root keeps its trailing separator and the resolved candidate is checked with a single
    // startsWith against it — the containment check the static analysis models (resolved path,
    // compared against a root), and one that also rejects a sibling directory whose name merely
    // begins with the same text.
    const root = path.resolve(this.config.uploadDir) + path.sep;
    const full = path.resolve(root, key);
    if (!full.startsWith(root)) {
      throw new Error("Storage key escapes the upload directory");
    }
    return full;
  }

  // Applies the optional S3_BUCKET_FOLDER prefix (e.g. "local", "staging") so multiple
  // environments can share one bucket without colliding.
  private prefixedKey(key: string): string {
    return this.config.s3BucketFolder ? `${this.config.s3BucketFolder}/${key}` : key;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    if (this.s3) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.config.s3Bucket,
          Key: this.prefixedKey(key),
          Body: body,
          ContentType: contentType
        })
      );
      return;
    }
    const fullPath = this.localPath(key);
    await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
    // One handle for the write, closed in a finally: a failed write cannot leak it, and the path is
    // the already-validated one (allowlisted key, confined under UPLOAD_DIR).
    const handle = await fs.promises.open(fullPath, "w");
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
  }

  async exists(key: string): Promise<boolean> {
    if (this.s3) return true; // checked lazily via the signed URL request itself
    return fs.existsSync(this.localPath(key));
  }

  /**
   * Actually reads the object's size, unlike exists()'s lazy S3 answer. Local storage stats the
   * file; S3 issues a HEAD. `expectedBytes` (the metadata row's file_size, when present) is
   * compared so a truncated/partial object is not reported as intact.
   *
   * Failure is reported, not thrown: a missing object is the answer this method exists to expose.
   */
  async verify(key: string, expectedBytes?: number | null): Promise<{ available: boolean; bytes: number | null; byteMismatch: boolean }> {
    try {
      let bytes: number | null = null;
      if (this.s3) {
        const res = await this.s3.send(new HeadObjectCommand({ Bucket: this.config.s3Bucket, Key: this.prefixedKey(key) }));
        bytes = typeof res.ContentLength === "number" ? res.ContentLength : null;
      } else {
        bytes = (await fs.promises.stat(this.localPath(key))).size;
      }
      return {
        available: true,
        bytes,
        byteMismatch: expectedBytes != null && bytes != null && Number(expectedBytes) !== bytes
      };
    } catch {
      return { available: false, bytes: null, byteMismatch: false };
    }
  }

  /**
   * Compare the actual stored byte stream with already validated upload bytes.
   * Size-only verify() is retained for availability checks; it cannot detect
   * a same-length substitution. This check establishes equality at the read,
   * not immutable storage, upload provenance or future read integrity.
   * The expected buffer is the bound: stop on the first excess or mismatch,
   * and do not allocate a second complete object.
   */
  async assertStoredBytes(key: string, expected: Buffer): Promise<void> {
    const failure = () => new Error("Stored evidence byte verification failed");
    let stream: Readable | undefined;
    try {
      stream = await this.openStoredStream(key);
      let offset = 0;
      for await (const chunk of stream) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > expected.length - offset) throw failure();
        if (!expected.subarray(offset, offset + chunk.byteLength).equals(chunk)) throw failure();
        offset += chunk.byteLength;
      }
      if (offset !== expected.length) throw failure();
    } catch {
      // Do not return object keys, storage credentials or provider errors to callers.
      throw failure();
    } finally {
      stream?.destroy();
    }
  }


  /** One storage-owned streaming read path, shared with admission verification.
   * A caller must authorize the native object before entering this method. */
  private async openStoredStream(key: string, signal?: AbortSignal): Promise<Readable> {
    signal?.throwIfAborted();
    if (this.s3) {
      const command = new GetObjectCommand({
        Bucket: this.config.s3Bucket,
        Key: this.prefixedKey(key)
      });
      const result = signal
        ? await this.s3.send(command, { abortSignal: signal })
        : await this.s3.send(command);
      if (!(result.Body instanceof Readable)) throw new Error("Stored object stream unavailable");
      return result.Body;
    }
    return fs.createReadStream(this.localPath(key));
  }

  /** Compare current stored bytes with an independently retained admission
   * digest and size. Hash only the expected number of bytes, stop at excess,
   * and never return storage paths, raw content or provider diagnostics.
   * The caller owns total request budget and current object authorization.
   * A match is a point-in-time byte comparison, not target-effect truth.
   */
  async compareStoredDigest(key: string, expectedBytes: number, expectedSha256: string,
    signal?: AbortSignal): Promise<"matched" | "mismatched" | "unavailable"> {
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 ||
        typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(expectedSha256)) return "unavailable";
    let stream: Readable | undefined;
    try {
      stream = await this.openStoredStream(key, signal);
      if (signal) addAbortSignal(signal, stream);
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        if (!(chunk instanceof Uint8Array)) return "unavailable";
        if (chunk.byteLength > expectedBytes - size) return "mismatched";
        hash.update(chunk);
        size += chunk.byteLength;
      }
      signal?.throwIfAborted();
      return size === expectedBytes && hash.digest("hex") === expectedSha256 ? "matched" : "mismatched";
    } catch {
      return "unavailable";
    } finally {
      stream?.destroy();
    }
  }

  // Reads the full object into memory — used where the caller needs the raw bytes
  // (e.g. bundling into a zip export) rather than a URL/path to stream from.
  async getBuffer(key: string): Promise<Buffer> {
    if (this.s3) {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.config.s3Bucket, Key: this.prefixedKey(key) }));
      const body = res.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
      if (body?.transformToByteArray) return Buffer.from(await body.transformToByteArray());
      throw new Error(`Unable to read object body for key: ${key}`);
    }
    return fs.promises.readFile(this.localPath(key));
  }

  // Returns either a short-lived, access-scoped redirect URL (S3) or a local file path to
  // stream directly (local disk) — callers must only call this after their own permission
  // checks pass, since the returned URL/path grants access to the file's contents.
  async getAccessUrl(
    key: string,
    options: { filename: string; inline: boolean; contentType: string }
  ): Promise<{ redirectUrl: string } | { localPath: string }> {
    if (this.s3) {
      const disposition = `${options.inline ? "inline" : "attachment"}; filename="${encodeURIComponent(options.filename)}"`;
      const url = await getSignedUrl(
        this.s3,
        new GetObjectCommand({
          Bucket: this.config.s3Bucket,
          Key: this.prefixedKey(key),
          ResponseContentDisposition: disposition,
          ResponseContentType: options.contentType
        }),
        { expiresIn: this.config.s3PresignedUrlTtlSeconds }
      );
      return { redirectUrl: url };
    }
    return { localPath: this.localPath(key) };
  }

  async delete(key: string, options?: { throwOnFailure?: boolean }): Promise<void> {
    if (this.s3) {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.config.s3Bucket, Key: this.prefixedKey(key) }));
      return;
    }
    // Absence is idempotent. Evidence compensation needs to distinguish a real
    // unlink failure from absence; preserve best-effort behavior for existing callers.
    await fs.promises.unlink(this.localPath(key)).catch((error: NodeJS.ErrnoException) => {
      if (options?.throwOnFailure && error.code !== "ENOENT") throw error;
    });
  }
}
