/**
 * HTTP client for the Tesbo automation ingest.
 *
 * The one rule that shapes this whole file is Basecamp 10189985971 §7: **"if the Tesbo API is
 * unreachable mid-run, the SDK should log locally and not fail the customer's test suite (never let
 * a Tesbo outage break someone's CI pipeline)."**
 *
 * So every method here resolves rather than rejects. A failure is recorded, counted, and reported in
 * the end-of-run summary; it never propagates into the caller's `await`. The single exception is the
 * startup validation the caller performs deliberately in strict mode, which is a decision the
 * project has opted into.
 */

import { stripTrailingSlashes } from "./config";

export interface TesboClientOptions {
  baseUrl: string;
  projectId: string;
  token: string;
  /** Per-request timeout. A hung Tesbo must not hold a CI job open. */
  timeoutMs?: number;
  /** Attempts per retryable request, including the first. Evidence upload is dispatched once. */
  retries?: number;
  /** Where degradation notices go. Defaults to console.warn. */
  log?: (message: string) => void;
}

export interface CreateRunBody {
  name: string;
  externalId?: string;
  triggeredBy?: string;
  commitSha?: string;
  branch?: string;
  buildUrl?: string;
  environment?: string;
  buildVersion?: string;
  releaseName?: string;
  caseIds?: string[];
}

export interface ResultBody {
  caseId: string;
  status: "pass" | "fail" | "skip" | "blocked" | "timedOut" | "interrupted";
  durationMs?: number;
  retryCount?: number;
  errorMessage?: string;
  errorStack?: string;
}

/** What a call produced: `ok` with data, or a failure that has already been logged. */
export type CallResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number | null };

