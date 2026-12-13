import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { semanticCandidateDigest, type SemanticBasis, type SemanticClaim } from "../behavior-graph/qa-semantic-candidate";
import type { NativeSemanticNominationRead, NativeSemanticSelection } from "../behavior-graph/qa-semantic-native-reader";
import { semanticReliancePlanDigest, type ReliancePlan } from "../behavior-graph/qa-semantic-reliance";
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
export function validateSemanticProposalInput(input:SemanticProposalNominationInput):void {
  if(!exact(input,["expectedProposalRevision","requestKey","selected","asOfDate","expected","claims"])||
    typeof input.requestKey!=="string"||!input.requestKey.length||input.requestKey.length>160||input.requestKey.trim()!==input.requestKey||
    !exact(input.expected,["projectId","scopeFingerprint","revision","methodRevision"])||
    input.expected.methodRevision!==NATIVE_SEMANTIC_NOMINATION_METHOD||
    !Array.isArray(input.claims)||input.claims.length>32)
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
  if(read.status!=="available"||read.nomination.status!=="evaluated"||!read.sourceWitnesses||
    read.nomination.basis.methodRevision!==NATIVE_SEMANTIC_NOMINATION_METHOD||
    read.nomination.basis.projectId!==binding.projectId||
    proposalDigest(read.nomination.basis)!==proposalDigest(input.expected)||
    read.asOfDate!==input.asOfDate||read.sourceWitnesses.length!==input.selected.length||
    input.expectedProposalRevision!==binding.proposalRevision||
    !/^(0|[1-9][0-9]*)$/.test(binding.taskRevision)||read.nomination.claimCount!==input.claims.length)throw conflict();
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
export async function readNativeSemanticProposalReceipt(client:PoolClient,projectId:string,taskId:string,actorId:string,receiptId:string){
  const row=(await client.query<ReceiptRow>(
    `SELECT ${columns} FROM native_semantic_proposal_receipts WHERE id=$1 AND project_id=$2 AND task_id=$3 AND actor_id=$4`,
    [receiptId,projectId,taskId,actorId])).rows[0];
  if(!row)throw new NotFoundException({error:"Semantic receipt not found"});
  return historicalLocator(row);
}
