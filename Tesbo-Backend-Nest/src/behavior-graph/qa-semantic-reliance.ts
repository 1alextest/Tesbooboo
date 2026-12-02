import { createHash } from "node:crypto";
import { diagnoseSemanticPairReliance, reviewSemanticClaims, semanticCandidateDigest, semanticCandidateNominationKey, type SemanticReview, type SemanticSourceView, type SemanticPairBasisDiagnostic } from "./qa-semantic-candidate";

/** Internal, bounded reliance assessment over an independently authorized plan.
 * No relation is inferred here; typed rule admissibility and authenticated native
 * receipt lookup belong to the existing graph/proposal owners. Current support
 * never promotes a semantic candidate to an authoritative or executed fact. */
export type RelianceBasis = { projectId: string; scopeFingerprint: string; methodRevision: string };
export type Premise = { id: string; revision: string };
export type RelianceNode = Premise & ({ kind: "direct" } | { kind: "derived"; ruleRevision: string; alternatives: readonly (readonly Premise[])[] });
export type ReliancePlan = { basis: RelianceBasis; inventory: "complete" | "partial" | "unknown"; nodes: readonly RelianceNode[] };
export type RelianceState = "candidate_basis_current" | "requalification_required" | "unavailable";
export type DirectObservation = Premise & { basis: RelianceBasis; state: RelianceState };
export type ReliancePremiseAssessment = Premise & { state: RelianceState;
  reason: "dependency_missing" | "dependency_revision_changed" | "dependency_evaluated" };
export type RelianceSupportAssessment = { state: RelianceState; premises: ReliancePremiseAssessment[] };
export type RelianceNodeAssessment = Premise & { state: RelianceState; alternatives: RelianceState[];
  /** Exact support references in plan order; related premises are not independently sufficient evidence. */
  supportBasis: RelianceSupportAssessment[] };
export type RelianceResult = { status: "unavailable"; reason: "invalid_plan" | "receipt_unverified" | "invalid_observations" | "cycle_or_depth_limit" }
  | { status: "evaluated"; nodes: RelianceNodeAssessment[];
      authorityAssertion: "none"; coverageAssertion: "none"; executionAssertion: "none" };

const MAX_NODES=100, MAX_ALTERNATIVES=8, MAX_PREMISES=8, MAX_EDGES=512, MAX_DEPTH=16;
const filled=(v:unknown):v is string=>typeof v==="string" && v.length>0 && v.length<=512 && v.trim()===v;
const hash=(v:unknown):v is string=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const validBasis=(b:RelianceBasis)=>!!b && filled(b.projectId) && filled(b.scopeFingerprint) && filled(b.methodRevision);
const basisTuple=(b:RelianceBasis)=>[b.projectId,b.scopeFingerprint,b.methodRevision];
const sameBasis=(a:RelianceBasis,b:RelianceBasis)=>validBasis(a)&&validBasis(b)&&basisTuple(a).every((v,i)=>v===basisTuple(b)[i]);
const validPremise=(p:Premise)=>!!p && filled(p.id) && hash(p.revision);
const premiseTuple=(p:Premise)=>[p.id,p.revision];
const states:readonly RelianceState[]=["candidate_basis_current","requalification_required","unavailable"];

/** Digest binds the exact ordered plan; expected value must be independently
 * read from its authenticated owner, never computed from caller-provided input
 * at reliance time. A digest does not authenticate the owner or its observations. */
export function semanticReliancePlanDigest(plan:ReliancePlan):string|null {
  if(!plan||!validBasis(plan.basis)||plan.inventory!=="complete"||!Array.isArray(plan.nodes)||
      plan.nodes.length>MAX_NODES)return null;
  const ids=new Set<string>();
  let edges=0;
  const normalized:unknown[]=[];
  for(const node of plan.nodes){
    if(!validPremise(node)||ids.has(node.id))return null;
    ids.add(node.id);
    if(node.kind==="direct"){normalized.push(["direct",...premiseTuple(node)]);continue;}
    if(node.kind!=="derived"||!filled(node.ruleRevision)||!Array.isArray(node.alternatives)||
        node.alternatives.length<1||node.alternatives.length>MAX_ALTERNATIVES)return null;
    const alternatives:unknown[]=[];
    const seenSets=new Set<string>();
    for(const support of node.alternatives){
      if(!Array.isArray(support)||support.length<1||support.length>MAX_PREMISES)return null;
      const seen=new Set<string>();
      const entries:string[][]=[];
      for(const premise of support){
        if(!validPremise(premise)||seen.has(premise.id)||++edges>MAX_EDGES)return null;
        seen.add(premise.id);entries.push(premiseTuple(premise));
      }
      // IDs are exact code-unit identities, not locale-collated display labels.
      const setKey=JSON.stringify([...entries].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0));
      if(seenSets.has(setKey))return null;
      seenSets.add(setKey);alternatives.push(entries);
    }
    normalized.push(["derived",...premiseTuple(node),node.ruleRevision,alternatives]);
  }
  return createHash("sha256").update(JSON.stringify(["tesbo-semantic-reliance-v1",basisTuple(plan.basis),normalized]),"utf16le").digest("hex");
}

