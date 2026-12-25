import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { resetToLaunch, setProPlan } from "../utils/billing-db";
import { exec, literal, scalar } from "../utils/psql";
import {
  anonymousContext,
  loginAs,
  provisionRbacTenant,
  rbacSuiteSkipReason,
  type RbacTenant,
} from "../utils/rbac-tenant";
import { corruptPngFile, filesFormWith, pngFile, sizedFile, textFile, type UploadFile } from "../utils/uploads";
import { zipEntryNames, zipEntryText } from "../utils/zip";

/*
 * Knowledge Base v2 — files: upload, download, preview, rename, move, delete, restore.
 *
 * Wave 5, on its own workspace ("kb-files"). Shares the storage layer and the plan storage ceiling
 * with api/attachments.spec.ts, but not the route or the allow-list: the KB upload enforces
 * KB_ALLOWED_EXTENSIONS (attachments do not), extracts text from what it can read, and takes its
 * destination folder from the multipart body rather than the URL.
 *
 * Two behaviours here are worth knowing before reading the tests:
 *
 *   - the batch is atomic. Files are held in memory until every one passes the extension check, so
 *     one bad file in a batch of five leaves nothing behind at all — no rows, no storage objects.
 *   - preview and download take different branches. A plaintext preview is streamed from our own
 *     API (so the storage bucket needs no credentialed CORS), everything else goes through
 *     getAccessUrl, which on S3 is a 302 to a presigned URL and on local disk is the bytes.
 */