export interface CloseRunResponse {
  runId: string;
  mismatch: Record<string, { reported: number; stored: number }> | null;
  alreadyClosed?: boolean;
  /** Historical closed runs may have no recorded final status. */
  closeStatus?: "completed" | "incomplete" | null;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 3;
/** Statuses worth retrying: transient server and gateway failures, plus rate limiting. */
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface CaseResolutionAcknowledgement {
  requested: number;
  known: { caseId: string; title: string; status: string }[];
  unknown: string[];
}

/** Match the native normalization: trim and deduplicate exact input spellings,
 * then resolve case-insensitively. Distinct spellings may map to the same case.
 * Count the entire partition, not just the expected member. */
function isCaseResolutionAcknowledgement(value: unknown, caseIds: string[]): value is CaseResolutionAcknowledgement {
  if (!isRecord(value) || !Array.isArray(value.known) || !Array.isArray(value.unknown)) return false;
  const expected = new Set(caseIds.map(id => String(id ?? "").trim()).filter(Boolean));
  if (value.requested !== expected.size || value.known.length + value.unknown.length !== expected.size) return false;
  const remaining = new Map<string, number>();
  for (const id of expected) {
    const key = id.toLowerCase();
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const consume = (key: string) => {
    const count = remaining.get(key) ?? 0;
    if (!count) return false;
    if (count === 1) remaining.delete(key);
    else remaining.set(key, count - 1);
    return true;
  };
  const knownRows = new Map<string, readonly [string, string, string]>();
  for (const row of value.known) {
    if (!isRecord(row) || typeof row.caseId !== "string" ||
        typeof row.title !== "string" || typeof row.status !== "string") return false;
    const key = row.caseId.toLowerCase();
    if (!consume(key)) return false;
    // Native resolution repeats the same canonical row for distinct input aliases.
    // Equal population counts cannot excuse conflicting identities or metadata.
    const prior = knownRows.get(key);
    if (prior && (prior[0] !== row.caseId || prior[1] !== row.title || prior[2] !== row.status)) return false;
    knownRows.set(key, [row.caseId, row.title, row.status]);
  }
  const unknownIds = new Set<string>();
  for (const id of value.unknown) {
    // Unlike canonical known IDs, unknown IDs echo the original normalized spelling.
    if (typeof id !== "string" || !expected.has(id) || unknownIds.has(id) ||
        knownRows.has(id.toLowerCase()) || !consume(id.toLowerCase())) return false;
    unknownIds.add(id);
  }
  return remaining.size === 0;
}

/** Validate the existing native result acknowledgement before a dependent evidence write.
 * This is transport correlation, not an authenticated historical attempt receipt. */
function isResultAcknowledgement(value: unknown, runId: string, body: ResultBody): value is {
  runId: string; caseId: string; executionId: string; status: string; retryCount: number; runClosed: false;
} {
  if (!isRecord(value)) return false;
  const expectedStatus = { pass: "Passed", fail: "Failed", skip: "Skipped", blocked: "Blocked",
    timedOut: "Failed", interrupted: "Blocked" }[body.status];
  return typeof body.caseId === "string" && body.caseId.trim().length > 0 &&
    value.runId === runId && typeof value.caseId === "string" &&
    value.caseId.toLowerCase() === body.caseId.trim().toLowerCase() &&
    typeof value.executionId === "string" && value.executionId.trim().length > 0 &&
    typeof value.status === "string" && value.status === expectedStatus &&
    typeof value.retryCount === "number" && Number.isInteger(value.retryCount) && value.retryCount >= 0 &&
    (body.retryCount == null || value.retryCount === body.retryCount) && value.runClosed === false;
}

/** Validate the close acknowledgement against the requested run. */
function isCloseRunResponse(value: unknown, runId: string): value is CloseRunResponse {
  if (!isRecord(value) || value.runId !== runId) return false;
  if ("alreadyClosed" in value && typeof value.alreadyClosed !== "boolean") return false;
  if ("closeStatus" in value && value.closeStatus !== null &&
      value.closeStatus !== "completed" && value.closeStatus !== "incomplete") return false;
  if (value.mismatch === null) return true;
  return isRecord(value.mismatch) && Object.values(value.mismatch).every((pair) =>
    isRecord(pair) && typeof pair.reported === "number" && Number.isFinite(pair.reported) &&
    typeof pair.stored === "number" && Number.isFinite(pair.stored)
  );
}

export class TesboClient {
  private readonly baseUrl: string;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private readonly retries: number;

  /** Counted so the end-of-run summary can say how much was lost, rather than implying success. */
  public failures = 0;

  constructor(private readonly options: TesboClientOptions) {
    this.baseUrl = stripTrailingSlashes(options.baseUrl);
    this.log = options.log ?? ((message) => console.warn(message));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries = Math.max(1, options.retries ?? DEFAULT_RETRIES);
  }

  private url(suffix: string): string {
    return `${this.baseUrl}/api/projects/${this.options.projectId}/automation${suffix}`;
  }

  /**
   * One request, with bounded retries and a timeout, that never throws.
   *
   * 4xx other than the retryable ones is not retried: a 400 for a bad status value or a 404 for an
   * unknown case id will fail identically every time, and retrying it three times only delays the
   * suite and triples the noise.
   */
  private async request<T>(
    method: string,
    suffix: string,
    body?: unknown,
    form?: FormData,
    retryPolicy: "bounded" | "single_evidence_write" = "bounded"
  ): Promise<CallResult<T>> {
    let lastError = "unknown error";
    let lastStatus: number | null = null;

    const attempts = retryPolicy === "single_evidence_write" ? 1 : this.retries;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(this.url(suffix), {
          method,
          headers: {
            Authorization: `Bearer ${this.options.token}`,
            ...(form ? {} : { "Content-Type": "application/json" })
          },
          body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
          signal: controller.signal,
          // Fetch itself can replay a POST through a 307/308, or substitute a 303 acknowledgement.
          ...(retryPolicy === "single_evidence_write" ? { redirect: "manual" as const } : {})
        });

        if (res.ok) return { ok: true, data: (await res.json().catch(() => ({}))) as T };

        lastStatus = res.status;
        if (retryPolicy === "single_evidence_write" &&
            (RETRYABLE_STATUSES.has(res.status) || (res.status >= 300 && res.status < 400))) {
          lastError = "evidence upload outcome unconfirmed; not retried";
          break;
        }
        const text = await res.text().catch(() => "");
        lastError = this.readError(text) ?? `HTTP ${res.status}`;
        if (!RETRYABLE_STATUSES.has(res.status)) break;
      } catch (err) {
        if (retryPolicy === "single_evidence_write") {
          lastStatus = null;
          lastError = "evidence upload outcome unconfirmed; not retried";
          break;
        }
        lastError =
          err instanceof Error && err.name === "AbortError"
            ? `timed out after ${this.timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);
      } finally {
        clearTimeout(timer);
      }

      if (attempt < attempts) {
        // Exponential backoff with a jitter-free, bounded delay: predictable in logs, and short
        // enough that three attempts cannot add meaningful time to a test run.
        await new Promise((resolve) => setTimeout(resolve, Math.min(1_000 * 2 ** (attempt - 1), 4_000)));
      }
    }

    this.failures += 1;
    this.log(`[tesbo] ${method} ${suffix} failed: ${lastError}`);
    return { ok: false, error: lastError, status: lastStatus };
  }

  /** The backend answers errors as `{ error: "..." }`; fall back to the raw body. */
  private readError(text: string): string | null {
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      return parsed.error ?? parsed.message ?? text.slice(0, 300);
    } catch {
      return text.slice(0, 300);
    }
  }

  /** Card §3: validate the suite's case ids before a single test runs. */
  async resolveCases(caseIds: string[]) {
    const submitted = [...caseIds];
    const result = await this.request<unknown>("POST", "/cases/resolve", { caseIds: submitted });
    if (!result.ok) return result;
    if (isCaseResolutionAcknowledgement(result.data, submitted)) return { ok: true as const, data: result.data };
    // A contradictory successful response is distinct from an unavailable lookup.
    // Never use it to classify the suite or log returned foreign case identifiers.
    const error = "invalid case resolution acknowledgement for the requested cases";
    this.failures += 1;
    this.log(`[tesbo] POST /cases/resolve failed: ${error}`);
    return { ok: false as const, error, status: null, invalidAcknowledgement: true as const };
  }

  async createRun(body: CreateRunBody): Promise<CallResult<{ runId: string; name: string; reused: boolean; unknownCaseIds: string[] }>> {
    const submitted = { ...body };
    const expectedExternalId = submitted.externalId?.trim() || null;
    const result = await this.request<unknown>("POST", "/runs", submitted);
    if (!result.ok) return result;
    const ack = result.data;
    // The native run summary includes externalId. A replay can legitimately
    // retain the original name, but cannot acknowledge another CI identity.
    // A legacy local create without externalId may omit that response field.
    if (isRecord(ack) && typeof ack.runId === "string" &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(ack.runId) &&
        typeof ack.reused === "boolean" &&
        (expectedExternalId !== null ? ack.externalId === expectedExternalId :
          !ack.reused && (ack.externalId === undefined || ack.externalId === null))) {
      return { ok: true, data: ack as { runId: string; name: string; reused: boolean; unknownCaseIds: string[] } };
    }
    // A successful HTTP response may follow a committed create. Do not replay
    // it, or give the reporter an unconfirmed target for dependent operations.
    const error = "invalid run acknowledgement for the requested external identity";
    this.failures += 1;
    this.log(`[tesbo] POST /runs failed: ${error}`);
    return { ok: false, error, status: null };
  }

  async recordResult(runId: string, body: ResultBody) {
    const suffix = `/runs/${runId}/results`;
    const submitted = { ...body };
    const result = await this.request<unknown>("POST", suffix, submitted);
    if (!result.ok) return result;
    if (isResultAcknowledgement(result.data, runId, submitted)) return { ok: true as const, data: result.data };

    // A successful HTTP status with an unusable body may follow a committed write.
    // Do not replay it or admit dependent evidence on the basis of an unknown outcome.
    const error = "invalid result acknowledgement for the requested run, case and retry";
    this.failures += 1;
    this.log(`[tesbo] POST ${suffix} failed: ${error}`);
    return { ok: false as const, error, status: null };
  }

  async closeRun(runId: string, status: "completed" | "incomplete", summary: Record<string, number>): Promise<CallResult<CloseRunResponse>> {
    const suffix = `/runs/${runId}/close`;
    const result = await this.request<unknown>("PATCH", suffix, { status, summary });
    if (!result.ok) return result;
    if (isCloseRunResponse(result.data, runId)) return { ok: true, data: result.data };

    // HTTP success alone cannot confirm closure. Do not replay an unusable acknowledgement:
    // the server may already have applied the close. Never print the untrusted response body.
    const error = "invalid close acknowledgement for the requested run";
    this.failures += 1;
    this.log(`[tesbo] PATCH ${suffix} failed: ${error}`);
    return { ok: false, error, status: null };
  }

  /**
   * Uploads evidence for one result.
   *
   * `skipped: "quota"` is a success, not a failure: the workspace's storage is full and the backend
   * deliberately drops the file rather than failing the result (card §5). The caller counts it so
   * the run summary can say so, but nothing here treats it as an error.
   */
  async uploadEvidence(
    runId: string,
    caseId: string,
    kind: "screenshot" | "video" | "trace" | "log",
    files: { name: string; body: Uint8Array; contentType: string }[]
  ): Promise<CallResult<{ total: number; skipped: "quota" | null }>> {
    const form = new FormData();
    form.append("kind", kind);
    for (const file of files) {
      form.append("files", new Blob([file.body as unknown as BlobPart], { type: file.contentType }), file.name);
    }
    const suffix = `/runs/${runId}/results/${encodeURIComponent(caseId)}/evidence`;
    const submittedCount = files.length;
    // Native evidence admission creates new attachment IDs and storage keys on every request.
    // A lost response is not proof of rollback; never replay an unconfirmed upload.
    const result = await this.request<unknown>("POST", suffix, undefined, form, "single_evidence_write");
    if (!result.ok) return result;
    const ack = result.data;
    if (isRecord(ack) && submittedCount > 0 &&
        ((ack.skipped === null && ack.total === submittedCount) ||
         (ack.skipped === "quota" && ack.total === 0))) {
      // Preserve additional native metadata for existing JavaScript consumers.
      return { ok: true, data: ack as { total: number; skipped: "quota" | null } };
    }
    // A malformed success may follow a committed upload. Do not replay or claim quota refusal.
    const error = "invalid evidence acknowledgement for the submitted file count";
    this.failures += 1;
    this.log(`[tesbo] POST ${suffix} failed: ${error}`);
    return { ok: false, error, status: null };
  }
}
