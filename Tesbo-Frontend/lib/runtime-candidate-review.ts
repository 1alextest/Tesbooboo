import { api, getKnowledgeDocumentVersion, type KnowledgeDocumentVersionDetail } from "./api";

export const CONTEXT_FIELDS = [
  ["bindingId", "Target binding"], ["bindingRevision", "Binding revision"],
  ["environmentId", "Environment"], ["adapterProfileId", "Interaction technology"],
  ["buildRevision", "Build"], ["actorContextId", "Actor"], ["stateContextId", "Application state"]
] as const;
type ContextField = typeof CONTEXT_FIELDS[number][0];
export type RuntimeQuery = {subjectId:string} & Partial<Record<ContextField,string>>;
export type CandidateRef = {documentId:string;versionId:string};
export type Source = CandidateRef & {bodySha256:string};
export type RuntimeCandidate = Source & {
  reportedSubjectId:string; reportedContext:Record<ContextField,string|null>;
  reportedObservedAt:string; reportedFactKind:"observed"|"not_observed"|"blocked"|"unknown";
};
type Boundary = {status:"candidate_only";purpose:"local_human_review_only";historyCompleteness:"unknown";
  authorityAssertion:"none";coverageAssertion:"none";removalAssertion:"none";repairAuthorization:"none"};
export type CandidatePage = Boundary & {
  candidates:RuntimeCandidate[];scannedCount:number;omittedCount:number;
  unrecognizedOrUnavailableCount:number;nextCursor:string|null;
};
const LABELS={
  reported_replay_in_selection:"Reported replay within the selected versions",
  reported_identity_or_effect_conflict:"Reported identity or effect conflict",
  reported_conflicting_history:"Reported conflicting history",
  history_incomplete:"Insufficient retained history to establish a conclusion",
  context_unknown:"Reported context is unknown",limited_observation:"Limited observation"
} as const;
export type CandidateReview = {status:"unavailable";reason:"selection_unavailable"|"invalid_candidate_or_conflicting_identity"} |
  (Boundary & {disposition:keyof typeof LABELS;sources:Source[];reportedEvidenceIds:string[];
    reportedRelatedSources:Array<Source & {reportedEvidenceId:string}>;
    retainedWindow?:"bounded_prior_document_versions";windowTruncated?:boolean});
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST=/^[a-f0-9]{64}$/;
export const validRuntimeId=(v:string)=>ID.test(v);
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const uuid=(v:unknown):v is string=>typeof v==="string"&&UUID.test(v);
const id=(v:unknown):v is string=>typeof v==="string"&&ID.test(v);
const count=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const same=(a:CandidateRef,b:CandidateRef)=>a.documentId===b.documentId&&a.versionId===b.versionId;
const sameSource=(a:Source,b:Source)=>same(a,b)&&a.bodySha256===b.bodySha256;
function canonicalTime(v:unknown):v is string {
  if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v))return false;
  const d=new Date(v);return Number.isFinite(d.getTime())&&d.toISOString()===v;
}
function boundary(v:Record<string,unknown>) {
  return v.status==="candidate_only"&&v.purpose==="local_human_review_only"&&v.historyCompleteness==="unknown"&&
    ["authorityAssertion","coverageAssertion","removalAssertion","repairAuthorization"].every(k=>v[k]==="none");
}
function source(v:unknown):v is Source {
  return object(v)&&uuid(v.documentId)&&uuid(v.versionId)&&typeof v.bodySha256==="string"&&DIGEST.test(v.bodySha256);
}
function candidate(v:unknown):v is RuntimeCandidate {
  if(!object(v)||!source(v))return false;
  const row=v as unknown as Record<string,unknown>;
  if(!id(row.reportedSubjectId)||!object(row.reportedContext)||!canonicalTime(row.reportedObservedAt)||typeof row.reportedFactKind!=="string"||
    !["observed","not_observed","blocked","unknown"].includes(row.reportedFactKind))return false;
  const c=row.reportedContext;
  return CONTEXT_FIELDS.every(([k])=>id(c[k])||(["buildRevision","actorContextId","stateContextId"].includes(k)&&c[k]===null));
}
const path=(project:string)=>"/api/projects/"+encodeURIComponent(project)+"/agents/zyra/changes/runtime-candidates";
export const dispositionLabel=(v:keyof typeof LABELS)=>LABELS[v];

