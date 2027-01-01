"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { VersionContent } from "@/components/knowledge-base/GovernedVersionContent";
import type { KnowledgeDocumentVersionDetail } from "@/lib/api";
import { CONTEXT_FIELDS, dispositionLabel, inspectRuntimeCandidateVersion, readRuntimeCandidateReview, searchRuntimeCandidates, validRuntimeId,
  type RuntimeQuery, type RuntimeCandidate, type CandidatePage, type CandidateReview, type Source } from "@/lib/runtime-candidate-review";

const field="mt-1 w-full rounded border border-[var(--border)] bg-transparent p-2 text-sm";
const button="rounded border border-[var(--border)] px-3 py-2 text-sm disabled:opacity-50";
const EMPTY:RuntimeQuery={subjectId:""};

function ObservationContext({row}:{row:RuntimeCandidate}){
  return <>
    <p className="break-words">Build: {row.reportedContext.buildRevision??"Unknown"} · Actor: {row.reportedContext.actorContextId??"Unknown"} · State: {row.reportedContext.stateContextId??"Unknown"} · Environment: {row.reportedContext.environmentId}</p>
    <p className="break-words text-xs text-[var(--muted)]">Reported time: {row.reportedObservedAt}</p>
  </>;
}
function ObservationExactContext({row}:{row:RuntimeCandidate}){
  return <details><summary className="cursor-pointer">Exact version and context</summary>
    <dl className="mt-2 grid gap-1 break-all text-xs">
      {CONTEXT_FIELDS.map(([key,label])=><div key={key}><dt className="inline font-medium">{label}: </dt><dd className="inline">{row.reportedContext[key]??"Unknown"}</dd></div>)}
      <div><dt className="inline font-medium">Document: </dt><dd className="inline">{row.documentId}</dd></div>
      <div><dt className="inline font-medium">Version: </dt><dd className="inline">{row.versionId}</dd></div>
      <div><dt className="inline font-medium">Body digest: </dt><dd className="inline">{row.bodySha256}</dd></div>
    </dl>
  </details>;
}
function SelectionObservation({row,role}:{row:RuntimeCandidate;role:"Selected observation"|"Comparison version"}){
  return <div data-testid={"selected-runtime-candidate-"+row.versionId} className="min-w-0 flex-1 space-y-2">
    <p className="break-words font-medium">{role}: {row.reportedSubjectId}</p>
    <p className="text-xs text-[var(--muted)]">Reported: {row.reportedFactKind.replaceAll("_"," ")}</p>
    <ObservationContext row={row}/>
    <p className="break-all text-xs text-[var(--muted)]">Version: {row.versionId}</p>
    <ObservationExactContext row={row}/>
  </div>;
}

