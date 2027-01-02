export const PROJECT: string;
export const TOKEN: string;
export const RUN: string;
export const CASE: string;

export type CloseFixture = "accepted" | "minimal" | "mismatch" | "denied" | "unavailable" | "disconnect" | "timeout" | "lost-ack" |
  "invalid-json" | "empty" | "null" | "array" | "wrong-run" | "missing-mismatch" | "invalid-mismatch" |
  "invalid-pair" | "invalid-status" | "invalid-already" | "reported-incomplete" | "null-status" |
  "already-incomplete" | "already-unknown" | "already-null-status" | "retry-then-accepted" | "unknown-result";

export type RunFixture = "run-reused" | "run-local-legacy" | "run-invalid-json" | "run-null" | "run-empty" |
  "run-array" | "run-unsafe-id" | "run-wrong-external" | "run-missing-external" | "run-invalid-reused";

export type ResultFixture = "result-invalid-json" | "result-empty" | "result-null" | "result-legacy" |
  "result-wrong-run" | "result-wrong-case" | "result-wrong-status" | "result-wrong-retry" |
  "result-missing-execution" | "result-closed" | "result-negative-retry";

export type EvidenceFixture = "evidence-invalid-json" | "evidence-null" | "evidence-empty" | "evidence-array" |
  "evidence-stored-two" | "evidence-short" | "evidence-extra" | "evidence-negative" | "evidence-string" |
  "evidence-quota-count" | "evidence-unknown-skip" | "evidence-missing-skip" | "evidence-denied" |
  "evidence-lost-ack" | "evidence-timeout-after-admission" | "evidence-503-after-admission" |
  "evidence-500-after-admission" | "evidence-429-before-admission" |
  "evidence-redirect-307" | "evidence-redirect-308" | "evidence-redirect-303";

export type ResolveFixture = "resolve-invalid-json" | "resolve-null" | "resolve-empty" | "resolve-array" |
  "resolve-missing-unknown" | "resolve-string-unknown" | "resolve-foreign" | "resolve-count" |
  "resolve-duplicate" | "resolve-missing-case" | "resolve-invalid-known" | "resolve-conflict" |
  "resolve-alias-identity" | "resolve-alias-title" | "resolve-alias-status" | "resolve-duplicate-unknown" |
  "resolve-foreign-known" | "resolve-unknown" | "resolve-unavailable" | "resolve-redirect";

export function withIngest(
  outcome: CloseFixture | RunFixture | ResultFixture | EvidenceFixture | ResolveFixture,
  body: (baseUrl: string, calls: Array<{ method: string; url: string; body: Record<string, unknown> }>, fixture: { closureApplied: boolean; evidenceAdmissions: number }) => Promise<void>
): Promise<void>;

export function runNode(
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number }
): Promise<{ code: number; output: string }>;

export function runPlaywrightFixture(options: {
  dir: string;
  reporter: string;
  playwrightCli: string;
  playwrightTest: string;
  reporterOptions: Record<string, unknown>;
  failingTest?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ code: number; output: string }>;
