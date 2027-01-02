"use client";

import Link from "next/link";
import { ModelDraftPreview } from "./ModelDraftPreview";
import { SourceBindingSettings } from "./SourceBindingSettings";
import { RuntimeCandidateReview } from "./RuntimeCandidateReview";
import { ReviewCaseRunSetup } from "./ReviewCaseRunSetup";
import { GraphConsequencePreview } from "./GraphConsequencePreview";
import { CaseCandidateDetails } from "./CaseCandidateDetails";
import { useParams } from "@/lib/routeParams";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError, MutationOutcomeUnknownError, captureZyraGraphChange, listZyraGraphChanges, retryZyraGraphReviewNotification,
  type GraphReviewHistoryRow
} from "@/lib/api";

/** IDs are JSON tuples produced by Tesbo's canonical case projector.
 * Never let an arbitrary graph node or foreign-project tuple become a case URL.
 */
function canonicalReviewCaseId(nodeId: unknown, projectId: string): string | null {
  if (typeof nodeId !== "string") return null;
  try {
    const parts: unknown = JSON.parse(nodeId);
    if (!Array.isArray(parts) || parts.length !== 3 ||
        parts[0] !== "test_case" || parts[1] !== projectId ||
        typeof parts[2] !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(parts[2])) {
      return null;
    }
    return parts[2];
  } catch { return null; }
}

/** Retained history is untrusted representation, not the typed producer contract.
 * Scope and the nomination population must be established before rendering or
 * selecting a native case. Malformed metadata is not a confirmed empty list.
 */
function reviewRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function reviewStrings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(member => typeof member === "string")
    ? value : null;
}

function reviewReceiptForDisplay(value: unknown, projectId: string) {
  const raw = reviewRecord(value);
  if (!raw || raw.projectId !== projectId || !Array.isArray(raw.candidates)) return null;
  const candidates = raw.candidates.map((value: unknown) => {
    const candidate = reviewRecord(value);
    const caseNodeId = typeof candidate?.caseNodeId === "string" ? candidate.caseNodeId : null;
    return {
      caseNodeId,
      caseId: canonicalReviewCaseId(caseNodeId, projectId),
      reasons: reviewStrings(candidate?.reasons),
      requirementNodeIds: reviewStrings(candidate?.requirementNodeIds)
    };
  });
  const delta = reviewRecord(raw.changed);
  const added = reviewStrings(delta?.addedNodeIds);
  const modified = reviewStrings(delta?.modifiedNodeIds);
  const removed = reviewStrings(delta?.removedNodeIds);
  const evidence = reviewRecord(raw.evidence);
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id : null;
  const candidateCaseIds = [...new Set(candidates.map(candidate => candidate.caseId)
    .filter((id): id is string => id !== null))];
  const changedNodeIds = added && modified && removed ? [...added, ...modified, ...removed] : null;
  const evidenceBasis = typeof evidence?.basis === "string" && evidence.basis.trim() ? evidence.basis : null;
  return {
    id, candidates, candidateCaseIds, changedNodeIds, evidenceBasis,
    invalidOrRepeatedCount: candidates.length - candidateCaseIds.length,
    // This is a display affordance, not authority to accept an explanation.
    // The native analysis endpoint still owns the complete receipt contract.
    explanationInputsPresent: id !== null && changedNodeIds !== null && evidenceBasis !== null &&
      candidates.every(candidate => candidate.caseNodeId !== null && candidate.reasons !== null &&
        candidate.requirementNodeIds !== null)
  };
}

/** Validate the same delivery acknowledgement for both capture and retry. */
function deliveryAcknowledgement(value: unknown) {
  const delivery = reviewRecord(value);
  if (!delivery || typeof delivery.recipientCount !== "number" ||
      typeof delivery.pendingCount !== "number" ||
      !Number.isSafeInteger(delivery.recipientCount) || !Number.isSafeInteger(delivery.pendingCount) ||
      delivery.recipientCount < 0 || delivery.pendingCount < 0 ||
      delivery.pendingCount > delivery.recipientCount ||
      (delivery.status === "pending" ? delivery.pendingCount === 0 :
        delivery.status === "delivered" ? delivery.recipientCount === 0 || delivery.pendingCount !== 0 :
        delivery.status === "no_recipients" ? delivery.recipientCount !== 0 : true)) {
    throw new MutationOutcomeUnknownError();
  }
  return { status: delivery.status, recipientCount: delivery.recipientCount, pendingCount: delivery.pendingCount };
}