/** Evaluate necessary premises (AND) and alternate sufficient support sets (OR).
 * Direct observations must already be rechecked by the authorized native reader
 * against the independently authenticated direct candidate receipts. Unknown
 * dependencies remain unknown; changed revisions require requalification.
 * This does not approve any composition rule or establish independence. */
export function assessSemanticReliance(plan:ReliancePlan, trustedPlanDigest:unknown,
  observations:readonly DirectObservation[]):RelianceResult {
  const digest=semanticReliancePlanDigest(plan);
  if(digest===null)return {status:"unavailable",reason:"invalid_plan"};
  if(!hash(trustedPlanDigest)||trustedPlanDigest!==digest)return {status:"unavailable",reason:"receipt_unverified"};
  if(!Array.isArray(observations)||observations.length>MAX_NODES)return {status:"unavailable",reason:"invalid_observations"};
  const byId=new Map(plan.nodes.map(n=>[n.id,n]));
  const observed=new Map<string,DirectObservation>();
  for(const o of observations){
    if(!validPremise(o)||!sameBasis(o.basis,plan.basis)||!states.includes(o.state)||observed.has(o.id)||byId.get(o.id)?.kind!=="direct")
      return {status:"unavailable",reason:"invalid_observations"};
    observed.set(o.id,o);
  }
  type Evaluation = Pick<RelianceNodeAssessment, "state" | "alternatives" | "supportBasis"> & { depth: number };
  const memo=new Map<string,Evaluation>();
  const visiting=new Set<string>();
  let invalid=false;
  function evaluate(node:RelianceNode,depth:number):Evaluation{
    const cached=memo.get(node.id);
    if(depth>MAX_DEPTH||visiting.has(node.id)||(cached&&depth+cached.depth-1>MAX_DEPTH)){
      invalid=true;return {state:"unavailable",alternatives:[],supportBasis:[],depth:1};
    }
    if(cached)return cached;
    visiting.add(node.id);
    let state:RelianceState, alternatives:RelianceState[]=[],height=1;
    const supportBasis:RelianceSupportAssessment[]=[];
    if(node.kind==="direct"){
      const o=observed.get(node.id);
      state=!o?"unavailable":o.revision!==node.revision?"requalification_required":o.state;
    }else{
      for(const support of node.alternatives){
        const premises:ReliancePremiseAssessment[]=[];
        for(const p of support){
          const target=byId.get(p.id);
          // Echo only the authenticated plan's expected reference, not another revision or source.
          if(!target)premises.push({id:p.id,revision:p.revision,state:"unavailable",reason:"dependency_missing"});
          else if(target.revision!==p.revision)
            premises.push({id:p.id,revision:p.revision,state:"requalification_required",reason:"dependency_revision_changed"});
          else {
            const result=evaluate(target,depth+1);
            premises.push({id:p.id,revision:p.revision,state:result.state,reason:"dependency_evaluated"});
            height=Math.max(height,result.depth+1);
          }
        }
        const values=premises.map(p=>p.state);
        const supportState=values.includes("requalification_required")?"requalification_required":
          values.includes("unavailable")?"unavailable":"candidate_basis_current";
        alternatives.push(supportState);
        supportBasis.push({state:supportState,premises});
      }
      state=alternatives.includes("candidate_basis_current")?"candidate_basis_current":
        alternatives.includes("unavailable")?"unavailable":"requalification_required";
    }
    visiting.delete(node.id);
    const result={state,alternatives,supportBasis,depth:height};memo.set(node.id,result);return result;
  }
  // Project a bounded, flat explanation. Recursive paths are represented by
  // exact node references, avoiding exponential path materialization.
  const nodes=plan.nodes.map(n=>{const r=evaluate(n,1);return {id:n.id,revision:n.revision,state:r.state,
    alternatives:[...r.alternatives],supportBasis:r.supportBasis.map(s=>({state:s.state,premises:s.premises.map(p=>({...p}))}))};});
  if(invalid)return {status:"unavailable",reason:"cycle_or_depth_limit"};
  return {status:"evaluated",nodes,authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"};
}


/** Exact historical candidate objects supplied by the authorized receipt owner.
 * The trusted plan binds each direct node revision to its candidate digest.
 * Missing receipts remain unknown; caller-supplied observation states are not accepted. */
export type CandidateRelianceReceipt = { nodeId: string; candidate: SemanticReview };
export type CandidateRelianceResult = Extract<RelianceResult, { status: "unavailable" }> |
  (Extract<RelianceResult, { status: "evaluated" }> & {
    directBasis: Array<Premise & (SemanticPairBasisDiagnostic | { state: "unavailable"; reason: "receipt_missing" })>;
  });

/** Internal composition of the existing candidate recheck and reliance evaluator.
 * The caller MUST independently authenticate the plan digest, historical receipts,
 * and current coherent source view, including current authority. This helper is
 * not a reader, rule-admission mechanism, persistence or permission boundary.
 * The strict whole-view capture check remains in force: a changed capture is
 * not assumed irrelevant, even if selected quotations are unchanged.
 * Return only the reliance result; never return source text or historical claims. */
export function assessSemanticRelianceFromCandidates(plan: ReliancePlan, trustedPlanDigest: unknown,
  view: SemanticSourceView, receipts: readonly CandidateRelianceReceipt[]): CandidateRelianceResult {
  const digest=semanticReliancePlanDigest(plan);
  if(digest===null)return {status:"unavailable",reason:"invalid_plan"};
  if(!hash(trustedPlanDigest)||trustedPlanDigest!==digest)return {status:"unavailable",reason:"receipt_unverified"};
  if(!view||!sameBasis(view.basis,plan.basis)||
      reviewSemanticClaims(view,view.basis,[]).status!=="evaluated"||
      !Array.isArray(receipts)||receipts.length>MAX_NODES)
    return {status:"unavailable",reason:"invalid_observations"};
  const direct=new Map(plan.nodes.filter(n=>n.kind==="direct").map(n=>[n.id,n]));
  // Aliases of the same exact candidate must not become distinct direct nodes.
  const directRevisions=new Set([...direct.values()].map(n=>n.revision));
  if(directRevisions.size!==direct.size)
    return {status:"unavailable",reason:"invalid_plan"};
  const seen=new Set<string>();
  const observations:DirectObservation[]=[];
  const diagnostics=new Map<string,SemanticPairBasisDiagnostic>();
  const nominations=new Set<string>();
  for(const receipt of receipts){
    const node=receipt&&direct.get(receipt.nodeId);
    if(!node||seen.has(node.id)||!receipt.candidate||receipt.candidate.status!=="candidate_only"||
        !sameBasis(receipt.candidate.basis,plan.basis)||
        semanticCandidateDigest(receipt.candidate)!==node.revision)
      return {status:"unavailable",reason:"invalid_observations"};
    const reversedDigest=semanticCandidateDigest({...receipt.candidate,
      sources:[receipt.candidate.sources[1],receipt.candidate.sources[0]],
      claims:[receipt.candidate.claims[1],receipt.candidate.claims[0]]});
    if(reversedDigest===null)return {status:"unavailable",reason:"invalid_observations"};
    // A verified receipt exposes both exact orientations of its nomination.
    // Check the entire authenticated plan, including direct nodes whose receipts
    // are unavailable. A missing receipt cannot conceal a known structural alias.
    // Ordered receipt identity is unchanged; this is not semantic equivalence.
    if(reversedDigest!==node.revision&&directRevisions.has(reversedDigest))
      return {status:"unavailable",reason:"invalid_plan"};
    // Distinct historical receipt revisions can describe the same structural
    // nomination with edited rationale/counterexample. Where both receipts are
    // available, do not allow that edit to create independent plan support.
    const nomination=semanticCandidateNominationKey(receipt.candidate);
    if(nomination===null)return {status:"unavailable",reason:"invalid_observations"};
    if(nominations.has(nomination))return {status:"unavailable",reason:"invalid_plan"};
    nominations.add(nomination);
    seen.add(node.id);
    const diagnostic=diagnoseSemanticPairReliance(view,receipt.candidate,node.revision);
    diagnostics.set(node.id,diagnostic);
    observations.push({id:node.id,revision:node.revision,basis:plan.basis,state:diagnostic.state});
  }
  const result=assessSemanticReliance(plan,trustedPlanDigest,observations);
  if(result.status!=="evaluated")return result;
  return {...result,directBasis:[...direct.values()].map(n=>({id:n.id,revision:n.revision,
    ...(diagnostics.get(n.id)??{state:"unavailable" as const,reason:"receipt_missing" as const})}))};
}
