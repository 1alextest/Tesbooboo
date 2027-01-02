"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  api, ApiError, listTestRuns, listCycleExecutions, listExecutionEvidence, isRequestAuthorityCurrent,
  type TestRunListItem, type ExecutionItem, type ExecutionEvidence
} from "@/lib/api";

import { evidenceDownloadUrl } from "@/components/ExecutionEvidencePanel";

type Selection = { projectId: string; documentId: string; versionId: string };
type Evidence = { runId: string; executionId: string; attachmentId: string; name: string; status: string; fileName: string };
type References = Selection & {
  nextAction: string; canPin: boolean; canLink: boolean; label: string | null; pinned: string | null;
  criteria: { index: number; title: string; sources: { run: string; job: string }[]; links: (Evidence | { runId: null })[] }[];
};
const field = "rounded border border-[var(--border)] bg-[var(--bg)] p-2 max-w-full";
const action = "rounded border border-[var(--border)] px-3 py-2 text-sm font-medium disabled:opacity-50";

export function PlanReferences({ projectId, documentId, versionId, versionNumber, authority }: Selection & { versionNumber: number; authority: number }) {
  const path = `/api/projects/${projectId}/roadmap/plans/${documentId}/versions/${versionId}`;
  const [data, setData] = useState<References | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  // State controls rendering; the guard also closes the gap before React paints it.
  const mutationLocked = useRef(true);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; mutationLocked.current = true; };
  }, []);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    if (!isRequestAuthorityCurrent(authority)) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && isRequestAuthorityCurrent(authority);
    api<References>(path, { signal: controller.signal }).then(result => {
      if (!isCurrent()) return;
      if (result.projectId !== projectId || result.versionId !== versionId || result.documentId !== documentId)
        throw new Error("Unexpected plan");
      if (isCurrent()) {
        mutationLocked.current = false;
        setData(result);
      }
    }).catch(() => { if (isCurrent()) setError("Couldn’t verify roadmap links."); });
    return () => controller.abort();
  }, [path, projectId, documentId, versionId, authority, attempt]);

  // The keyed saved-revision parent retires the screen. The callback must also
  // fence admission and settlement synchronously, before React unmounts it.
  const canAct = () => mounted.current && isRequestAuthorityCurrent(authority);

  function refresh() {
    if (!canAct()) return;
    mutationLocked.current = true;
    setData(null);
    setNeedsRefresh(false);
    setError("");
    setActive(null);
    setAttempt(n => n + 1);
  }

  async function record(suffix: string, body: object) {
    if (!canAct() || mutationLocked.current) return;
    mutationLocked.current = true;
    setBusy(true);
    setError("");
    try {
      await api(path + suffix, { method: "POST", body });
      if (canAct()) refresh();
    } catch (cause) {
      if (!canAct()) return;
      if (cause instanceof ApiError && cause.status === 409) {
        setNeedsRefresh(true);
        setError(`${cause.message} The displayed links may be out of date.`);
      } else if (cause instanceof ApiError && cause.status < 500 && cause.status !== 408) {
        mutationLocked.current = false;
        setError(cause.message);
      } else {
        setNeedsRefresh(true);
        setError("Couldn’t confirm this change. The displayed links are from before this attempt. Refresh the links to check whether it was recorded before making another change.");
      }
    } finally {
      if (canAct()) setBusy(false);
    }
  }

  const mutationDisabled = busy || needsRefresh;
  if (data && !data.criteria.length) return null;
  return <section aria-label="Roadmap and evidence" className="space-y-3 rounded-lg border border-[var(--border)] p-4 text-sm">
    {error && <p role="alert">{error} <button className="underline" disabled={busy} onClick={refresh}>Refresh links</button></p>}
    {!data ? !error && <p role="status">Loading roadmap links…</p> : <>
      <Link className="underline" href={`/projects/${projectId}/roadmap`}>Roadmap</Link>
      {data.pinned === versionId ? <p>Milestone · <strong>{data.label}</strong></p> :
        <>{data.pinned && <p>{data.label} points to another revision. Its evidence stays with that revision.</p>}
          {data.canPin && <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault();
            void record("/pin", { label: new FormData(event.currentTarget).get("label"), expectedVersionId: data.pinned });
          }}>
            <label>Milestone name <input className={field} name="label" defaultValue={data.label ?? ""} disabled={mutationDisabled} required maxLength={160} /></label>
            <button className={action} disabled={mutationDisabled}>{data.pinned ? `Point milestone to version ${versionNumber}` : "Add plan to roadmap"}</button>
          </form>}</>}
      {data.nextAction && <div className="border-l-2 border-[var(--accent-light)] pl-3">
        <h2 className="font-semibold">Next project action</h2>
        <p>{data.nextAction}</p>
      </div>}
      <h2 className="text-base font-semibold">Acceptance evidence</h2>
      <p>Tesbo links show the current execution result. Review the file before deciding whether the criterion passed.</p>
      {data.criteria.map((item, position) => <section key={item.index} aria-label={`Criterion ${position + 1}`}
        className="space-y-2 border-t border-[var(--border)] pt-3">
        <h3 className="font-medium">{position + 1}. {item.title}</h3>
        {item.sources.map(({ run, job }, i) => <div key={i} className="flex flex-wrap gap-3">
          <span>Cited in this revision</span>
          <a className="underline" href={run} target="_blank" rel="noopener noreferrer">GitHub test run</a>
          <a className="underline" href={job} target="_blank" rel="noopener noreferrer">Job evidence</a>
        </div>)}
        {!item.links.length && <p>No Tesbo execution linked.</p>}
        {item.links.map((link, i) => link.runId === null ? <p key={i}>Evidence unavailable</p> :
          <div key={link.attachmentId} className="flex flex-wrap gap-3">
            <Link className="underline" href={`/projects/${projectId}/cycles/${link.runId}`}>{link.name}</Link>
            <Link className="underline" href={`/projects/${projectId}/cycles/${link.runId}/execute/${link.executionId}`}>
              Execution · {link.status}</Link>
            <a className="underline" href={evidenceDownloadUrl(link.runId, link.executionId, link.attachmentId)}>
              {link.fileName}</a>
          </div>)}
        {data.canLink && (active === item.index
          ? <EvidencePicker projectId={projectId} authority={authority} busy={mutationDisabled} cancel={() => setActive(null)}
              submit={body => record(`/criteria/${item.index}/evidence`, body)} />
          : <button type="button" className="underline" disabled={mutationDisabled} onClick={() => setActive(item.index)}>Link evidence</button>)}
      </section>)}
    </>}
  </section>;
}

