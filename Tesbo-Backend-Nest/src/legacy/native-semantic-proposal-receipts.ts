import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { semanticCandidateDigest, type SemanticBasis, type SemanticClaim } from "../behavior-graph/qa-semantic-candidate";
import type { NativeSemanticNominationRead, NativeSemanticRead, NativeSemanticSelection } from "../behavior-graph/qa-semantic-native-reader";
import { assessSemanticRelianceFromCandidates, MAX_SEMANTIC_RELIANCE_NODES, semanticReliancePlanDigest, type ReliancePlan } from "../behavior-graph/qa-semantic-reliance";
import { expectedProposalRevision, proposalDigest } from "./testcase-proposal-review";

/** Server-owned deterministic classifier revision, not an approved Skill or rule. */
export const NATIVE_SEMANTIC_NOMINATION_METHOD="tesbo-native-semantic-nomination/1";
export type SemanticProposalNominationInput={
  expectedProposalRevision:string; requestKey:string; selected:readonly NativeSemanticSelection[];
  asOfDate:string; expected:SemanticBasis; claims:readonly SemanticClaim[];
};
const hash=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const exact=(value:unknown,keys:readonly string[])=>!!value&&typeof value==="object"&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(value,k));
const conflict=()=>new ConflictException({code:"SEMANTIC_RECEIPT_BASIS_CHANGED",error:"The exact semantic receipt basis is unavailable or changed; refresh the review."});
// PostgreSQL text/JSONB must preserve the exact key; reject NUL and isolated
// UTF-16 surrogates rather than allowing driver conversion or storage failure.
const losslessPostgresText=(value:string):boolean=>!/[\u0000\uD800-\uDFFF]/u.test(value);
const validRequestKey=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=160&&value.trim()===value&&losslessPostgresText(value);
export function validateSemanticProposalInput(input:SemanticProposalNominationInput):void {
  if(!exact(input,["expectedProposalRevision","requestKey","selected","asOfDate","expected","claims"])||
    !validRequestKey(input.requestKey)||
    !exact(input.expected,["projectId","scopeFingerprint","revision","methodRevision"])||
    input.expected.methodRevision!==NATIVE_SEMANTIC_NOMINATION_METHOD||
    !Array.isArray(input.claims)||input.claims.length>32||
    // Valid hypotheses have flat scalar fields. A partial surrogate span or
    // arbitrary interpretation text can otherwise pass the classifier but
    // fail JSONB retention; never normalize the exact retained content.
    Array.from(input.claims).some(claim=>!claim||typeof claim!=="object"||Array.isArray(claim)||
      Object.values(claim).some(value=>typeof value==="string"&&!losslessPostgresText(value))))
    throw new BadRequestException({error:"An exact native semantic nomination request is required"});
  expectedProposalRevision(input.expectedProposalRevision);
}
type Binding={projectId:string;taskId:string;actorId:string;taskRevision:string;proposalRevision:string};
type ReceiptRow={id:string;task_id:string;project_id:string;actor_id:string;request_key:string;task_revision:string;
  proposal_revision:string;receipt_digest:string;plan_digest:string;receipt_body:Record<string,unknown>};
const columns="id::text,task_id::text,project_id::text,actor_id::text,request_key,task_revision::text,proposal_revision,receipt_digest,plan_digest,receipt_body";
/** Called only by the existing proposal owner after current human authority,
 * exact locked task review and fresh native source nomination. Never accepts
 * a supplied plan, digest, candidate output or rule disposition. */