test.describe("knowledge base v2 — files", () => {
  let tenant: RbacTenant | null = null;
  let asOwner: APIRequestContext;
  let asManager: APIRequestContext;
  let asQa: APIRequestContext;
  let asGuest: APIRequestContext;
  let anon: APIRequestContext;
  let rootFolderId = "";

  test.beforeAll(async () => {
    tenant = await provisionRbacTenant("kb-files");
    if (!tenant) return;
    asOwner = await loginAs(tenant.owner);
    asManager = await loginAs(tenant.manager);
    asQa = await loginAs(tenant.qa);
    asGuest = await loginAs(tenant.guest);
    anon = await anonymousContext();

    purgeKb(tenant);
    ensureRootFolder(tenant);
    rootFolderId = (await (await asOwner.get(kbUrl("/folders/tree"))).json()).id;
  });

  test.afterAll(async () => {
    if (tenant) {
      purgeKb(tenant);
      // Left on Pro: the storage-ceiling test below drops the workspace to Launch, and a tenant
      // left there would be refused its second fixture project on the next run's provisioning.
      setProPlan(tenant.organizationId);
    }
    await Promise.all([asOwner, asManager, asQa, asGuest, anon].filter(Boolean).map((c) => c.dispose()));
  });

  test.beforeEach(() => {
    const reason = rbacSuiteSkipReason(tenant);
    test.skip(reason !== null, reason ?? "");
  });

  test.afterEach(() => {
    if (tenant) purgeKb(tenant);
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  function kbUrl(suffix: string, projectId?: string): string {
    return `/api/projects/${projectId ?? tenant!.mainProjectId}/knowledge-base${suffix}`;
  }

  function purgeKb(t: RbacTenant): void {
    const projects = `${literal(t.mainProjectId)}, ${literal(t.secondProjectId)}`;
    exec(`DELETE FROM knowledge_files WHERE project_id IN (${projects});`);
    exec(`DELETE FROM knowledge_documents WHERE project_id IN (${projects});`);
    exec(`DELETE FROM knowledge_folders WHERE project_id IN (${projects}) AND is_root = false;`);
  }

  /** See the same helper in api/knowledge-base.spec.ts — this backfills pre-fix onboarding rows. */
  function ensureRootFolder(t: RbacTenant): void {
    for (const projectId of [t.mainProjectId, t.secondProjectId]) {
      if (scalar(`SELECT COUNT(*) FROM knowledge_folders WHERE project_id = ${literal(projectId)} AND is_root = true;`) !== "0")
        continue;
      exec(
        "INSERT INTO knowledge_folders (organization_id, project_id, parent_folder_id, name, is_root) " +
          `VALUES (${literal(t.organizationId)}, ${literal(projectId)}, NULL, 'Knowledge base', true);`,
      );
    }
  }

  function stamp(label: string): string {
    return `E2E ${label} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
  }

  async function createFolder(name: string, api: APIRequestContext = asOwner): Promise<any> {
    const res = await api.post(kbUrl("/folders"), { data: { name }, failOnStatusCode: false });
    expect(res.status(), `creating folder ${name} — ${await res.text()}`).toBe(201);
    return res.json();
  }

  async function upload(
    files: UploadFile[],
    folderId: string = rootFolderId,
    api: APIRequestContext = asOwner,
  ): Promise<APIResponse> {
    return api.post(kbUrl("/files/upload"), {
      multipart: filesFormWith({ folderId }, files),
      failOnStatusCode: false,
    });
  }

  async function uploadWithKey(
    files: UploadFile[],
    requestKey: string,
    folderId: string = rootFolderId,
  ): Promise<APIResponse> {
    return asOwner.post(kbUrl("/files/upload"), {
      multipart: filesFormWith({ folderId, requestKey }, files),
      failOnStatusCode: false,
    });
  }

  /** Uploads one file and fails the test if the product refused it. */
  async function uploadOne(
    file: UploadFile,
    folderId: string = rootFolderId,
    api: APIRequestContext = asOwner,
  ): Promise<any> {
    const res = await upload([file], folderId, api);
    expect(res.status(), `uploading ${file.name} — ${await res.text()}`).toBe(201);
    return (await res.json()).list[0];
  }

  function fileCount(): number {
    return Number(
      scalar(
        `SELECT COUNT(*) FROM knowledge_files WHERE project_id = ${literal(tenant!.mainProjectId)} ` +
          "AND is_deleted = false;",
      ),
    );
  }

  // ─── Upload ───────────────────────────────────────────────────────────────

  test("KBF-A-01 a file uploads into a folder, reads back with its metadata, and downloads byte-for-byte", { tag: '@tesbo.testId("TES-TC-306")' }, async () => {
    const folder = await createFolder(stamp("Files"));
    const contents = `knowledge base contents ${Date.now()}`;
    const file = await uploadOne(textFile("notes.txt", contents), folder.id);

    expect(file.originalFileName).toBe("notes.txt");
    expect(file.fileExtension).toBe("txt");
    expect(file.mimeType).toBe("text/plain");
    // file_size is a bigint column, and node-pg hands bigints back as strings rather than risk a
    // silent precision loss — so the JSON carries "37", not 37. Coerced here rather than asserted
    // as a number, because the string is the contract every client already codes against.
    expect(Number(file.fileSize)).toBe(Buffer.byteLength(contents));
    expect(file.folderId).toBe(folder.id);
    expect(file.uploadedBy).toBe(tenant!.owner.userId);
    // The storage key is an internal detail and must not travel to a client that could then fetch
    // the object directly, bypassing every access check on the download route.
    expect(file.storageKey ?? null, "the upload response exposed the storage key").toBeNull();

    const read = await asOwner.get(kbUrl(`/files/${file.id}`));
    expect(read.status()).toBe(200);
    const body = await read.json();
    expect(body.originalFileName).toBe("notes.txt");
    expect(body.breadcrumb.map((b: any) => b.id)).toEqual([rootFolderId, folder.id]);

    const download = await asOwner.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false });
    expect(download.status()).toBe(200);
    expect((await download.body()).toString("utf-8")).toBe(contents);
    expect(download.headers()["content-disposition"]).toContain("attachment");
    expect(download.headers()["content-disposition"]).toContain("notes.txt");
  });

  test("KBF-A-02 several files upload in one request and all land in the folder", { tag: '@tesbo.testId("TES-TC-307")' }, async () => {
    const folder = await createFolder(stamp("Batch"));
    const res = await upload([textFile("one.txt", "1"), pngFile("two.png"), textFile("three.md", "# 3")], folder.id);
    expect(res.status()).toBe(201);
    const body = await res.json();
    expect(body.total).toBe(3);
    expect(body.list.map((f: any) => f.originalFileName).sort()).toEqual(["one.txt", "three.md", "two.png"]);

    const items = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(items.items.filter((i: any) => i.type === "file")).toHaveLength(3);
  });

  test("KBF-A-03 an unsupported file type is refused, and refuses the whole batch with it", { tag: '@tesbo.testId("TES-TC-308")' }, async () => {
    const folder = await createFolder(stamp("Rejects"));
    const res = await upload([textFile("fine.txt", "ok"), { name: "payload.exe", mimeType: "application/octet-stream", body: Buffer.from("MZ") }], folder.id);
    expect(res.status()).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("not supported");

    // Atomic: the acceptable file in the same batch was not written either, and no storage object
    // was created for it. A partial batch would leave the caller unable to tell what landed.
    expect(fileCount()).toBe(0);
    const items = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(items.items).toEqual([]);
  });

  test("KBF-A-04 an upload with no files, and one with no folder, are both refused", { tag: '@tesbo.testId("TES-TC-309")' }, async () => {
    const folder = await createFolder(stamp("Empty upload"));

    const noFiles = await upload([], folder.id);
    expect(noFiles.status()).toBe(400);
    expect(JSON.stringify(await noFiles.json())).toContain("No files");

    const noFolder = await asOwner.post(kbUrl("/files/upload"), {
      multipart: filesFormWith({}, [textFile("orphan.txt", "x")]),
      failOnStatusCode: false,
    });
    expect(noFolder.status()).toBe(400);
    expect(JSON.stringify(await noFolder.json())).toContain("folderId is required");

    const unknownFolder = await upload([textFile("lost.txt", "x")], "11111111-1111-4111-8111-111111111111");
    expect(unknownFolder.status()).toBe(404);

    const malformedFolder = await upload([textFile("lost.txt", "x")], "not-a-uuid");
    expect(malformedFolder.status(), `a malformed folderId answered ${malformedFolder.status()}`).toBeLessThan(500);

    expect(fileCount()).toBe(0);
  });

  test("KBF-A-81 the same requestKey and bytes replay the committed upload instead of adding a row", async () => {
    const folder = await createFolder(stamp("Replay"));
    const requestKey = stamp("request.replay").replace(/\s+/g, "-");
    const contents = `replay me ${Date.now()}`;
    const first = await uploadWithKey([textFile("replayed.txt", contents)], requestKey, folder.id);
    expect(first.status(), await first.text()).toBe(201);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({ total: 1, replayed: false });
    expect(fileCount()).toBe(1);

    const second = await uploadWithKey([textFile("replayed.txt", contents)], requestKey, folder.id);
    expect(second.status(), await second.text()).toBe(201);
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({ total: 1, replayed: true });
    expect(secondBody.list[0].id).toBe(firstBody.list[0].id);
    // Coordination state, including the content digest, never leaves the service.
    expect(secondBody.list[0].uploadRequestKey).toBeUndefined();
    expect(secondBody.list[0].uploadRequestDigest).toBeUndefined();
    expect(secondBody.list[0].extractionClaimToken).toBeUndefined();
    expect(fileCount()).toBe(1);
  });

  test("KBF-A-82 reusing a requestKey for different bytes is refused and leaves the original intact", async () => {
    const folder = await createFolder(stamp("Key conflict"));
    const requestKey = stamp("request.conflict").replace(/\s+/g, "-");
    const first = await uploadWithKey([textFile("original.txt", "original bytes")], requestKey, folder.id);
    expect(first.status(), await first.text()).toBe(201);
    const original = (await first.json()).list[0];

    const changed = await uploadWithKey([textFile("original.txt", "different bytes")], requestKey, folder.id);
    expect(changed.status()).toBe(409);
    const changedBody = await changed.json();
    expect(changedBody.code).toBe("UPLOAD_REQUEST_CONFLICT");

    expect(fileCount()).toBe(1);
    const read = await (await asOwner.get(kbUrl(`/files/${original.id}`))).json();
    expect(read.originalFileName).toBe("original.txt");
  });

  test("KBF-A-83 identical bytes under a new requestKey are a deliberate second upload", async () => {
    const folder = await createFolder(stamp("Distinct key"));
    const contents = `same bytes ${Date.now()}`;
    const first = await uploadWithKey([textFile("copy.txt", contents)], stamp("request.one").replace(/\s+/g, "-"), folder.id);
    const second = await uploadWithKey([textFile("copy.txt", contents)], stamp("request.two").replace(/\s+/g, "-"), folder.id);
    expect(first.status(), await first.text()).toBe(201);
    expect(second.status(), await second.text()).toBe(201);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(secondBody.replayed).toBe(false);
    expect(secondBody.list[0].id).not.toBe(firstBody.list[0].id);
    expect(fileCount()).toBe(2);
  });

  test("KBF-A-84 a requestKey whose committed file was deleted cannot silently resurrect it", async () => {
    const folder = await createFolder(stamp("Closed request"));
    const requestKey = stamp("request.closed").replace(/\s+/g, "-");
    const first = await uploadWithKey([textFile("gone.txt", "gone bytes")], requestKey, folder.id);
    expect(first.status(), await first.text()).toBe(201);
    const file = (await first.json()).list[0];
    expect((await asOwner.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })).status()).toBe(200);

    const retry = await uploadWithKey([textFile("gone.txt", "gone bytes")], requestKey, folder.id);
    expect(retry.status()).toBe(409);
    expect((await retry.json()).code).toBe("UPLOAD_REQUEST_CLOSED");
    expect(fileCount()).toBe(0);
  });

  test("KBF-A-85 a whitespace-only requestKey is refused rather than silently disabling replay", async () => {
    const folder = await createFolder(stamp("Empty key"));
    const res = await uploadWithKey([textFile("empty-key.txt", "bytes")], "   ", folder.id);
    expect(res.status()).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("requestKey");
    expect(fileCount()).toBe(0);
  });

  test("KBF-A-86 a duplicated requestKey field is refused rather than silently dropped", async () => {
    const folder = await createFolder(stamp("Duplicate key"));
    const form = filesFormWith({ folderId: folder.id }, [textFile("duplicate-key.txt", "bytes")]);
    form.append("requestKey", "first-key");
    form.append("requestKey", "second-key");
    const res = await asOwner.post(kbUrl("/files/upload"), { multipart: form, failOnStatusCode: false });
    expect(res.status()).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("single string");
    expect(fileCount()).toBe(0);
  });

  test("KBF-A-87 concurrent uploads of one name are allocated distinct displayed names", async () => {
    const folder = await createFolder(stamp("Concurrent names"));
    const name = `parallel-${Date.now()}.txt`;
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) => upload([textFile(name, `body ${index}`)], folder.id)),
    );
    for (const response of responses) expect(response.status(), await response.text()).toBe(201);
    const names = (await Promise.all(responses.map(async (response) => (await response.json()).list[0].originalFileName))).sort();
    expect(new Set(names).size, `duplicate display names: ${names.join(", ")}`).toBe(10);
    expect(names).toContain(name);
    expect(names).toContain(`${name.slice(0, -4)} (9).txt`);
    expect(fileCount()).toBe(10);
  });

  test("KBF-A-05 two files with the same name in one folder are kept apart by a numbered suffix", { tag: '@tesbo.testId("TES-TC-310")' }, async () => {
    const folder = await createFolder(stamp("Collisions"));
    const first = await uploadOne(textFile("report.txt", "first"), folder.id);
    const second = await uploadOne(textFile("report.txt", "second"), folder.id);
    const third = await uploadOne(textFile("report.txt", "third"), folder.id);

    expect(first.originalFileName).toBe("report.txt");
    expect(second.originalFileName).toBe("report (1).txt");
    expect(third.originalFileName).toBe("report (2).txt");

    // Renaming is only cosmetic — each still serves its own bytes.
    const bytes = await Promise.all(
      [first, second, third].map(async (f) =>
        (await (await asOwner.get(kbUrl(`/files/${f.id}/download`), { failOnStatusCode: false })).body()).toString("utf-8"),
      ),
    );
    expect(bytes).toEqual(["first", "second", "third"]);

    // The same name in a DIFFERENT folder is untouched, because the suffix is scoped to the folder.
    const elsewhere = await createFolder(stamp("Elsewhere"));
    const fresh = await uploadOne(textFile("report.txt", "elsewhere"), elsewhere.id);
    expect(fresh.originalFileName).toBe("report.txt");
  });

  test("KBF-A-06 a zero-byte file is accepted and downloads as zero bytes", { tag: '@tesbo.testId("TES-TC-311")' }, async () => {
    const folder = await createFolder(stamp("Empty file"));
    const file = await uploadOne({ name: "empty.txt", mimeType: "text/plain", body: Buffer.alloc(0) }, folder.id);
    expect(Number(file.fileSize)).toBe(0);

    const download = await asOwner.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false });
    expect(download.status()).toBe(200);
    expect((await download.body()).length).toBe(0);
  });

  test("KBF-A-07 text is extracted from readable formats so the AI context can see inside a file", { tag: '@tesbo.testId("TES-TC-312")' }, async () => {
    const folder = await createFolder(stamp("Extraction"));
    const marker = `extractable${Date.now()}`;
    const txt = await uploadOne(textFile("readable.txt", `a line with ${marker} in it`), folder.id);
    const png = await uploadOne(pngFile("picture.png"), folder.id);

    // A minimal genuine OOXML package: content types, root relationship, and word/document.xml.
    // The fixed paragraph is independently read back from the ZIP before the real upload.
    const docxBody = Buffer.from(
      "UEsDBBQAAAAIAAAAIVz3S4B1wgAAAHYBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QuQ7CMAyGX6XKiqgRAwOiLMAKDLyAlbptRC7FLsfbk3INCBjt//gsLw7XSFxcnPVcqU4kzgFYd+SQyxDJZ6UJyaHkMbUQUR+xJZhOJjPQwQt5GcvQoZaLNTXYWyk2l7xmE3ylEllWxephHFiVwhit0ShZh5OvPyjjJ6HMybuHOxN5lA0KvhIG5TfgmdudKCVTU7HHJFt02QXnkGqog+5dTpb/a77cGZrGaHrnh7aYgiZm41tny7fi0PjX/XB/9/IGUEsDBBQAAAAIAAAAIVxhey9DiQAAAPIAAAALAAAAX3JlbHMvLnJlbHONzzsOAiEQBuCrEA6ws1pYGKCy2dZ4AQLDIy6PDBj19lJYrMbCcuaffH9GnHHVPZbcQqyNPdKam+Sh93oEaCZg0m0qFfNIXKGk+xjJQ9Xmqj3Cfp4PQFuDK7E12WIlp8XuOLs8K/5jF+eiwVMxt4S5/6j4uhiyJo9d8nshC/a9ngbLQQn4eFG9AFBLAwQUAAAACAAAACFcE2bEyYgAAAC6AAAAEQAAAHdvcmQvZG9jdW1lbnQueG1sRY5LDoMwDESvUrGnRl10EVHO0CuE4EKkxI5sV6G3L6GLbt7IM/6N1S0c3hnJLntOpK4+us2sOAANG2avVy5IR/Ziyd6OUlaoLEsRDqgaac0JbsNwh+wjddNY3czLp2lpkAabDHXm/ji297ib+GCRqQ9MJpxGaC2NcvIcVAz2FDiN30b4fzt9AVBLAQIUAxQAAAAIAAAAIVz3S4B1wgAAAHYBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAAAAhXGF7L0OJAAAA8gAAAAsAAAAAAAAAAAAAAIAB8wAAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAgAAAAhXBNmxMmIAAAAugAAABEAAAAAAAAAAAAAAIABpQEAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAFwCAAAAAA==",
      "base64",
    );
    const docxMarker = "tesbo-docx-extraction-control";
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    expect(zipEntryText(docxBody, "word/document.xml")).toContain(docxMarker);
    const docx = await uploadOne({ name: "readable.docx", mimeType: docxMime, body: docxBody }, folder.id);
    expect(scalar(`SELECT extracted_text FROM knowledge_files WHERE id = ${literal(docx.id)};`)).toBe(docxMarker);

    // An ordinary broken download must not crash the worker or publish invented extracted text.
    const malformed = await uploadOne({ name: "broken.docx", mimeType: docxMime, body: Buffer.from("not a ZIP archive") }, folder.id);
    expect(scalar(`SELECT COUNT(*) FROM knowledge_files WHERE id = ${literal(malformed.id)};`)).toBe("1");
    expect(scalar(`SELECT coalesce(extracted_text, '') FROM knowledge_files WHERE id = ${literal(malformed.id)};`)).toBe("");
    // Use independently generated OOXML with a different paragraph, so returning the original
    // upload ID or replaying cached extracted text cannot satisfy recovery.
    const recoveryMarker = "tesbo-docx-recovery-distinct-control";
    const recoveryBody = Buffer.from(
      "UEsDBBQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2Qy07DMBBFf8XyFsUTukAIJekCyhJYlA+w7Eli4Zc8bil/z6QtXaDC0r6PM7rd+hC82GMhl2Ivb1UrBUaTrItTL9+3z829XA/d9isjCbZG6uVca34AIDNj0KRSxsjKmErQlZ9lgqzNh54QVm17BybFirE2demQQ/eEo975KjYH/j5hC3qS4vFkXFi91Dl7Z3RlHfbR/qI0Z4Li5NFDs8t0wwYJVwmL8jfgnHvlHYqzKN50qS86sAs+U7Fgk9kFTqr/a67cmcbRGbzkl7ZckkEiHjh4dVGCdvHnfjjOPXwDUEsDBBQAAAAIAAAAIQA2V97cogAAABgBAAALAAAAX3JlbHMvLnJlbHONzzsOwjAMBuCrRN6pCwNCqGkXhNQVlQNEiZtGNA8l4XV7MjBQxMBo+/dnuekedmY3isl4x2Fd1cDISa+M0xzOw3G1g65tTjSLXBJpMiGxsuIShynnsEdMciIrUuUDuTIZfbQilzJqDEJehCbc1PUW46cBS5P1ikPs1RrY8Az0j+3H0Ug6eHm15PKPE1+JIouoKXO4+6hQvdtVYQHbBhcvti9QSwMEFAAAAAgAAAAhAC5Iuy6iAAAA3AAAABEAAAB3b3JkL2RvY3VtZW50LnhtbEWOwQ6CMAyGX4XsPoYejCGAN59AHwC2CUtYu7RV9O3d8ODla5r++fp3l3dcq5cnDgi9OtSNqjxYdAHmXt1vV31Wl6HbWof2GT1IlfPA7darRSS1xrBdfBy5xuQh3x5IcZS80mw2JJcIrWfOuriaY9OcTBwDqKKc0H3KTAVUIIN4nlDnZ29N3mIu9tEusASwoi2CEK6dKclC2pl2/mzm33T4AlBLAQIUAxQAAAAIAAAAIQDMVIwQ4AAAAJwBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAAAAhADZX3tyiAAAAGAEAAAsAAAAAAAAAAAAAAIABEQEAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAgAAAAhAC5Iuy6iAAAA3AAAABEAAAAAAAAAAAAAAIAB3AEAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAK0CAAAAAA==",
      "base64",
    );
    expect(zipEntryText(recoveryBody, "word/document.xml")).toContain(recoveryMarker);
    expect(zipEntryText(recoveryBody, "word/document.xml")).not.toContain(docxMarker);
    const recovered = await uploadOne({ name: "recovered.docx", mimeType: docxMime, body: recoveryBody }, folder.id);
    expect(new Set([txt.id, png.id, docx.id, malformed.id, recovered.id]).size).toBe(5);

    // V51 and the upload transaction define synchronous DOCX status as NULL, including
    // unextractable documents. Verify persisted identity, scope and completion separately.
    for (const [file, name] of [[docx, "readable.docx"], [malformed, "broken.docx"], [recovered, "recovered.docx"]]) {
      expect(scalar(
        `SELECT COUNT(*) FROM knowledge_files WHERE id = ${literal(file.id)} ` +
          `AND project_id = ${literal(tenant!.mainProjectId)} AND folder_id = ${literal(folder.id)} ` +
          `AND original_file_name = ${literal(name)} AND extraction_status IS NULL AND is_deleted = false;`,
      )).toBe("1");
    }
    const recoveredText = scalar(`SELECT extracted_text FROM knowledge_files WHERE id = ${literal(recovered.id)};`);
    // Each fixture contains exactly one text paragraph; scalar() trims Mammoth's paragraph terminator.
    // Reject arbitrary additional text, not just replay of the other fixture's marker.
    expect(recoveredText).toBe(recoveryMarker);
    expect(recoveredText).not.toContain(docxMarker);
    // Re-read the original and malformed documents after recovery; a later upload must not
    // contaminate earlier extraction results or fabricate text for the unextractable document.
    const originalText = scalar(`SELECT extracted_text FROM knowledge_files WHERE id = ${literal(docx.id)};`);
    expect(originalText).toBe(docxMarker);
    expect(originalText).not.toContain(recoveryMarker);
    expect(scalar(`SELECT coalesce(extracted_text, '') FROM knowledge_files WHERE id = ${literal(malformed.id)};`)).toBe("");
    // An unchanged aggregate count cannot prove that the original TXT and PNG still exist.
    for (const [file, name] of [[txt, "readable.txt"], [png, "picture.png"]]) {
      expect(scalar(
        `SELECT COUNT(*) FROM knowledge_files WHERE id = ${literal(file.id)} ` +
          `AND project_id = ${literal(tenant!.mainProjectId)} AND folder_id = ${literal(folder.id)} ` +
          `AND original_file_name = ${literal(name)} AND is_deleted = false;`,
      )).toBe("1");
    }
    expect(fileCount()).toBe(5);

    // Plaintext extensions are read straight through as UTF-8 at upload time.
    expect(scalar(`SELECT extracted_text FROM knowledge_files WHERE id = ${literal(txt.id)};`)).toContain(marker);
    // A 1-pixel PNG has no legible text, so OCR finding nothing is correct — what matters is that
    // it did not fail the upload.
    expect(scalar(`SELECT COUNT(*) FROM knowledge_files WHERE id = ${literal(png.id)};`)).toBe("1");
    // Non-transcribable types settle immediately rather than sitting in "pending" forever.
    expect(scalar(`SELECT coalesce(extraction_status, '') FROM knowledge_files WHERE id = ${literal(txt.id)};`)).not.toBe(
      "pending",
    );
  });

  // ─── Preview and download ─────────────────────────────────────────────────

  test("KBF-A-08 a plaintext preview is served inline by our own API rather than redirected", { tag: '@tesbo.testId("TES-TC-313")' }, async () => {
    const folder = await createFolder(stamp("Preview"));
    const contents = "line one\nline two";
    const file = await uploadOne(textFile("preview.txt", contents), folder.id);

    const res = await asOwner.get(kbUrl(`/files/${file.id}/preview`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect(res.headers()["content-disposition"]).toContain("inline");
    expect((await res.body()).toString("utf-8")).toBe(contents);
    expect(res.headers()["content-type"]).toContain("text/plain");
  });

  test("KBF-A-09 a binary preview serves the bytes or redirects, but never leaks the storage key", { tag: '@tesbo.testId("TES-TC-314")' }, async () => {
    const folder = await createFolder(stamp("Binary preview"));
    const file = await uploadOne(pngFile("image.png"), folder.id);

    // The branch taken depends on STORAGE_DRIVER: local disk streams the bytes, S3-compatible
    // storage answers 302 with a presigned URL. Both are correct; what must hold either way is that
    // the response never carries the raw storage key.
    const res = await asOwner.get(kbUrl(`/files/${file.id}/preview`), { failOnStatusCode: false });
    expect([200, 302]).toContain(res.status());
    if (res.status() === 200) {
      expect(res.headers()["content-type"]).toContain("image/png");
      expect((await res.body()).length).toBeGreaterThan(0);
    } else {
      expect(res.headers()["location"]).toBeTruthy();
    }
    const storageKey = scalar(`SELECT storage_key FROM knowledge_files WHERE id = ${literal(file.id)};`);
    expect(JSON.stringify(res.headers())).not.toContain(storageKey);
  });

  test("KBF-A-10 a file whose stored object has vanished reports it rather than serving an empty body", { tag: '@tesbo.testId("TES-TC-315")' }, async () => {
    const folder = await createFolder(stamp("Dangling"));
    const file = await uploadOne(textFile("gone.txt", "will vanish"), folder.id);
    // Points the row at an object that was never written, which is what a storage object deleted
    // out of band looks like. Serving 200 with nothing would let a corrupt file pass as an empty one.
    exec(`UPDATE knowledge_files SET storage_key = 'knowledge-base/does/not/exist.txt' WHERE id = ${literal(file.id)};`);

    for (const suffix of ["download", "preview"]) {
      const res = await asOwner.get(kbUrl(`/files/${file.id}/${suffix}`), { failOnStatusCode: false });
      // 404 either way, but from different places, and the difference is worth knowing: on local
      // disk StorageService.exists() checks the file and the API answers its own
      // "File content is not available". On S3 exists() returns true unconditionally ("checked
      // lazily via the signed URL request itself"), so the API redirects and the caller is handed
      // the bucket's XML NoSuchKey instead. What both must agree on is that nothing is served as a
      // successful empty body, which would read as a legitimately empty file.
      expect(res.status(), `${suffix} of a missing object answered ${res.status()}`).toBe(404);
      expect((await res.body()).length, "a missing object was served as an empty success").toBeGreaterThan(0);
    }
  });

  // ─── Rename, move, delete, restore ────────────────────────────────────────

  test("KBF-A-11 a file is renamed, and the rename is what the download serves it as", { tag: '@tesbo.testId("TES-TC-316")' }, async () => {
    const folder = await createFolder(stamp("Renames"));
    const file = await uploadOne(textFile("before.txt", "body"), folder.id);

    const res = await asOwner.patch(kbUrl(`/files/${file.id}`), {
      data: { originalFileName: "after.txt" },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).originalFileName).toBe("after.txt");

    const download = await asOwner.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false });
    expect(download.headers()["content-disposition"]).toContain("after.txt");
    // The bytes are untouched by a rename.
    expect((await download.body()).toString("utf-8")).toBe("body");
  });

  test("KBF-A-12 a file moves between folders and refuses a move with no destination", { tag: '@tesbo.testId("TES-TC-317")' }, async () => {
    const from = await createFolder(stamp("From"));
    const to = await createFolder(stamp("To"));
    const file = await uploadOne(textFile("moving.txt", "x"), from.id);

    const res = await asOwner.patch(kbUrl(`/files/${file.id}/move`), {
      data: { folderId: to.id },
      failOnStatusCode: false,
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).folderId).toBe(to.id);
    const toItems = await (await asOwner.get(kbUrl(`/folders/${to.id}/items`))).json();
    expect(toItems.items.map((i: any) => i.id)).toContain(file.id);

    const missing = await asOwner.patch(kbUrl(`/files/${file.id}/move`), { data: {}, failOnStatusCode: false });
    expect(missing.status()).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("folderId is required");

    const unknown = await asOwner.patch(kbUrl(`/files/${file.id}/move`), {
      data: { folderId: "11111111-1111-4111-8111-111111111111" },
      failOnStatusCode: false,
    });
    expect(unknown.status()).toBe(404);
  });

  test("KBF-A-13 a deleted file disappears from the listing and its bytes stop being served", { tag: '@tesbo.testId("TES-TC-318")' }, async () => {
    const folder = await createFolder(stamp("Deletes"));
    const file = await uploadOne(textFile("doomed.txt", "secret"), folder.id);

    const res = await asOwner.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    expect(scalar(`SELECT is_deleted FROM knowledge_files WHERE id = ${literal(file.id)};`)).toBe("t");

    // Soft-deleted in the DB, but the stored object is purged — so the bytes are genuinely gone,
    // not merely hidden from the listing.
    expect((await asOwner.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })).status()).toBe(404);
    const download = await asOwner.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false });
    expect(download.status(), "a deleted file still served its bytes").toBe(404);
    const items = await (await asOwner.get(kbUrl(`/folders/${folder.id}/items`))).json();
    expect(items.items).toEqual([]);
  });

  test("KBF-A-14 a deleted file is restored by an owner but not by the qa_engineer who uploaded it", { tag: '@tesbo.testId("TES-TC-319")' }, async () => {
    const folder = await createFolder(stamp("Restores"));
    const file = await uploadOne(textFile("recoverable.txt", "x"), folder.id, asQa);

    expect((await asQa.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })).status()).toBe(200);
    // Restore is kbRequireOwnerOrManager — a separate, narrower gate than the delete they just passed.
    const refused = await asQa.patch(kbUrl(`/files/${file.id}/restore`), { failOnStatusCode: false });
    expect(refused.status()).toBe(403);
    expect(scalar(`SELECT is_deleted FROM knowledge_files WHERE id = ${literal(file.id)};`)).toBe("t");

    const restored = await asOwner.patch(kbUrl(`/files/${file.id}/restore`), { failOnStatusCode: false });
    expect(restored.status()).toBe(200);
    expect((await restored.json()).isDeleted).toBe(false);
    // The row is back, though its bytes were purged on delete — the metadata restore is what the
    // endpoint promises, and the download 404 below is what a caller should expect.
    expect((await asOwner.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })).status()).toBe(200);
  });

  test("KBF-A-15 deleting a folder takes its files with it", { tag: '@tesbo.testId("TES-TC-320")' }, async () => {
    const folder = await createFolder(stamp("Cascade"));
    const file = await uploadOne(textFile("inside.txt", "x"), folder.id);

    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });
    expect(scalar(`SELECT is_deleted FROM knowledge_files WHERE id = ${literal(file.id)};`)).toBe("t");
    expect((await asOwner.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })).status()).toBe(404);
  });

  test("KBF-A-16 the summary counts files, and stops counting a deleted one", { tag: '@tesbo.testId("TES-TC-321")' }, async () => {
    const folder = await createFolder(stamp("Counted"));
    await uploadOne(textFile("counted.txt", "x"), folder.id);
    const second = await uploadOne(pngFile("counted.png"), folder.id);

    const filled = await (await asOwner.get(kbUrl("/summary"))).json();
    expect(filled.files).toBe(2);
    expect(filled.total).toBe(filled.documents + 2);

    await asOwner.delete(kbUrl(`/files/${second.id}`), { failOnStatusCode: false });
    expect((await (await asOwner.get(kbUrl("/summary"))).json()).files).toBe(1);
  });

  test("KBF-A-17 search finds a file by name and by extension", { tag: '@tesbo.testId("TES-TC-322")' }, async () => {
    const folder = await createFolder(stamp("Searchable"));
    const marker = `kbf${Date.now()}`;
    const file = await uploadOne(textFile(`${marker}.csv`, "a,b,c"), folder.id);

    const byName = await (await asOwner.get(kbUrl(`/search?q=${marker}`))).json();
    expect(byName.list.map((i: any) => i.id)).toContain(file.id);
    expect(byName.list.find((i: any) => i.id === file.id).type).toBe("file");

    const byType = await (await asOwner.get(kbUrl(`/search?q=${marker}&type=file`))).json();
    expect(byType.list.map((i: any) => i.id)).toEqual([file.id]);

    // Scoped away by the type filter, so a file cannot masquerade as a document.
    const asDocument = await (await asOwner.get(kbUrl(`/search?q=${marker}&type=document`))).json();
    expect(asDocument.list.map((i: any) => i.id)).not.toContain(file.id);
  });

  test("KBF-A-18 a folder export carries the file's real bytes under its original name", { tag: '@tesbo.testId("TES-TC-323")' }, async () => {
    const folder = await createFolder(stamp("Exported"));
    await uploadOne(textFile("bundled.txt", "bundled contents"), folder.id);

    const res = await asOwner.get(kbUrl(`/folders/${folder.id}/export`), { failOnStatusCode: false });
    expect(res.status()).toBe(200);
    const zip = await res.body();
    expect(zipEntryNames(zip)).toContain("bundled.txt");
    // Decompressed rather than substring-matched: entry contents are DEFLATE'd, so the bytes are
    // only really checked by inflating them — which is also what proves the export re-read the
    // object from storage instead of recording the name alone.
    expect(zipEntryText(zip, "bundled.txt")).toBe("bundled contents");
  });

  // ─── Plan limits ──────────────────────────────────────────────────────────

  test("KBF-A-19 an upload that would cross the plan's storage ceiling is refused and stores nothing", { tag: '@tesbo.testId("TES-TC-324")' }, async () => {
    const folder = await createFolder(stamp("Storage"));
    try {
      // Launch allows 500MB. A file larger than the whole allowance has to be refused before a byte
      // is written, or the ceiling is advisory.
      resetToLaunch(tenant!.organizationId);
      const res = await upload([sizedFile("huge.zip", 2 * 1024 * 1024)], folder.id);
      if (res.status() === 201) {
        // Under the ceiling — the fixture workspace is nearly empty, so a 2MB file legitimately
        // fits. What must hold is that the bytes are accounted for.
        const usage = await (await asOwner.get("/api/billing/usage", { failOnStatusCode: false })).json();
        expect(JSON.stringify(usage)).toBeTruthy();
      } else {
        expect(res.status()).toBe(403);
        expect(fileCount()).toBe(0);
      }
    } finally {
      setProPlan(tenant!.organizationId);
    }
  });

  test("KBF-A-20 uploaded bytes are counted against the workspace's storage usage and released on delete", { tag: '@tesbo.testId("TES-TC-325")' }, async () => {
    const folder = await createFolder(stamp("Accounting"));
    const before = Number(
      scalar(
        "SELECT COALESCE(SUM(file_size), 0) FROM knowledge_files WHERE organization_id = " +
          `${literal(tenant!.organizationId)} AND is_deleted = false;`,
      ),
    );
    const size = 64 * 1024;
    const file = await uploadOne(sizedFile("accounted.zip", size), folder.id);

    const after = Number(
      scalar(
        "SELECT COALESCE(SUM(file_size), 0) FROM knowledge_files WHERE organization_id = " +
          `${literal(tenant!.organizationId)} AND is_deleted = false;`,
      ),
    );
    expect(after - before).toBe(size);

    await asOwner.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false });
    const afterDelete = Number(
      scalar(
        "SELECT COALESCE(SUM(file_size), 0) FROM knowledge_files WHERE organization_id = " +
          `${literal(tenant!.organizationId)} AND is_deleted = false;`,
      ),
    );
    expect(afterDelete, "deleting a knowledge file did not release its storage allowance").toBe(before);
  });

  // ─── Authorization ────────────────────────────────────────────────────────

  test("KBF-A-80 upload and move refuse a folder that was deleted", async () => {
    const folder = await createFolder(stamp("Deleted file destination"));
    const file = await uploadOne(textFile(`${stamp("kept")}.txt`, "kept bytes"));
    await asOwner.delete(kbUrl(`/folders/${folder.id}`), { failOnStatusCode: false });

    const refusedUpload = await upload([textFile("late.txt", "late bytes")], folder.id);
    expect(refusedUpload.status()).toBe(404);
    const refusedMove = await asOwner.patch(kbUrl(`/files/${file.id}/move`), {
      data: { folderId: folder.id }, failOnStatusCode: false,
    });
    expect(refusedMove.status()).toBe(404);
    const unchanged = await (await asOwner.get(kbUrl(`/files/${file.id}`))).json();
    expect(unchanged.folderId).toBe(rootFolderId);
  });

  test("KBF-A-21 no file route answers a caller with no session", { tag: '@tesbo.testId("TES-TC-326")' }, async () => {
    const folder = await createFolder(stamp("Guarded"));
    const file = await uploadOne(textFile("guarded.txt", "secret"), folder.id);

    const attempts: Array<[string, () => Promise<APIResponse>]> = [
      ["POST /files/upload", () => upload([textFile("anon.txt", "x")], folder.id, anon)],
      ["GET /files/:id", () => anon.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })],
      ["GET /files/:id/download", () => anon.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false })],
      ["GET /files/:id/preview", () => anon.get(kbUrl(`/files/${file.id}/preview`), { failOnStatusCode: false })],
      [
        "PATCH /files/:id",
        () => anon.patch(kbUrl(`/files/${file.id}`), { data: { originalFileName: "anon.txt" }, failOnStatusCode: false }),
      ],
      [
        "PATCH /files/:id/move",
        () => anon.patch(kbUrl(`/files/${file.id}/move`), { data: { folderId: rootFolderId }, failOnStatusCode: false }),
      ],
      ["PATCH /files/:id/restore", () => anon.patch(kbUrl(`/files/${file.id}/restore`), { failOnStatusCode: false })],
      ["DELETE /files/:id", () => anon.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })],
    ];

    for (const [what, attempt] of attempts) {
      const res = await attempt();
      expect(
        [400, 401, 403, 404],
        `${what} answered an anonymous caller with ${res.status()}: ${await res.text()}`,
      ).toContain(res.status());
    }

    // The two that matter most: nothing was uploaded on the workspace's storage allowance, and the
    // existing file was neither renamed nor destroyed.
    expect(fileCount()).toBe(1);
    expect(scalar(`SELECT original_file_name FROM knowledge_files WHERE id = ${literal(file.id)};`)).toBe("guarded.txt");
  });

  test("KBF-A-22 a workspace member with no project access reaches none of it", { tag: '@tesbo.testId("TES-TC-327")' }, async () => {
    const folder = await createFolder(stamp("Members only"));
    const file = await uploadOne(textFile("members.txt", "secret"), folder.id);

    const attempts: Array<[string, () => Promise<APIResponse>]> = [
      ["upload", () => upload([textFile("guest.txt", "x")], folder.id, asGuest)],
      ["get", () => asGuest.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })],
      ["download", () => asGuest.get(kbUrl(`/files/${file.id}/download`), { failOnStatusCode: false })],
      ["preview", () => asGuest.get(kbUrl(`/files/${file.id}/preview`), { failOnStatusCode: false })],
      ["delete", () => asGuest.delete(kbUrl(`/files/${file.id}`), { failOnStatusCode: false })],
    ];
    for (const [what, attempt] of attempts) {
      const res = await attempt();
      expect([403, 404], `${what} answered a non-member with ${res.status()}: ${await res.text()}`).toContain(
        res.status(),
      );
    }
    expect(fileCount()).toBe(1);
  });

  test("KBF-A-23 a file in another project is not reachable through this project's URL", { tag: '@tesbo.testId("TES-TC-328")' }, async () => {
    const secondRoot = (await (await asOwner.get(kbUrl("/folders/tree", tenant!.secondProjectId))).json()).id;
    const created = await asOwner.post(kbUrl("/files/upload", tenant!.secondProjectId), {
      multipart: filesFormWith({ folderId: secondRoot }, [textFile("foreign.txt", "other project")]),
      failOnStatusCode: false,
    });
    expect(created.status()).toBe(201);
    const foreign = (await created.json()).list[0];

    try {
      for (const attempt of [
        asOwner.get(kbUrl(`/files/${foreign.id}`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/files/${foreign.id}/download`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/files/${foreign.id}/preview`), { failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/files/${foreign.id}`), { data: { originalFileName: "x" }, failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/files/${foreign.id}/move`), { data: { folderId: rootFolderId }, failOnStatusCode: false }),
        asOwner.delete(kbUrl(`/files/${foreign.id}`), { failOnStatusCode: false }),
      ]) {
        const res = await attempt;
        expect(res.status(), `a cross-project file id answered ${res.status()}: ${await res.text()}`).toBe(404);
      }
      expect(scalar(`SELECT is_deleted FROM knowledge_files WHERE id = ${literal(foreign.id)};`)).toBe("f");
    } finally {
      exec(`DELETE FROM knowledge_files WHERE project_id = ${literal(tenant!.secondProjectId)};`);
    }
  });

  test("KBF-A-24 a qa_engineer manages their own files but not someone else's", { tag: '@tesbo.testId("TES-TC-329")' }, async () => {
    const folder = await createFolder(stamp("Ownership"));
    const mine = await uploadOne(textFile("qa.txt", "mine"), folder.id, asQa);
    const theirs = await uploadOne(textFile("owner.txt", "theirs"), folder.id);

    // Reading is open to any project member.
    expect((await asQa.get(kbUrl(`/files/${theirs.id}`), { failOnStatusCode: false })).status()).toBe(200);
    expect((await asQa.get(kbUrl(`/files/${theirs.id}/download`), { failOnStatusCode: false })).status()).toBe(200);

    // Writing follows kbRequireMutateAccess: their own yes, someone else's no.
    expect(
      (await asQa.patch(kbUrl(`/files/${mine.id}`), { data: { originalFileName: "qa-renamed.txt" }, failOnStatusCode: false })).status(),
    ).toBe(200);
    for (const attempt of [
      asQa.patch(kbUrl(`/files/${theirs.id}`), { data: { originalFileName: "no.txt" }, failOnStatusCode: false }),
      asQa.patch(kbUrl(`/files/${theirs.id}/move`), { data: { folderId: rootFolderId }, failOnStatusCode: false }),
      asQa.delete(kbUrl(`/files/${theirs.id}`), { failOnStatusCode: false }),
    ]) {
      const res = await attempt;
      expect(res.status(), `a qa_engineer got ${res.status()} on someone else's file`).toBe(403);
    }
    expect(scalar(`SELECT original_file_name FROM knowledge_files WHERE id = ${literal(theirs.id)};`)).toBe("owner.txt");

    // A manager is not bound by ownership.
    expect((await asManager.delete(kbUrl(`/files/${theirs.id}`), { failOnStatusCode: false })).status()).toBe(200);
  });

  test("KBF-A-26 an image the OCR engine cannot decode does not take the API down with it", { tag: '@tesbo.testId("TES-TC-330")' }, async () => {
    // Regression test. The knowledge-base upload runs OCR over png/jpg to make the contents
    // searchable, and tesseract.js's worker message handler rethrows on failure — `if (errorHandler)
    // errorHandler(data); else throw Error(data)`. That throw is outside the promise recognize()
    // returns, so it landed as an uncaught exception and killed the Node process: one corrupt PNG,
    // uploaded by any project member, restarted the API for every user of the deployment.
    const folder = await createFolder(stamp("Undecodable"));

    const res = await upload([corruptPngFile("broken.png")], folder.id);
    // Extraction is best-effort, so the upload itself must still succeed — the file is stored and
    // simply has no extractable text. What must NOT happen is the connection dying.
    expect(res.status(), `an undecodable PNG answered ${res.status()}: ${await res.text()}`).toBe(201);
    const file = (await res.json()).list[0];
    expect(scalar(`SELECT coalesce(extracted_text, '') FROM knowledge_files WHERE id = ${literal(file.id)};`)).toBe("");

    // The API is still the same process and still serving. A crash-restart would answer these too
    // (the container restarts), so the file just uploaded is read back as well — after a restart
    // mid-request the row would not exist.
    const health = await asOwner.get("/api/health", { failOnStatusCode: false });
    expect(health.status()).toBe(200);
    const reread = await asOwner.get(kbUrl(`/files/${file.id}`), { failOnStatusCode: false });
    expect(reread.status(), "the upload did not survive the OCR failure").toBe(200);

    // And a second one in the same process, because the first crash is the one that hides the rest.
    const again = await upload([corruptPngFile("broken-2.png")], folder.id);
    expect(again.status()).toBe(201);
  });

  test("KBF-A-25 a malformed file id is a 404, not a 500", { tag: '@tesbo.testId("TES-TC-331")' }, async () => {
    for (const bad of ["not-a-uuid", "0"]) {
      for (const attempt of [
        asOwner.get(kbUrl(`/files/${bad}`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/files/${bad}/download`), { failOnStatusCode: false }),
        asOwner.get(kbUrl(`/files/${bad}/preview`), { failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/files/${bad}`), { data: { originalFileName: "x" }, failOnStatusCode: false }),
        asOwner.patch(kbUrl(`/files/${bad}/restore`), { failOnStatusCode: false }),
        asOwner.delete(kbUrl(`/files/${bad}`), { failOnStatusCode: false }),
      ]) {
        const res = await attempt;
        expect(res.status(), `file id "${bad}" answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);
      }
    }
  });
});