/** Validate the outcome fields consumed by this view, not the authority of a receipt.
 * A decoded JSON body is not necessarily a valid capture acknowledgement.
 */
function captureFeedback(value: unknown, projectId: string): string {
  const result = reviewRecord(value);
  if (!result || typeof result.id !== "string" || !result.id.trim() ||
      typeof result.revision !== "string" || !result.revision.trim() ||
      typeof result.stored !== "boolean") throw new MutationOutcomeUnknownError();

  const receipt = reviewRecord(result.reviewReceipt);
  if (result.reviewReceipt !== null && (!receipt || receipt.projectId !== projectId ||
      typeof receipt.id !== "string" || !receipt.id.trim() ||
      receipt.status !== "needs_qa_triage")) throw new MutationOutcomeUnknownError();
  if ((!result.stored && receipt) || (receipt === null && result.delivery !== null)) {
    throw new MutationOutcomeUnknownError();
  }
  if (receipt) {
    const delivery = deliveryAcknowledgement(result.delivery);
    if (delivery.status === "pending") {
      return `Graph recorded; ${delivery.pendingCount} reviewer notification(s) are pending delivery.`;
    }
  }
  return result.stored
    ? receipt
      ? "A change was recorded for QA triage. No tests have been executed or approved."
      : "A source baseline or scope change was recorded. Impact is not yet comparable."
    : "No change to the observed graph content.";
}