function prepareNativeSemanticProposalReceipt(binding:Binding,input:SemanticProposalNominationInput,
  read:NativeSemanticNominationRead) {
  if(read.status==="unavailable"&&read.reason==="source_budget_exceeded")
    throw new BadRequestException({code:"SEMANTIC_RECEIPT_SOURCE_LIMIT",error:"Semantic receipt exceeds the bounded source budget"});
  if(read.status!=="available"||read.nomination.status!=="evaluated"||!read.sourceWitnesses||
    read.nomination.basis.methodRevision!==NATIVE_SEMANTIC_NOMINATION_METHOD||
    read.nomination.basis.projectId!==binding.projectId||
    proposalDigest(read.nomination.basis)!==proposalDigest(input.expected)||
    read.asOfDate!==input.asOfDate||read.sourceWitnesses.length!==input.selected.length||
    input.expectedProposalRevision!==binding.proposalRevision||
    !/^(0|[1-9][0-9]*)$/.test(binding.taskRevision)||read.nomination.claimCount!==input.claims.length)throw conflict();
  // The complete classifier inventory can fit its claim bound while the
  // resulting candidate plan exceeds the existing reliance-node bound.
  // A resource limit is not a changed source or proposal; refreshing cannot
  // make that unchanged oversized plan admissible. Refuse before any write.
  if(read.nomination.candidates.length>MAX_SEMANTIC_RELIANCE_NODES)
    throw new BadRequestException({code:"SEMANTIC_RECEIPT_PLAN_LIMIT",error:"Semantic receipt exceeds the bounded candidate plan budget"});
  const candidates=read.nomination.candidates.map(candidate=>{
    const digest=semanticCandidateDigest(candidate);
    if(!hash(digest))throw conflict();
    return digest;
  });
  if(new Set(candidates).size!==candidates.length)throw conflict();
  // A direct-only plan records the exact nominated candidate set; no rule
  // admission or derived conclusion can be manufactured by this producer.
  const plan:ReliancePlan={basis:read.nomination.basis,inventory:"complete",nodes:candidates.map(d=>({
    kind:"direct" as const,id:"candidate:"+d,revision:d
  }))};
  const planDigest=semanticReliancePlanDigest(plan);
  if(!planDigest)throw conflict();
  const body={schema:"tesbo-semantic-proposal-receipt/1",...binding,requestKey:input.requestKey,
    asOfDate:read.asOfDate,selected:input.selected.map(s=>({kind:s.kind,id:s.id})).sort((a,b)=>
      JSON.stringify([a.kind,a.id]).localeCompare(JSON.stringify([b.kind,b.id]))),
    claims:input.claims,nomination:read.nomination,sourceWitnesses:read.sourceWitnesses,plan,planDigest};
  // Full hypotheses and output are private, never included in the task payload.
  // Refuse the whole receipt if too large; never silently drop candidate pairs.
  if(Buffer.byteLength(JSON.stringify(body),"utf8")>1048576)throw new BadRequestException({error:"Semantic receipt exceeds the bounded retention budget"});
  return {body,receiptDigest:proposalDigest(body),planDigest};
}
function historicalLocator(row:ReceiptRow) {
  const body=row.receipt_body;
  if(!body||body.schema!=="tesbo-semantic-proposal-receipt/1"||
    body.taskId!==row.task_id||body.projectId!==row.project_id||body.actorId!==row.actor_id||
    body.requestKey!==row.request_key||body.taskRevision!==row.task_revision||
    body.proposalRevision!==row.proposal_revision||body.planDigest!==row.plan_digest||
    !hash(row.receipt_digest)||proposalDigest(body)!==row.receipt_digest||
    !hash(row.plan_digest)||semanticReliancePlanDigest(body.plan as ReliancePlan)!==row.plan_digest)throw conflict();
  // A historical locator is not a grant for protected content or current reliance.
  return {status:"historical_receipt_only" as const,receiptId:row.id,receiptDigest:row.receipt_digest,
    planDigest:row.plan_digest,proposalRevision:row.proposal_revision,taskRevision:row.task_revision,
    authorityAssertion:"none" as const,coverageAssertion:"none" as const,executionAssertion:"none" as const};
}
export async function retainNativeSemanticProposalReceipt(client:PoolClient,binding:Binding,
  input:SemanticProposalNominationInput,read:NativeSemanticNominationRead) {
  const prepared=prepareNativeSemanticProposalReceipt(binding,input,read);
  const prior=(await client.query<ReceiptRow>(
    `SELECT ${columns} FROM native_semantic_proposal_receipts WHERE task_id=$1 AND project_id=$2 AND actor_id=$3 AND request_key=$4`,
    [binding.taskId,binding.projectId,binding.actorId,input.requestKey])).rows[0];
  if(prior){
    if(prior.receipt_digest!==prepared.receiptDigest)throw conflict();
    return historicalLocator(prior);
  }
  // The native proposal owner holds the task row through this insertion.
  const row=(await client.query<ReceiptRow>(
    `INSERT INTO native_semantic_proposal_receipts(task_id,project_id,actor_id,request_key,task_revision,
      proposal_revision,receipt_digest,plan_digest,receipt_body)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) RETURNING ${columns}`,
    [binding.taskId,binding.projectId,binding.actorId,input.requestKey,binding.taskRevision,
      binding.proposalRevision,prepared.receiptDigest,prepared.planDigest,JSON.stringify(prepared.body)])).rows[0];
  if(!row)throw conflict();
  return historicalLocator(row);
}
/** Only the original currently authorized human gets a historical locator.
 * No source text, candidate topology or task publication is returned. */
async function lookupNativeSemanticProposalReceipt(client:PoolClient,projectId:string,taskId:string,actorId:string,receiptId:string){
  const row=(await client.query<ReceiptRow>(
    `SELECT ${columns} FROM native_semantic_proposal_receipts WHERE id=$1 AND project_id=$2 AND task_id=$3 AND actor_id=$4`,
    [receiptId,projectId,taskId,actorId])).rows[0];
  if(!row)throw new NotFoundException({error:"Semantic receipt not found"});
  return row;
}
export async function readNativeSemanticProposalReceipt(client:PoolClient,projectId:string,taskId:string,actorId:string,receiptId:string){
  return historicalLocator(await lookupNativeSemanticProposalReceipt(client,projectId,taskId,actorId,receiptId));
}