function EvidencePicker({ projectId, authority, submit, cancel, busy }: {
  projectId: string; authority: number; submit: (body: object) => Promise<void>; cancel: () => void; busy: boolean;
}) {
  const [runs, setRuns] = useState<TestRunListItem[]>([]);
  const [executions, setExecutions] = useState<ExecutionItem[]>([]);
  const [files, setFiles] = useState<ExecutionEvidence[]>([]);
  const [runId, setRun] = useState("");
  const [executionId, setExecution] = useState("");
  const [attachmentId, setAttachment] = useState("");
  const [message, setMessage] = useState("Loading…");
  useEffect(() => {
    if (!isRequestAuthorityCurrent(authority)) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && isRequestAuthorityCurrent(authority);
    async function load() {
      if (!runId) {
        const rows = await listTestRuns(projectId, controller.signal);
        if (isCurrent()) { setRuns(rows); setMessage(rows.length ? "" : "No test runs in this project."); }
      } else if (!executionId) {
        const rows = await listCycleExecutions(runId, controller.signal);
        if (isCurrent()) { setExecutions(rows); setMessage(rows.length ? "" : "No executions in this run."); }
      } else {
        const { list } = await listExecutionEvidence(runId, executionId, controller.signal);
        if (isCurrent()) { setFiles(list); setMessage(list.length ? "" : "No files on this execution."); }
      }
    }
    void load().catch(() => { if (isCurrent()) setMessage("Couldn’t load choices. Cancel and retry."); });
    return () => controller.abort();
  }, [projectId, authority, runId, executionId]);

  function chooseExecution(value: string) {
    setExecution(value); setFiles([]); setAttachment(""); setMessage("Loading…");
  }

  return <fieldset disabled={busy} className="grid gap-2">
    <select className={field} aria-label="Test run" value={runId} onChange={event => {
      setRun(event.target.value); setExecutions([]); chooseExecution("");
    }}>
      <option value="">Select test run</option>
      {runs.map(run => <option key={run.id} value={run.id}>{run.externalId || run.id.slice(0, 8)} · {run.name}</option>)}
    </select>
    {runId && <select className={field} aria-label="Execution" value={executionId} onChange={event => chooseExecution(event.target.value)}>
      <option value="">Select execution</option>
      {executions.map(row => <option key={row.id} value={row.id}>{row.externalId} · {row.title} · {row.status}</option>)}
    </select>}
    {executionId && <select className={field} aria-label="Evidence file" value={attachmentId} onChange={event => setAttachment(event.target.value)}>
      <option value="">Select evidence file</option>
      {files.map(file => <option key={file.id} value={file.id}>{file.fileName} · {file.id.slice(0, 8)}</option>)}
    </select>}
    {message && <p role="status">{message}</p>}
    <div className="flex gap-3">
      <button className={action} type="button" disabled={!attachmentId}
        onClick={() => void submit({ runId, executionId, attachmentId })}>Link run and evidence</button>
      <button type="button" onClick={cancel}>Cancel</button>
    </div>
  </fieldset>;
}