export async function searchRuntimeCandidates(project:string,query:RuntimeQuery,cursor:string|null,signal:AbortSignal):Promise<CandidatePage>{
  const params=new URLSearchParams({subjectId:query.subjectId,scanLimit:"25"});
  for(const [k] of CONTEXT_FIELDS){if(query[k])params.set(k,query[k]!);}
  if(cursor!==null)params.set("beforeVersionId",cursor);
  const v=await api<unknown>(path(project)+"?"+params.toString(),{signal});
  if(!object(v)||!boundary(v)||!count(v.scannedCount)||v.scannedCount>25||!count(v.omittedCount)||
    !count(v.unrecognizedOrUnavailableCount)||!Array.isArray(v.candidates)||
    v.candidates.length+v.omittedCount+v.unrecognizedOrUnavailableCount!==v.scannedCount||
    !(v.nextCursor===null||uuid(v.nextCursor))||
    (v.nextCursor!==null&&(v.scannedCount!==25||(cursor!==null&&v.nextCursor>=cursor)))||
    !v.candidates.every(candidate))throw Error("Candidate search response is unavailable or incompatible.");
  let preceding=cursor;
  for(const row of v.candidates){
    if(row.reportedSubjectId!==query.subjectId||CONTEXT_FIELDS.some(([k])=>query[k]&&row.reportedContext[k]!==query[k])||
      (preceding!==null&&row.versionId>=preceding)||(v.nextCursor!==null&&row.versionId<v.nextCursor))
      throw Error("Candidate search returned an inconsistent selection.");
    preceding=row.versionId;
  }
  // With no omitted or unrecognized rows, the continuation must be the
  // final returned version. A lower cursor would silently skip unseen rows.
  if(v.nextCursor!==null&&v.candidates.length===v.scannedCount&&v.nextCursor!==preceding)
    throw Error("Candidate search returned an inconsistent continuation.");
  return v as unknown as CandidatePage;
}
export async function readRuntimeCandidateReview(project:string,incoming:Source,history:Source[]|null,signal:AbortSignal):Promise<CandidateReview>{
  const selected=[incoming,...(history??[])];
  if(selected.length>65||!selected.every(source)||new Set(selected.map(s=>s.versionId)).size!==selected.length)
    throw Error("Candidate review selection is unavailable or incompatible.");
  const exact=(r:CandidateRef)=>({documentId:r.documentId,versionId:r.versionId});
  const body=history===null?{incoming:exact(incoming)}:{incoming:exact(incoming),history:history.map(exact)};
  const v=await api<unknown>(path(project)+(history===null?"/retained-history":"/review"),{method:"POST",body,signal});
  if(object(v)&&v.status==="unavailable"&&(v.reason==="selection_unavailable"||v.reason==="invalid_candidate_or_conflicting_identity"))
    return {status:"unavailable",reason:v.reason};
  if(!object(v)||!boundary(v)||typeof v.disposition!=="string"||!Object.prototype.hasOwnProperty.call(LABELS,v.disposition)||
    !Array.isArray(v.sources)||v.sources.length<1||v.sources.length>65||!v.sources.every(source)||
    !Array.isArray(v.reportedEvidenceIds)||v.reportedEvidenceIds.length>64||!v.reportedEvidenceIds.every(id)||
    !Array.isArray(v.reportedRelatedSources)||v.reportedRelatedSources.length>64||
    !v.reportedRelatedSources.every(r=>object(r)&&source(r)&&id((r as unknown as Record<string,unknown>).reportedEvidenceId)))
    throw Error("Candidate review response is unavailable or incompatible.");
  const sources=v.sources as Source[];
  if(!sameSource(sources[0],incoming)||new Set(sources.map(s=>s.versionId)).size!==sources.length||
    (history!==null&&(v.retainedWindow!==undefined||v.windowTruncated!==undefined||sources.length!==history.length+1||
      history.some((r,i)=>!sameSource(sources[i+1],r))))||
    (history===null&&(v.retainedWindow!=="bounded_prior_document_versions"||typeof v.windowTruncated!=="boolean"||
      (v.windowTruncated&&sources.length!==65)||sources.some(s=>s.documentId!==incoming.documentId))))
    throw Error("Review returned a different historical selection or body digest.");
  const related=v.reportedRelatedSources as Array<Source & {reportedEvidenceId:string}>;
  const evidence=v.reportedEvidenceIds as string[];
  if(related.some(r=>!sources.slice(1).some(s=>sameSource(s,r))||!evidence.includes(r.reportedEvidenceId))||
    new Set(related.map(r=>r.versionId)).size!==related.length||
    new Set(evidence).size!==evidence.length||
    evidence.some(e=>!related.some(r=>r.reportedEvidenceId===e)))
    throw Error("Review returned an inconsistent historical reference.");
  // The native reconciler's disposition and attributed history must agree.
  // These are structural guarantees only, not independent runtime evidence.
  if ((v.disposition==="reported_replay_in_selection" && related.length!==1) ||
      (["reported_identity_or_effect_conflict","reported_conflicting_history"].includes(v.disposition) && related.length===0) ||
      (v.disposition==="context_unknown" && related.length!==0))
    throw Error("Review returned an inconsistent disposition and historical reference.");
  return v as unknown as CandidateReview;
}


