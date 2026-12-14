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
/** An independently read, exact rule-application disposition. This is not
 * a rule registry or evidence of rule admissibility by itself. The native
 * owner must have checked the typed endpoints, direction, guards, scope and
 * authority for this precise derivation in the current capture. Never build
 * these observations from the submitted plan or its digest. */
export type RuleAdmissionObservation = {
  nodeId: string; nodeRevision: string; planDigest: string; basis: RelianceBasis;
  observedRuleRevision: string | null; state: "admitted" | "revoked" | "unavailable";
};
export type RuleAdmissionRead = {
  captureRevision: string; observations: readonly RuleAdmissionObservation[];
};
export type RuleBasisAssessment = {
  ruleRevision: string; state: RelianceState;
  reason: "rule_admission_missing" | "rule_admission_unavailable" | "rule_revision_changed" |
    "rule_admission_revoked" | "rule_admission_current";
};
export type DirectObservation = Premise & { basis: RelianceBasis; state: RelianceState };
export type ReliancePremiseAssessment = Premise & { state: RelianceState;
  reason: "dependency_missing" | "dependency_revision_changed" | "dependency_evaluated" };
export type RelianceSupportAssessment = { state: RelianceState; premises: ReliancePremiseAssessment[] };
export type RelianceNodeAssessment = Premise & { state: RelianceState; alternatives: RelianceState[];
  /** Exact support references in plan order; related premises are not independently sufficient evidence. */
  supportBasis: RelianceSupportAssessment[];
  /** Present only for derived nodes; premise support is conditional on this independent gate. */
  ruleBasis?: RuleBasisAssessment };
/** Flat diagnostic over the evaluated plan only. Current affected ancestry is
 * not a failed conclusion: an admitted alternative may still support it. */
export type RelianceFrontierCause =
  | { kind: "direct_observation"; state: RelianceState }
  | { kind: "rule_admission"; basis: RuleBasisAssessment }
  | { kind: "dependency_missing" | "dependency_revision_changed" | "affected_dependency";
      alternativeIndex: number; premise: Premise; state: RelianceState };
export type RelianceDependencyFrontier = {
  scope: "evaluated_plan_only";
  externalConsumerCompleteness: "unknown";
  affected: Array<Premise & { state: RelianceState; causes: RelianceFrontierCause[] }>;
  currentWithoutKnownIssueCount: number;
};
export type RelianceResult = { status: "unavailable"; reason: "invalid_plan" | "receipt_unverified" | "invalid_observations" | "invalid_rule_observations" | "cycle_or_depth_limit" }
  | { status: "evaluated"; nodes: RelianceNodeAssessment[]; dependencyFrontier: RelianceDependencyFrontier;
      authorityAssertion: "none"; coverageAssertion: "none"; executionAssertion: "none" };

export const MAX_SEMANTIC_RELIANCE_NODES=100;
const MAX_NODES=MAX_SEMANTIC_RELIANCE_NODES, MAX_ALTERNATIVES=8, MAX_PREMISES=8, MAX_EDGES=512, MAX_DEPTH=16;
const filled=(v:unknown):v is string=>typeof v==="string" && v.length>0 && v.length<=512 && v.trim()===v;
const hash=(v:unknown):v is string=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const validBasis=(b:RelianceBasis)=>!!b && filled(b.projectId) && filled(b.scopeFingerprint) && filled(b.methodRevision);
const basisTuple=(b:RelianceBasis)=>[b.projectId,b.scopeFingerprint,b.methodRevision];
const sameBasis=(a:RelianceBasis,b:RelianceBasis)=>validBasis(a)&&validBasis(b)&&basisTuple(a).every((v,i)=>v===basisTuple(b)[i]);
const validPremise=(p:Premise)=>!!p && filled(p.id) && hash(p.revision);
const premiseTuple=(p:Premise)=>[p.id,p.revision];
// The v1 receipt binds only its supported semantic fields. Unknown fields
// (including proposed counterevidence or rule metadata) must not be silently
// discarded and then qualified under an unchanged digest.
const exactFields=(value:unknown, fields:readonly string[]):boolean=>!!value&&typeof value==="object"&&!Array.isArray(value)&&
  Object.keys(value).length===fields.length&&fields.every(field=>Object.prototype.hasOwnProperty.call(value,field));