export function RuntimeCandidateReview({projectId}:{projectId:string}){
  const [form,setForm]=useState<RuntimeQuery>(EMPTY);
  const [applied,setApplied]=useState<RuntimeQuery|null>(null);
  const [page,setPage]=useState<CandidatePage|null>(null);
  const [incoming,setIncoming]=useState<RuntimeCandidate|null>(null);
  const [history,setHistory]=useState<RuntimeCandidate[]>([]);
  const [review,setReview]=useState<CandidateReview|null>(null);
  const [mode,setMode]=useState<"selected"|"retained"|null>(null);
  const [busy,setBusy]=useState<"search"|"review"|"version"|null>(null);
  const [version,setVersion]=useState<{source:Source;detail:KnowledgeDocumentVersionDetail}|null>(null);
  const [error,setError]=useState<string|null>(null);
  const active=useRef<AbortController|null>(null);
  const generation=useRef(0);
  function invalidate(){
    generation.current++;active.current?.abort();active.current=null;
    setBusy(null);setError(null);setReview(null);setMode(null);setVersion(null);
  }
  function reset(){invalidate();setPage(null);setApplied(null);setIncoming(null);setHistory([]);}
  function unavailable(){reset();setError("Candidate evidence could not be read or access has changed. Search again to establish a fresh basis.");}
  useEffect(()=>()=>{generation.current++;active.current?.abort();active.current=null;},[projectId]);
  function edit(key:keyof RuntimeQuery,value:string){reset();setForm(previous=>({...previous,[key]:value}));}
  const query:RuntimeQuery={subjectId:form.subjectId.trim()};
  for(const [k] of CONTEXT_FIELDS){const value=form[k]?.trim();if(value)query[k]=value;}
  const valid=validRuntimeId(query.subjectId)&&CONTEXT_FIELDS.every(([k])=>!query[k]||validRuntimeId(query[k]!));

  async function search(q:RuntimeQuery,cursor:string|null){
    if(active.current)return;
    const controller=new AbortController();active.current=controller;
    const request=++generation.current;
    if(cursor===null){setPage(null);setApplied(q);setIncoming(null);setHistory([]);}
    setPage(null);setReview(null);setMode(null);setVersion(null);setBusy("search");setError(null);
    try{
      const result=await searchRuntimeCandidates(projectId,q,cursor,controller.signal);
      if(generation.current===request&&!controller.signal.aborted){setPage(result);setApplied(q);}
    }catch{
      if(generation.current===request&&!controller.signal.aborted)unavailable();
    }finally{if(active.current===controller){active.current=null;setBusy(null);}}
  }
  function choose(row:RuntimeCandidate){
    invalidate();setIncoming(row);setHistory(previous=>previous.filter(h=>h.versionId!==row.versionId));
  }
  function toggle(row:RuntimeCandidate){
    invalidate();if(incoming?.versionId===row.versionId)return;
    setHistory(previous=>previous.some(h=>h.versionId===row.versionId)?
      previous.filter(h=>h.versionId!==row.versionId):previous.length<64?[...previous,row]:previous);
  }
  async function compare(nextMode:"selected"|"retained"){
    if(active.current||!incoming||(nextMode==="selected"&&history.length===0))return;
    const controller=new AbortController();active.current=controller;
    const request=++generation.current;
    setBusy("review");setReview(null);setVersion(null);setMode(nextMode);setError(null);
    try{
      const result=await readRuntimeCandidateReview(projectId,incoming,nextMode==="retained"?null:history,controller.signal);
      if(generation.current===request&&!controller.signal.aborted){
        if(result.status==="unavailable"){
          // An unavailable source may no longer be authorized. Do not retain its
          // previously read identities, content or selections as current evidence.
          reset();setMode(nextMode);setReview(result);
        }else setReview(result);
      }
    }catch{if(generation.current===request&&!controller.signal.aborted)unavailable();}
    finally{if(active.current===controller){active.current=null;setBusy(null);}}
  }
  async function inspect(source:Source){
    if(active.current)return;
    const controller=new AbortController();active.current=controller;
    const request=++generation.current;
    setVersion(null);setBusy("version");setError(null);
    if(!globalThis.crypto?.subtle){
      active.current=null;setBusy(null);
      setError("Exact stored-body verification requires a secure browser context.");
      return;
    }
    try{
      const detail=await inspectRuntimeCandidateVersion(projectId,source,controller.signal);
      // Cancel the exact GET and avoid joining an obsolete in-flight read.
      // Keep the generation fence even if transport cancellation is ignored.
      if(generation.current===request&&!controller.signal.aborted)setVersion({source,detail});
    }catch{if(generation.current===request&&!controller.signal.aborted)unavailable();}
    finally{if(active.current===controller){active.current=null;setBusy(null);}}
  }
  return <details data-testid="runtime-candidate-review" className="rounded-lg border border-[var(--border)] p-4 text-sm"
    onToggle={event=>{if(!event.currentTarget.open)reset();}}>
    <summary className="cursor-pointer font-semibold">Retained application observations</summary>
    <div className="mt-3 space-y-4">
      <p className="text-[var(--muted)]">Find recorded candidate versions and compare reported behaviour.
        These are historical claims, not approved requirements, verified execution or evidence of coverage.
        Search uses an exact reported subject ID, not semantic similarity.</p>
      <form className="space-y-3" onSubmit={event=>{event.preventDefault();if(valid)void search(query,null);}}>
        <label className="block">Reported subject ID
          <input className={field} value={form.subjectId} onChange={event=>edit("subjectId",event.target.value)}
            placeholder="e.g. record-submit" maxLength={128} required/>
        </label>
        <details><summary className="cursor-pointer">Narrow by reported context</summary>
          <p className="mt-2 text-xs text-[var(--muted)]">Context filters match exact reported values. Clear a field to include versions where that value is unknown.</p>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            {CONTEXT_FIELDS.map(([key,label])=><label key={key}>{label}
              <input className={field} value={form[key]??""} maxLength={128} onChange={event=>edit(key,event.target.value)}/>
            </label>)}
          </div>
        </details>
        {!valid&&form.subjectId.trim()&&<p>Use exact IDs with letters, numbers, dots, underscores, colons or hyphens.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={button} disabled={!valid||busy!==null}>Find observations</button>
          {busy&&<button type="button" className={button} onClick={reset}>Cancel read</button>}
          <button type="button" className={button} onClick={()=>{reset();setForm(EMPTY);}}>Clear search</button>
        </div>
      </form>
      {busy&&<p role="status">{busy==="search"?"Reading retained candidate versions…":busy==="version"?"Reading exact stored candidate version…":"Comparing exact candidate versions…"}</p>}
      {error&&<p role="alert" className="break-words">{error}</p>}
      {page&&applied&&<section aria-label="Candidate search results" className="space-y-3">
        <p role="status">{page.candidates.length} matching version(s) on this page; {page.scannedCount} scanned,
          {" "}{page.omittedCount} nonmatching, {page.unrecognizedOrUnavailableCount} unrecognized or unavailable.</p>
        <p className="text-xs text-[var(--muted)]">History completeness is unknown. Pages use version identity order,
          not chronological order. An empty page does not establish absent functionality.</p>
        {page.candidates.length===0&&<p>No matching candidate on this page.{page.nextCursor!==null?" More retained versions can be scanned.":""}</p>}
        {page.candidates.map(row=><article key={row.versionId} data-testid={"runtime-candidate-"+row.versionId}
          className="space-y-2 rounded border border-[var(--border)] p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="break-all font-medium">{row.reportedSubjectId}</h3>
            <span className="text-xs text-[var(--muted)]">Reported: {row.reportedFactKind.replaceAll("_"," ")}</span>
          </div>
          <ObservationContext row={row}/>
          <ObservationExactContext row={row}/>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={button} aria-pressed={incoming?.versionId===row.versionId} onClick={()=>choose(row)} disabled={busy!==null}>
              {incoming?.versionId===row.versionId?"Selected for review":"Select for review"}
            </button>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={history.some(h=>h.versionId===row.versionId)}
                disabled={busy!==null||incoming?.versionId===row.versionId||(history.length===64&&!history.some(h=>h.versionId===row.versionId))}
                onChange={()=>toggle(row)}/>Include in comparison
            </label>
          </div>
        </article>)}
        {page.nextCursor!==null?<button type="button" className={button} disabled={busy!==null}
          onClick={()=>void search(applied,page.nextCursor)}>Scan next page</button>:
          <p className="text-xs text-[var(--muted)]">No further page returned for this scan. This is not a complete application inventory.</p>}
      </section>}
      {(incoming||history.length>0)&&<section aria-label="Selected candidate versions" className="space-y-2 border-t border-[var(--border)] pt-3">
        <h3 className="font-semibold">Review selection</h3>
        {incoming?<div className="rounded border border-[var(--border)] p-3">
          <SelectionObservation row={incoming} role="Selected observation"/>
        </div>:<p>Select a version to review.</p>}
        <p>{history.length} comparison version(s) selected (maximum 64).</p>
        {history.map(row=><div key={row.versionId} className="flex flex-wrap items-start justify-between gap-2 rounded border border-[var(--border)] p-3">
          <SelectionObservation row={row} role="Comparison version"/>
          <button type="button" className={button} aria-label={"Remove comparison version "+row.versionId} disabled={busy!==null}
            onClick={()=>toggle(row)}>Remove</button>
        </div>)}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!incoming||busy!==null} onClick={()=>void compare("retained")}>Review prior versions</button>
          <button type="button" className={button} disabled={!incoming||history.length===0||busy!==null} onClick={()=>void compare("selected")}>Compare selected versions</button>
        </div>
      </section>}
      {review&&<section aria-label="Runtime candidate review result" className="space-y-3 border-t border-[var(--border)] pt-3">
        <h3 className="font-semibold">{mode==="retained"?"Retained prior-version review":"Selected-version comparison"}</h3>
        {review.status==="unavailable"?<p role="status">The exact selection cannot be reviewed.
          {review.reason==="invalid_candidate_or_conflicting_identity"?" A reported candidate is malformed or has conflicting identity.":" A selected version is unavailable."}
          {" "}No current document has been substituted.</p>:<>
          <p role="status" className="font-medium">{dispositionLabel(review.disposition)}</p>
          <p className="text-xs text-[var(--muted)]">Candidate only. History completeness is unknown. No test result, coverage, removal or repair authority.</p>
          {review.windowTruncated&&<p role="status">The retained prior-version window was truncated; earlier versions were not reviewed.</p>}
          <h4 className="font-medium">Exact source versions ({review.sources.length})</h4>
          <ul className="space-y-2">{review.sources.map((item,i)=><li key={item.versionId} className="break-all rounded border border-[var(--border)] p-2 text-xs">
            <p>{i===0?"Selected observation":"Comparison version"}: {item.versionId}</p>
            <p>Document: {item.documentId} · body digest: {item.bodySha256}</p>
            {review.reportedRelatedSources.filter(r=>r.versionId===item.versionId).map(r=>
              <p key={r.versionId}>Related reported evidence reference: {r.reportedEvidenceId} (not independently verified)</p>)}
            <button type="button" className={button+" mr-2"} disabled={busy!==null}
              aria-label={"Inspect stored version "+item.versionId} onClick={()=>void inspect(item)}>Inspect stored version</button>
            <Link className="underline" href={"/projects/"+encodeURIComponent(projectId)+"/knowledge-base/documents/"+encodeURIComponent(item.documentId)}>
              Open current Knowledge Base document
            </Link>
          </li>)}</ul>
          <p className="text-xs text-[var(--muted)]">The document link opens the current editable record, not the exact historical version above.
            Confirm applicable requirements and actual evidence before making any decision.</p>
        </>}
      </section>}
      {version&&<section aria-label="Exact stored candidate version" className="space-y-3 border-t border-[var(--border)] pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Exact stored candidate version</h3>
          <button type="button" className={button} onClick={()=>setVersion(null)}>Close stored version</button>
        </div>
        <p className="break-all text-xs">Version: {version.source.versionId} · matching body digest: {version.source.bodySha256}</p>
        <p className="text-xs text-[var(--muted)]">The stored plain text matches the selected body digest.
          The title, JSON, HTML source and saved source details below are returned by the native version reader;
          they have not been independently rehashed against the native content digest at this read.
          This does not verify external evidence, runtime truth or approval.</p>
        <VersionContent detail={version.detail}/>
      </section>}
    </div>
  </details>;
}