/** Reuse the exact native version reader, not mutable document text. Verify the
 * returned body against the discovery/review digest before displaying content.
 * This does not verify an external evidence object's bytes or claim. */
export async function inspectRuntimeCandidateVersion(project:string,selected:Source,signal:AbortSignal):Promise<KnowledgeDocumentVersionDetail>{
  if(!source(selected)||!globalThis.crypto?.subtle)
    throw Error("Exact candidate body verification requires a valid source and secure browser context.");
  const detail=await getKnowledgeDocumentVersion(project,selected.documentId,selected.versionId,signal);
  // The native exact-version response carries both document and version IDs.
  // Verify the display shape, not only the selected version's text digest.
  if(!object(detail)||detail.documentId!==selected.documentId||detail.id!==selected.versionId||
    detail.snapshotKind!=="submitted"||!object(detail.snapshotMetadata)||
    detail.snapshotMetadata.projectId!==project||detail.snapshotMetadata.documentType!=="ai_memory"||
    detail.snapshotMetadata.authority!=="candidate"||typeof detail.contentText!=="string"||
    typeof detail.title!=="string"||!Object.prototype.hasOwnProperty.call(detail,"contentJson")||
    detail.contentJson===undefined||(detail.contentHtml!==null&&typeof detail.contentHtml!=="string"))
    throw Error("Exact candidate version is unavailable.");
  // Preserve the existing candidate reader's body/full-snapshot limits on the
  // second read as well. This is a bounded display, not a new authority check
  // or a second implementation of the native canonical content digest.
  const encoder=new TextEncoder();
  const body=encoder.encode(detail.contentText);
  const representationBytes=[detail.title,detail.contentJson===null?"":JSON.stringify(detail.contentJson),
    detail.contentHtml??"",JSON.stringify(detail.snapshotMetadata)]
    .reduce((sum,value)=>sum+encoder.encode(value).byteLength,body.byteLength);
  if(body.byteLength>8192||representationBytes>65_536)
    throw Error("Exact candidate version exceeds the supported review size.");
  const bytes=await globalThis.crypto.subtle.digest("SHA-256",body);
  const actual=Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,"0")).join("");
  if(actual!==selected.bodySha256)throw Error("Exact candidate body no longer matches the recorded review basis.");
  return detail;
}