/** Recover the historical locator after a lost response, even when a fresh
 * nomination would refuse a changed source or proposal. Request key is only
 * a locator inside the exact current human/task/project scope, never authority.
 * The native owner serializes with retention on the parent task first. */
export async function recoverNativeSemanticProposalReceipt(client:PoolClient,projectId:string,taskId:string,actorId:string,requestKey:unknown){
  if(!validRequestKey(requestKey))throw new BadRequestException({error:"An exact semantic receipt request key is required"});
  const row=(await client.query<ReceiptRow>(
    `SELECT ${columns} FROM native_semantic_proposal_receipts WHERE task_id=$1 AND project_id=$2 AND actor_id=$3 AND request_key=$4`,
    [taskId,projectId,actorId,requestKey])).rows[0];
  if(!row)throw new NotFoundException({error:"Semantic receipt not found"});
  return historicalLocator(row);
}

/** Called only inside the native proposal owner's currently authorized transaction.
 * The caller supplies a locator, never a plan, candidate, digest or source selection.
 * Reconstruct the exact supported server-authored body before opening current sources.
 * Readback remains selected-effective-date snapshot evidence, not a grant or effect fence. */
export async function recheckNativeSemanticProposalReceipt(client:PoolClient,binding:Binding,receiptId:string,
  pending:boolean,readCurrent:(selected:readonly NativeSemanticSelection[],asOfDate:string)=>Promise<NativeSemanticRead>){
  const row=await lookupNativeSemanticProposalReceipt(client,binding.projectId,binding.taskId,binding.actorId,receiptId);
  historicalLocator(row);
  if(!pending||row.task_revision!==binding.taskRevision||row.proposal_revision!==binding.proposalRevision)
    return {status:"unavailable" as const,reason:"proposal_basis_changed" as const};
  const body=row.receipt_body as unknown as ReturnType<typeof prepareNativeSemanticProposalReceipt>["body"];
  try {
    const input={expectedProposalRevision:row.proposal_revision,requestKey:row.request_key,selected:body.selected,
      asOfDate:body.asOfDate,expected:body.nomination.basis,claims:body.claims} as SemanticProposalNominationInput;
    validateSemanticProposalInput(input);
    const reconstructed=prepareNativeSemanticProposalReceipt(binding,input,{
      status:"available",purpose:"local_human_review_only",asOfDate:body.asOfDate,
      nomination:body.nomination,sourceWitnesses:body.sourceWitnesses});
    if(reconstructed.receiptDigest!==row.receipt_digest||reconstructed.planDigest!==row.plan_digest)throw conflict();
  } catch {
    // Malformed retained data is an integrity failure, never a new source of authority.
    throw conflict();
  }
  const current=await readCurrent(body.selected as NativeSemanticSelection[],body.asOfDate);
  if(current.status==="unavailable")return current;
  if(current.asOfDate!==body.asOfDate||current.view.basis.projectId!==binding.projectId||
    current.view.basis.methodRevision!==NATIVE_SEMANTIC_NOMINATION_METHOD||
    current.view.basis.scopeFingerprint!==body.nomination.basis.scopeFingerprint)
    return {status:"unavailable" as const,reason:"scope_basis_changed" as const};
  // The exact selected frontier includes uncited sources. A native witness
  // disagreement under an apparently identical capture is never current.
  if(current.view.basis.revision===body.nomination.basis.revision&&
    proposalDigest(current.sourceWitnesses)!==proposalDigest(body.sourceWitnesses))
    return {status:"unavailable" as const,reason:"source_witness_changed" as const};
  const receipts=body.nomination.candidates.map(candidate=>({nodeId:"candidate:"+semanticCandidateDigest(candidate),candidate}));
  const assessment=assessSemanticRelianceFromCandidates(body.plan,row.plan_digest,current.view,receipts);
  return {status:"available" as const,purpose:"local_human_review_only" as const,
    effectiveDateBasis:"retained_selected_date" as const,asOfDate:body.asOfDate,
    // Report the retained comparison inventory separately from current candidate
    // reliance. An empty candidate plan can contain unresolved comparisons.
    // These counts describe the historical explicit hypotheses, not the current
    // project or a newly evaluated nomination; expose no quote or source identity.
    retainedNomination:{scope:"retained_explicit_hypotheses_only" as const,
      claimCount:body.nomination.claimCount,pairsEvaluated:body.nomination.pairsEvaluated,
      candidateCount:body.nomination.candidates.length,nonComparablePairs:body.nomination.nonComparablePairs,
      unresolvedPairs:{sharedOrigin:body.nomination.unresolvedPairs.sharedOrigin,conditions:body.nomination.unresolvedPairs.conditions}},
    // An empty candidate plan has no direct nodes to report capture drift.
    // Preserve the capture comparison independently of the candidate population.
    captureBasis:current.view.basis.revision===body.nomination.basis.revision?
      "exact_retained_capture" as const:"changed_capture_requalification_required" as const,assessment};
}