/** An inspection view inside Zyra, not a second agent or approval board. */
export default function ZyraChangeReviewPage() {
  const params = useParams();
  const projectId = params.id as string;
  const [entries, setEntries] = useState<GraphReviewHistoryRow[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [capturing, setCapturing] = useState(false);
  const [notifying, setNotifying] = useState<string | null>(null);
  const [historyFailure, setHistoryFailure] = useState<{ message: string; beforeId?: string } | null>(null);
  const [notificationFeedback, setNotificationFeedback] = useState<Record<string, { message: string; error: boolean } | undefined>>({});
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);

  // A late page request must not replace newer history or cross a project switch.
  // Keep this in the existing view rather than adding a second request/cache owner.
  const historyRequest = useRef({ generation: 0 });
  // A definitive read refusal invalidates feedback from earlier attempts, not the writes themselves.
  const historyAuthority = useRef(0);
  const historyReads = useRef(new Set<AbortController>());
  // Capture/notification writes can commit even when a browser navigates away.
  // Never apply their late UI feedback to another project or remount.
  const mutationLifetime = useRef({ generation: 0 });
  const activeProject = useRef(projectId);
  const notificationInFlight = useRef<{ historyId: string; generation: number } | null>(null);
  const captureInFlight = useRef<{ generation: number } | null>(null);
  activeProject.current = projectId;
  const load = useCallback(async (beforeId?: string) => {
    const request = ++historyRequest.current.generation;
    const controller = new AbortController();
    const reads = historyReads.current;
    reads.add(controller);
    setLoading(true);
    try {
      const result = await listZyraGraphChanges(projectId, 25, beforeId, controller.signal);
      if (historyRequest.current.generation !== request) return;
      setEntries(result.entries);
      setCursor(result.entries.length === 25 ? result.entries[result.entries.length - 1].id : undefined);
      setHistoryFailure(null);
    } catch (cause) {
      if (historyRequest.current.generation !== request) return;
      const denied = cause instanceof ApiError && [401, 403, 404].includes(cause.status);
      if (denied) {
        // Previously visible observations are no longer authorized for display.
        setEntries([]);
        setCursor(undefined);
        historyAuthority.current++;
        setNotificationFeedback({});
        setCaptureNotice(null);
        setCaptureError(null);
      }
      // Keep a transient retry anchored to the failed page, but never display
      // old entries or actionable controls as the result of a failed read.
      setHistoryFailure({
        message: cause instanceof Error ? cause.message : "Could not read change history.",
        beforeId: denied ? undefined : beforeId
      });
    } finally {
      reads.delete(controller);
      if (historyRequest.current.generation === request) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    mutationLifetime.current.generation++;
    setEntries([]);
    setCursor(undefined);
    setHistoryFailure(null);
    setNotificationFeedback({});
    setCaptureNotice(null);
    setCaptureError(null);
    setCapturing(false);
    notificationInFlight.current = null;
    captureInFlight.current = null;
    setNotifying(null);
    void load();
    const reads = historyReads.current;
    const requestState = historyRequest.current;
    const mutationState = mutationLifetime.current;
    return () => {
      requestState.generation++;
      mutationState.generation++;
      for (const controller of reads) controller.abort();
      reads.clear();
    };
  }, [load]);

  async function capture() {
    // A double-click can arrive before React commits the disabled state.
    // Source capture has its own lock; notification retry remains independent.
    if (captureInFlight.current) return;
    const mutation = mutationLifetime.current.generation;
    const attempt = { generation: mutation };
    const authority = historyAuthority.current;
    captureInFlight.current = attempt;
    const isCurrent = () => activeProject.current === projectId &&
      mutationLifetime.current.generation === mutation &&
      captureInFlight.current === attempt;
    setCapturing(true);
    setCaptureNotice(null);
    setCaptureError(null);
    try {
      const result = await captureZyraGraphChange(projectId);
      if (!isCurrent() || historyAuthority.current !== authority) return;
      setCaptureNotice(captureFeedback(result, projectId));
      await load();
    } catch (cause) {
      if (!isCurrent() || historyAuthority.current !== authority) return;
      if (cause instanceof MutationOutcomeUnknownError ||
          (cause instanceof ApiError && cause.status >= 500) || cause instanceof SyntaxError) {
        // Capture can commit before notification delivery or the response fails.
        // Reconcile history without replaying the POST or attributing a concurrent capture to it.
        setCaptureError(null);
        setCaptureNotice("Capture outcome unconfirmed. Review the latest history before trying again.");
        await load();
      } else {
        setCaptureError(cause instanceof Error ? cause.message : "Source capture unavailable.");
      }
    } finally {
      if (isCurrent()) {
        captureInFlight.current = null;
        setCapturing(false);
      }
    }
  }

  async function retry(historyId: string) {
    // Only one native delivery attempt per page at a time. The database dedupes
    // committed notifications; this lock prevents conflicting UI outcomes.
    if (notificationInFlight.current) return;
    const mutation = mutationLifetime.current.generation;
    const attempt = { historyId, generation: mutation };
    const authority = historyAuthority.current;
    notificationInFlight.current = attempt;
    const isCurrent = () => activeProject.current === projectId &&
      mutationLifetime.current.generation === mutation &&
      notificationInFlight.current === attempt;
    setNotifying(historyId);
    setNotificationFeedback(previous => ({ ...previous, [historyId]: undefined }));
    try {
      const result = await retryZyraGraphReviewNotification(projectId, historyId);
      if (!isCurrent() || historyAuthority.current !== authority) return;
      const delivery = deliveryAcknowledgement(result);
      setNotificationFeedback(previous => ({ ...previous, [historyId]: { error: false, message: delivery.status === "delivered"
        ? `Reviewer notifications confirmed for ${delivery.recipientCount} recipient(s).`
        : delivery.status === "pending"
          ? `${delivery.pendingCount} reviewer notification(s) remain pending.`
          : "No eligible reviewer recipients are configured." } }));
    } catch (cause) {
      if (!isCurrent() || historyAuthority.current !== authority) return;
      const uncertain = cause instanceof MutationOutcomeUnknownError ||
        (cause instanceof ApiError && cause.status >= 500) || cause instanceof SyntaxError;
      setNotificationFeedback(previous => ({ ...previous, [historyId]: { error: true, message: uncertain
        ? "Notification outcome unconfirmed. Delivery may already have occurred."
        : cause instanceof Error ? cause.message : "Could not retry notification." } }));
    } finally {
      if (isCurrent()) {
        notificationInFlight.current = null;
        setNotifying(null);
      }
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-5 py-8 text-[var(--foreground)]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link className="text-sm text-[var(--muted)] underline" href={`/projects/${projectId}/agents/zyra`}>Back to Zyra</Link>
          <h1 className="mt-2 text-2xl font-semibold">Change impact review</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Observed source and requirement changes, linked test-case candidates, and remaining verification gaps.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void capture()} disabled={capturing}
            className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm disabled:opacity-60">
            {capturing ? "Capturing…" : "Capture configured source"}
          </button>
          <Link href="#source-setup" className="text-sm underline">View source setup</Link>
        </div>
      </div>
      <section aria-label="Manual QA verification actions" className="rounded-lg border border-[var(--border)] p-4 text-sm">
        <h2 className="font-semibold">Continue verification in existing Tesbo records</h2>
        <p className="mt-1 text-[var(--muted)]">
          Inspect the affected requirement and case, select or create a test run, execute and attach actual
          evidence, log any verified defect, then complete human review. A graph link is not a test result.
        </p>
        <nav aria-label="Native QA workflow" className="mt-3 flex flex-wrap gap-4">
          <Link className="underline" href={`/projects/${projectId}/requirements`}>Requirements</Link>
          <Link className="underline" href={`/projects/${projectId}/testcases`}>Test cases</Link>
          <Link className="underline" href={`/projects/${projectId}/cycles`}>Test runs and execution</Link>
          <Link className="underline" href={`/projects/${projectId}/bugs`}>Defects</Link>
          <Link className="underline" href={`/projects/${projectId}/agents/tasks`}>Review agent tasks</Link>
          <Link className="underline" href={`/projects/${projectId}/reports`}>Check execution coverage</Link>
        </nav>
      </section>
      <p className="text-sm text-[var(--muted)]">
        Captures require an administrator-approved project source binding. A reference does not prove
        coverage; no case is failed, executed or approved from this page.
      </p>
      {captureError && <div role="alert" className="rounded-lg border border-[var(--border)] p-3 text-sm">{captureError}</div>}
      {captureNotice && <div role="status" className="rounded-lg border border-[var(--border)] p-3 text-sm">{captureNotice}</div>}
      {loading ? <p>Loading change history…</p> : historyFailure ? (
        <section aria-label="Change history unavailable" className="space-y-2 rounded-lg border border-[var(--border)] p-4 text-sm">
          <p role="alert">{historyFailure.message}</p>
          <p>The current history could not be established. Previously displayed observations are not current verification.</p>
          <button type="button" className="underline" onClick={() => void load(historyFailure.beforeId)}>Retry loading history</button>
        </section>
      ) : entries.length === 0 ? (
        <section aria-label="Empty graph change history" className="rounded-lg border border-[var(--border)] p-5 text-sm">
          <p>No committed graph observations are available for this project.</p>
          <p className="mt-2 text-[var(--muted)]">
            A project owner manages the approved source binding. If a source is already configured,
            use Capture configured source to record an observation; otherwise ask the owner to
            enable the binding. An empty history is not evidence that no changes or QA risks exist.
          </p>
          <Link href="#source-setup" className="mt-3 inline-block underline">Review source setup and access</Link>
        </section>
      ) : (
        <section aria-label="Graph change history" className="space-y-3">
          {entries.map((entry) => {
            const receipt = reviewReceiptForDisplay(entry.reviewReceipt, projectId);
            const deliveryFeedback = notificationFeedback[entry.id];
            const hasRetainedReceipt = entry.reviewReceipt !== null && entry.reviewReceipt !== undefined;
            return (
              <article key={entry.id} className="rounded-lg border border-[var(--border)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>{entry.changeState === "baseline" ? "Initial observation" :
                    entry.changeState === "source_scope_changed" ? "Source scope changed — impact unknown" : "Change review"}</strong>
                  <span className="text-xs text-[var(--muted)]">{new Date(entry.capturedAt).toLocaleString()}</span>
                </div>
                <p className="text-xs text-[var(--muted)]">Revision: <code>{entry.revision.slice(0, 16)}</code></p>
                {receipt ? (
                  <>
                    <section aria-label="Human QA review focus" data-testid={`qa-review-focus-${entry.id}`}
                      className="space-y-2 rounded-lg border border-[var(--border)] p-3 text-sm">
                      <h3 className="font-semibold">
                        {receipt.candidates.length
                          ? "Assess nominated case references for this change"
                          : "Identify affected behavior before selecting tests"}
                      </h3>
                      <p>
                        {receipt.changedNodeIds === null
                          ? "The changed graph node count is unavailable. The receipt contains "
                          : `The recorded source observation contains ${receipt.changedNodeIds.length} changed graph node(s) and `}
                        {receipt.invalidOrRepeatedCount > 0
                          ? `${receipt.candidates.length} retained nomination entries (${receipt.candidateCaseIds.length} distinct canonical case identities; ${receipt.invalidOrRepeatedCount} malformed or repeated)`
                          : `${receipt.candidates.length} nominated case reference(s)`}. These are investigation leads,
                        not verified product outcomes or test coverage.
                      </p>
                      <p>
                        <strong>Still unknown:</strong> whether each candidate reflects the applicable approved
                        expectation, whether other behavior is affected, and whether any current build passed
                        an actual execution. Source freshness is unverified.
                      </p>
                      <p>
                        <strong>Next human action:</strong>{" "}
                        {receipt.candidateCaseIds.length
                          ? "Inspect nominated case references and approved requirements, confirm applicability, then select eligible approved cases for a native run below."
                          : receipt.candidates.length
                          ? "Investigate the unusable recorded identities and affected behavior before choosing applicable cases."
                          : "Investigate the changed behavior and approved requirements, find or propose applicable cases, then prepare a native run."}
                      </p>
                      <p className="text-xs text-[var(--muted)]">
                        Authority: this page can help prepare QA work and notify reviewers. It does not
                        approve a requirement, test case, policy, execution result or release; each decision
                        remains with its authorized native owner.
                      </p>
                    </section>
                    {receipt.changedNodeIds && receipt.changedNodeIds.length > 0 && (
                      <details><summary className="cursor-pointer text-sm">Observed changed nodes</summary>
                        <ul className="mt-2 list-disc pl-5 text-xs">
                          {receipt.changedNodeIds.map((id, index) =>
                            <li key={index} className="break-all"><code>{id}</code></li>)}
                        </ul>
                      </details>
                    )}
                    {receipt.candidates.length > 0 ? <ul className="space-y-2 text-sm">
                      {receipt.candidates.map((candidate, index) => {
                        const caseId = candidate.caseId;
                        return <li key={index} className="rounded border border-[var(--border)] p-2">
                          {caseId ? (
                            <>
                              <Link className="break-all text-sm underline"
                                href={`/projects/${projectId}/testcases/${caseId}`}>
                                Open existing test case
                              </Link>
                              <CaseCandidateDetails key={`${projectId}:${caseId}`}
                                projectId={projectId} caseId={caseId} inspectDefectHistory />
                            </>
                          ) : (
                            <div className="space-y-1">
                              <p className="text-xs">Noncanonical or foreign-project case reference; no native case read was attempted.</p>
                              {candidate.caseNodeId === null
                                ? <p className="text-xs">Recorded identity unavailable.</p>
                                : <code className="break-all text-xs">{candidate.caseNodeId}</code>}
                            </div>
                          )}
                          <div className="text-xs text-[var(--muted)]">Review reason: {candidate.reasons === null ? "unavailable" : candidate.reasons.join(", ") || "none recorded"}</div>
                          {candidate.requirementNodeIds === null && (
                            <p className="text-xs text-[var(--muted)]">Explicit requirement references unavailable.</p>
                          )}
                          {candidate.requirementNodeIds && candidate.requirementNodeIds.length > 0 && (
                            <details className="mt-2 text-xs">
                              <summary className="cursor-pointer">Explicit requirement references ({candidate.requirementNodeIds.length})</summary>
                              <ul className="mt-1 list-disc pl-4">{candidate.requirementNodeIds.map((id) =>
                                <li key={id} className="break-all"><code>{id}</code></li>)}</ul>
                            </details>
                          )}
                        </li>;
                      })}
                    </ul> : <p className="text-sm text-[var(--muted)]">
                      No explicit case reference was identified. This does not establish that no tests are affected.
                    </p>}
                    <p className="text-xs text-[var(--muted)]">
                      Evidence basis: {receipt.evidenceBasis ?? "unavailable"}. Source freshness unverified;
                      execution and coverage unverified. QA must choose and run applicable cases separately.
                    </p>
                    {receipt.id && receipt.explanationInputsPresent
                      ? <GraphConsequencePreview key={`impact:${projectId}:${entry.id}:${receipt.id}`} projectId={projectId} historyId={entry.id} receiptId={receipt.id} />
                      : <p className="text-sm text-[var(--muted)]">Impact explanation unavailable: recorded receipt details are incomplete.</p>}
                    <ReviewCaseRunSetup key={`${projectId}:${entry.id}:${receipt.id ?? "missing-receipt-id"}`} projectId={projectId} receiptId={entry.id}
                      nominationCount={receipt.candidates.length}
                      candidateCaseIds={receipt.candidateCaseIds} />
                    <button type="button" disabled={notifying !== null} onClick={() => void retry(entry.id)}
                      className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm disabled:opacity-60">
                      {notifying === entry.id ? "Checking notification…" : "Notify QA reviewers"}
                    </button>
                    {deliveryFeedback && (
                      <p role={deliveryFeedback.error ? "alert" : "status"} className="text-sm">{deliveryFeedback.message}</p>
                    )}
                    <Link href={`/projects/${projectId}/agents/zyra`} className="text-sm underline">
                      Continue review with Zyra
                    </Link>
                  </>
                ) : hasRetainedReceipt || entry.changeState === "changed" ? (
                  <>
                    <section aria-label="Human QA review focus" data-testid={`qa-review-focus-${entry.id}`}
                      className="space-y-2 rounded-lg border border-[var(--border)] p-3 text-sm">
                      <h3 className="font-semibold">Review receipt unavailable</h3>
                      <p role="status">The recorded receipt scope or nomination population cannot be established. Do not infer zero affected cases or select cases from this receipt.</p>
                    </section>
                    {hasRetainedReceipt && <ReviewCaseRunSetup key={`${projectId}:${entry.id}:unavailable`}
                      projectId={projectId} receiptId={entry.id} nominationCount={null} candidateCaseIds={[]} />}
                  </>
                ) : <p className="text-sm text-[var(--muted)]">
                  {entry.changeState === "baseline"
                    ? "This is the first observation, not a validated change."
                    : "The source selection or projection scope changed. Impact must be reassessed before test selection."}
                </p>}
              </article>
            );
          })}
        </section>
      )}
      {cursor && !historyFailure && <button type="button" onClick={() => void load(cursor)}
        className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm">
        Older observations
      </button>}
      <RuntimeCandidateReview key={projectId} projectId={projectId} />
      <section id="source-setup" aria-label="Source configuration and draft model inspection" className="space-y-3">
        <h2 className="text-base font-semibold">Source setup and draft model inspection</h2>
        <p className="text-sm text-[var(--muted)]">
          Configure the observed source or inspect an unapproved model draft here.
          Neither action verifies an expected behavior or records a test result.
        </p>
        <SourceBindingSettings key={projectId} projectId={projectId} />
        <ModelDraftPreview key={`model:${projectId}`} projectId={projectId} />
      </section>
    </main>
  );
}