const validPlanBasis=(b:RelianceBasis):boolean=>validBasis(b)&&
  (exactFields(b,["projectId","scopeFingerprint","methodRevision"])||
    // Existing native callers pass a full SemanticBasis. Its capture revision
    // is separately rechecked through candidate receipts and rule reads.
    (exactFields(b,["projectId","scopeFingerprint","methodRevision","revision"])&&filled((b as RelianceBasis & {revision:unknown}).revision)));
const states:readonly RelianceState[]=["candidate_basis_current","requalification_required","unavailable"];

/** Digest binds the exact ordered plan; expected value must be independently
 * read from its authenticated owner, never computed from caller-provided input
 * at reliance time. A digest does not authenticate the owner or its observations. */
export function semanticReliancePlanDigest(plan:ReliancePlan):string|null {
  if(!exactFields(plan,["basis","inventory","nodes"])||!validPlanBasis(plan.basis)||plan.inventory!=="complete"||!Array.isArray(plan.nodes)||
      plan.nodes.length>MAX_NODES)return null;
  const ids=new Set<string>();
  let edges=0;
  const normalized:unknown[]=[];
  for(const node of plan.nodes){
    if(!validPremise(node)||ids.has(node.id))return null;
    ids.add(node.id);
    if(node.kind==="direct"){
      if(!exactFields(node,["kind","id","revision"]))return null;
      normalized.push(["direct",...premiseTuple(node)]);continue;
    }
    if(node.kind!=="derived"||!exactFields(node,["kind","id","revision","ruleRevision","alternatives"])||!filled(node.ruleRevision)||!Array.isArray(node.alternatives)||
        node.alternatives.length<1||node.alternatives.length>MAX_ALTERNATIVES)return null;
    const alternatives:unknown[]=[];
    const seenSets=new Set<string>();
    for(const support of node.alternatives){
      if(!Array.isArray(support)||support.length<1||support.length>MAX_PREMISES)return null;
      const seen=new Set<string>();
      const entries:string[][]=[];
      for(const premise of support){
        if(!validPremise(premise)||!exactFields(premise,["id","revision"])||seen.has(premise.id)||++edges>MAX_EDGES)return null;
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

/** Called only with the evaluator's own cycle/depth-checked result, not with
 * externally supplied status objects. Trace exact evaluated edges, including
 * current intermediate nodes with affected ancestry. Missing/stale references
 * are local causes, never edges to a different revision. Each edge is visited
 * once; no path expansion or claim of external consumer coverage. */
function projectRelianceDependencyFrontier(nodes: RelianceNodeAssessment[]): RelianceDependencyFrontier {
  const affected = new Set<string>();
  const reverse = new Map<string,string[]>();
  const queue:string[]=[];
  function mark(id:string) {
    if(!affected.has(id)){affected.add(id);queue.push(id);}
  }
  for(const node of nodes){
    if(node.state!=="candidate_basis_current" ||
      node.supportBasis.some(s=>s.premises.some(p=>p.reason!=="dependency_evaluated")))mark(node.id);
    for(const support of node.supportBasis){
      for(const premise of support.premises){
        if(premise.reason!=="dependency_evaluated")continue;
        const consumers=reverse.get(premise.id)??[];
        consumers.push(node.id);reverse.set(premise.id,consumers);
      }
    }
  }
  for(let i=0;i<queue.length;i++){
    for(const consumer of reverse.get(queue[i])??[])mark(consumer);
  }
  return {scope:"evaluated_plan_only",externalConsumerCompleteness:"unknown",
    affected:nodes.filter(node=>affected.has(node.id)).map(node=>{
      const causes:RelianceFrontierCause[]=[];
      if(!node.ruleBasis && node.state!=="candidate_basis_current")
        causes.push({kind:"direct_observation",state:node.state});
      if(node.ruleBasis && node.ruleBasis.state!=="candidate_basis_current")
        causes.push({kind:"rule_admission",basis:{...node.ruleBasis}});
      node.supportBasis.forEach((support,alternativeIndex)=>{
        for(const p of support.premises){
          if(p.reason==="dependency_evaluated" && !affected.has(p.id))continue;
          causes.push({kind:p.reason==="dependency_evaluated"?"affected_dependency":p.reason,
            alternativeIndex,premise:{id:p.id,revision:p.revision},state:p.state});
        }
      });
      return {id:node.id,revision:node.revision,state:node.state,causes};
    }),currentWithoutKnownIssueCount:nodes.length-affected.size};
}

/** Evaluate necessary premises (AND) and alternate sufficient support sets (OR).
 * Direct observations must already be rechecked by the authorized native reader
 * against the independently authenticated direct candidate receipts. Unknown
 * dependencies remain unknown; changed revisions require requalification.
 * A rule read is independently supplied; absent admission stays unavailable.
 * This does not approve any composition rule or establish independence. */
export function assessSemanticReliance(plan:ReliancePlan, trustedPlanDigest:unknown,
  observations:readonly DirectObservation[], ruleRead?:RuleAdmissionRead):RelianceResult {
  const digest=semanticReliancePlanDigest(plan);
  if(digest===null)return {status:"unavailable",reason:"invalid_plan"};
  if(!hash(trustedPlanDigest)||trustedPlanDigest!==digest)return {status:"unavailable",reason:"receipt_unverified"};
  if(!Array.isArray(observations)||observations.length>MAX_NODES)return {status:"unavailable",reason:"invalid_observations"};
  const byId=new Map(plan.nodes.map(n=>[n.id,n]));
  const observed=new Map<string,DirectObservation>();
  for(const o of observations){
    if(!validPremise(o)||!exactFields(o,["id","revision","basis","state"])||!validPlanBasis(o.basis)||
        !sameBasis(o.basis,plan.basis)||!states.includes(o.state)||observed.has(o.id)||byId.get(o.id)?.kind!=="direct")
      return {status:"unavailable",reason:"invalid_observations"};
    observed.set(o.id,o);
  }
  // A plan's pinned ruleRevision is a dependency, not proof of its admission.
  // Missing native rule read leaves derived reliance unavailable, even when
  // all premises are current. Keep direct and unrelated evaluations intact.
  const rules=new Map<string,RuleAdmissionObservation>();
  if(ruleRead!==undefined){
    if(!exactFields(ruleRead,["captureRevision","observations"])||!filled(ruleRead.captureRevision)||!Array.isArray(ruleRead.observations)||
        ruleRead.observations.length>MAX_NODES)
      return {status:"unavailable",reason:"invalid_rule_observations"};
    for(const observation of ruleRead.observations){
      const node=observation&&byId.get(observation.nodeId);
      if(!node||node.kind!=="derived"||rules.has(node.id)||
          !exactFields(observation,["nodeId","nodeRevision","planDigest","basis","observedRuleRevision","state"])||
          observation.nodeRevision!==node.revision||observation.planDigest!==digest||
          !validPlanBasis(observation.basis)||!sameBasis(observation.basis,plan.basis)||
          // An explicit nested capture pin must agree with the enclosing current read.
          ("revision" in observation.basis && (observation.basis as RelianceBasis & {revision:string}).revision!==ruleRead.captureRevision)||
          !["admitted","revoked","unavailable"].includes(observation.state)||
          (observation.state==="unavailable"?observation.observedRuleRevision!==null:!filled(observation.observedRuleRevision)))
        return {status:"unavailable",reason:"invalid_rule_observations"};
      rules.set(node.id,observation);
    }
  }
  // Explicit direct observations and the separately read rule dispositions must
  // describe one coherent current capture. Scope-only legacy witnesses do not
  // authenticate capture identity; the historical plan pin is not this fence.
  let directCapture=ruleRead?.captureRevision;
  for(const observation of observed.values()){
    if(!("revision" in observation.basis))continue;
    const revision=(observation.basis as RelianceBasis & {revision:string}).revision;
    if(directCapture!==undefined&&directCapture!==revision)
      return {status:"unavailable",reason:"invalid_observations"};
    directCapture=revision;
  }
  function ruleBasis(node:Extract<RelianceNode,{kind:"derived"}>):RuleBasisAssessment {
    const rule=rules.get(node.id);
    const ruleRevision=node.ruleRevision;
    if(!rule)return {ruleRevision,state:"unavailable",reason:"rule_admission_missing"};
    if(rule.state==="unavailable")return {ruleRevision,state:"unavailable",reason:"rule_admission_unavailable"};
    if(rule.observedRuleRevision!==ruleRevision)return {ruleRevision,state:"requalification_required",reason:"rule_revision_changed"};
    if(rule.state==="revoked")return {ruleRevision,state:"requalification_required",reason:"rule_admission_revoked"};
    return {ruleRevision,state:"candidate_basis_current",reason:"rule_admission_current"};
  }
  type Evaluation = Pick<RelianceNodeAssessment, "state" | "alternatives" | "supportBasis" | "ruleBasis"> & { depth: number };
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
    let admission:RuleBasisAssessment|undefined;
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
      const premiseState=alternatives.includes("candidate_basis_current")?"candidate_basis_current":
        alternatives.includes("unavailable")?"unavailable":"requalification_required";
      admission=ruleBasis(node);
      // Every support alternative depends on the exact admitted rule. A
      // known failure dominates an unknown necessary condition; otherwise
      // uncertainty cannot be promoted to current by an alternate premise.
      state=premiseState==="requalification_required"||admission.state==="requalification_required"?"requalification_required":
        premiseState==="unavailable"||admission.state==="unavailable"?"unavailable":"candidate_basis_current";
    }
    visiting.delete(node.id);
    const result={state,alternatives,supportBasis,depth:height,...(admission?{ruleBasis:admission}:{})};memo.set(node.id,result);return result;
  }
  // Project a bounded, flat explanation. Recursive paths are represented by
  // exact node references, avoiding exponential path materialization.
  const nodes=plan.nodes.map(n=>{const r=evaluate(n,1);return {id:n.id,revision:n.revision,state:r.state,
    alternatives:[...r.alternatives],supportBasis:r.supportBasis.map(s=>({state:s.state,premises:s.premises.map(p=>({...p}))})),
    ...(r.ruleBasis?{ruleBasis:{...r.ruleBasis}}:{})};});
  if(invalid)return {status:"unavailable",reason:"cycle_or_depth_limit"};
  return {status:"evaluated",nodes,dependencyFrontier:projectRelianceDependencyFrontier(nodes),authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"};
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
  view: SemanticSourceView, receipts: readonly CandidateRelianceReceipt[], ruleRead?:RuleAdmissionRead): CandidateRelianceResult {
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
    if(!exactFields(receipt,["nodeId","candidate"]))
      return {status:"unavailable",reason:"invalid_observations"};
    const node=direct.get(receipt.nodeId);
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
    observations.push({id:node.id,revision:node.revision,basis:view.basis,state:diagnostic.state});
  }
  // A separately authenticated rule read is usable only for this exact current
  // capture, not a historical or subsequently changed source view.
  if(ruleRead!==undefined&&(!ruleRead||ruleRead.captureRevision!==view.basis.revision))
    return {status:"unavailable",reason:"invalid_rule_observations"};
  const result=assessSemanticReliance(plan,trustedPlanDigest,observations,ruleRead);
  if(result.status!=="evaluated")return result;
  return {...result,directBasis:[...direct.values()].map(n=>({id:n.id,revision:n.revision,
    ...(diagnostics.get(n.id)??{state:"unavailable" as const,reason:"receipt_missing" as const})}))};
}
