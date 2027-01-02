import { strict as assert } from "node:assert";
import { reviewSemanticPair, semanticCandidateDigest, type SemanticCandidate, type SemanticSource, type SemanticSourceView, type SemanticClaim } from "./qa-semantic-candidate";
import { assessSemanticRelianceFromCandidates, type CandidateRelianceReceipt, assessSemanticReliance, semanticReliancePlanDigest, type ReliancePlan, type RelianceNode, type DirectObservation, type RelianceState, type RuleAdmissionRead } from "./qa-semantic-reliance";

const basis={projectId:"project-a",scopeFingerprint:"authorized-selection",methodRevision:"method-v1"};
const direct=(id:string,rev="a"):RelianceNode=>({kind:"direct",id,revision:rev.repeat(64)});
const a=direct("a"),b=direct("b","b"),c=direct("c","c");
const ref=(n:RelianceNode)=>({id:n.id,revision:n.revision});
const derived=(id:string,alternatives:readonly (readonly {id:string;revision:string}[])[]):RelianceNode=>({kind:"derived",id,revision:"d".repeat(64),ruleRevision:"rule-v1",alternatives});
const plan=(nodes:readonly RelianceNode[]):ReliancePlan=>({basis,inventory:"complete",nodes});
const obs=(n:RelianceNode,state:RelianceState="candidate_basis_current"):DirectObservation=>({...ref(n),basis,state});
// Synthetic admitted-rule witness for conditional circuit tests ONLY. No
// native receipt owner is inferred from computing these fixture values.
const admittedRules=(p:ReliancePlan,captureRevision="synthetic-capture"):RuleAdmissionRead=>({
  captureRevision,observations:p.nodes.filter((n):n is Extract<RelianceNode,{kind:"derived"}>=>n?.kind==="derived")
    .map(n=>({nodeId:n.id,nodeRevision:n.revision,planDigest:semanticReliancePlanDigest(p)!,basis:p.basis,
      observedRuleRevision:n.ruleRevision,state:"admitted"}))
});
const run=(p:ReliancePlan,observations:readonly DirectObservation[])=>assessSemanticReliance(p,semanticReliancePlanDigest(p),observations,admittedRules(p));
function status(result:ReturnType<typeof run>,id:string){
  if(result.status!=="evaluated")throw Error("not evaluated");
  return result.nodes.find(n=>n.id===id)?.state;
}

describe("bounded semantic reliance, not semantic truth",()=>{
  it("propagates a stale necessary premise through dependent claims while preserving unrelated current claims",()=>{
    const d=derived("d",[[ref(a),ref(b)]]),e=derived("e",[[ref(d)]]);
    const result=run(plan([a,b,c,d,e]),[obs(a),obs(b,"requalification_required"),obs(c)]);
    assert.equal(status(result,"d"),"requalification_required");
    assert.equal(status(result,"e"),"requalification_required");
    assert.equal(status(result,"c"),"candidate_basis_current");
    if(result.status!=="evaluated")throw Error("missing result");
    assert.equal(result.authorityAssertion,"none");assert.equal(result.coverageAssertion,"none");assert.equal(result.executionAssertion,"none");
  });
  it("retains alternate support without treating it as independent corroboration",()=>{
    const d=derived("d",[[ref(a),ref(b)],[ref(c)]]);
    const result=run(plan([a,b,c,d]),[obs(a),obs(b,"requalification_required"),obs(c)]);
    assert.equal(status(result,"d"),"candidate_basis_current");
    if(result.status!=="evaluated")throw Error("missing result");
    assert.deepEqual(result.nodes.find(n=>n.id==="d")?.alternatives,["requalification_required","candidate_basis_current"]);
    assert.equal(status(run(plan([a,b,c,d]),[obs(a),obs(b,"requalification_required")]),"d"),"unavailable");
  });
  it("distinguishes an unresolved missing premise from a known changed revision",()=>{
    const d=derived("d",[[ref(a),ref(b)]]);
    assert.equal(status(run(plan([a,d]),[obs(a)]),"d"),"unavailable");
    assert.equal(status(run(plan([a,b,d]),[obs(a),{...obs(b),revision:"e".repeat(64)}]),"d"),"requalification_required");
    const changed=derived("changed",[[{id:a.id,revision:"e".repeat(64)}]]);
    assert.equal(status(run(plan([a,changed]),[obs(a)]),"changed"),"requalification_required");
  });
  it("rejects circular support even when another alternative would otherwise be current",()=>{
    const d=derived("d",[[{id:"e",revision:"d".repeat(64)}],[ref(a)]]),e=derived("e",[[ref(d)]]);
    assert.deepEqual(run(plan([a,d,e]),[obs(a)]),{status:"unavailable",reason:"cycle_or_depth_limit"});
    const self=derived("self",[[{id:"self",revision:"d".repeat(64)}]]);
    assert.deepEqual(run(plan([self]),[]),{status:"unavailable",reason:"cycle_or_depth_limit"});
  });
  it("enforces the depth bound independently of memoization order",()=>{
    const chain:RelianceNode[]=[a];
    for(let i=1;i<=16;i++)chain.push(derived("d"+i,[[ref(chain[i-1])]]));
    for(const nodes of [chain,[...chain].reverse()])assert.deepEqual(run(plan(nodes),[obs(a)]),{status:"unavailable",reason:"cycle_or_depth_limit"});
    assert.equal(status(run(plan(chain.slice(0,16)),[obs(a)]),"d15"),"candidate_basis_current");
  });
  it("rejects incomplete, duplicate, malformed and oversized plans without a clean verdict",()=>{
    const repeated=derived("dup",[[ref(a),ref(a)]]);
    const duplicateSets=derived("dup",[[ref(a),ref(b)],[ref(b),ref(a)]]);
    const sparse=new Array(1) as RelianceNode[];
    for(const p of [{...plan([a]),inventory:"partial" as const},plan([a,a]),plan([a,repeated]),plan([a,b,duplicateSets]),plan(sparse),
      plan(Array.from({length:101},(_,i)=>direct("n"+i)))])assert.deepEqual(run(p,[]),{status:"unavailable",reason:"invalid_plan"});
  });
  it("requires independently bound plan identity and scoped, unique direct observations",()=>{
    const p=plan([a,derived("d",[[ref(a)]])]),digest=semanticReliancePlanDigest(p);
    assert.deepEqual(assessSemanticReliance(p,undefined,[obs(a)]),{status:"unavailable",reason:"receipt_unverified"});
    assert.deepEqual(assessSemanticReliance(plan([a,derived("d",[[ref(b)]])]),digest,[obs(a)]),{status:"unavailable",reason:"receipt_unverified"});
    for(const observations of [[obs(a),obs(a)],[{...obs(a),basis:{...basis,projectId:"foreign"}}],[obs(b)],[obs(p.nodes[1])]])
      assert.deepEqual(assessSemanticReliance(p,digest,observations),{status:"unavailable",reason:"invalid_observations"});
  });
});

describe("exact premise identity in alternative support sets",()=>{
  it("rejects reordered duplicate sets containing distinct Unicode IDs that collate equally",()=>{
    const x=direct("\u00e9"),y=direct("e\u0301","b");
    assert.notEqual(x.id,y.id);
    for(const sets of [[[ref(x),ref(y)],[ref(y),ref(x)]],
      [[ref(x),ref(y),ref(c)],[ref(c),ref(y),ref(x)]]]){
      const p=plan([x,y,c,derived("duplicate",sets)]);
      assert.equal(semanticReliancePlanDigest(p),null);
      assert.deepEqual(run(p,[obs(x),obs(y),obs(c)]),{status:"unavailable",reason:"invalid_plan"});
    }
  });
  it("preserves distinct exact IDs, different alternative sets and ordered plan receipt identity",()=>{
    const x=direct("\u00e9"),y=direct("e\u0301","b");
    const p=plan([x,y,derived("d",[[ref(x)],[ref(y)]])]);
    const digest=semanticReliancePlanDigest(p);
    assert.notEqual(digest,null);
    assert.equal(status(run(p,[obs(x),obs(y,"requalification_required")]),"d"),"candidate_basis_current");
    const reordered=plan([x,y,derived("d",[[ref(y)],[ref(x)]])]);
    assert.notEqual(semanticReliancePlanDigest(reordered),digest);
    assert.deepEqual(assessSemanticReliance(reordered,digest,[obs(x),obs(y)]),{status:"unavailable",reason:"receipt_unverified"});
  });
});


describe("candidate receipt to derived reliance composition",()=>{
  const sourceA:SemanticSource={id:"policy",version:"v1",projectId:basis.projectId,kind:"policy",originId:"origin-a",text:"An operator must submit a report."};
  const sourceB:SemanticSource={...sourceA,id:"manual",kind:"user_manual",originId:"origin-b",text:"An operator submits a report."};
  const sourceC:SemanticSource={...sourceA,id:"requirement",kind:"requirement",originId:"origin-c",text:"An operator must submit a report."};
  const makeView=(revision:string,sources:SemanticSource[]=[sourceA,sourceB,sourceC]):SemanticSourceView=>
    ({basis:{...basis,revision},inventory:"complete",sources});
  const claim=(s:SemanticSource):SemanticClaim=>({sourceId:s.id,version:s.version,start:0,end:s.text.length,quote:s.text,
    actor:"operator",action:"submit",target:"report",condition:"ordinary",effect:"required",
    rationale:"Proposed same action",counterexample:"A different actor may apply"});
  function candidate(v:SemanticSourceView,left:SemanticSource,right:SemanticSource):SemanticCandidate {
    const result=reviewSemanticPair(v,v.basis,claim(left),claim(right));
    if(result.status!=="candidate_only")throw Error("fixture did not nominate a candidate");
    return result;
  }
  const bind=(id:string,c:SemanticCandidate):RelianceNode=>({id,kind:"direct",revision:semanticCandidateDigest(c)!});
  const old=makeView("capture-old"),current=makeView("capture-current");
  const oldPair=candidate(old,sourceA,sourceB),freshPair=candidate(current,sourceA,sourceC);
  const x=bind("x",oldPair),y=bind("y",freshPair);
  const rr=(n:RelianceNode,c:SemanticCandidate):CandidateRelianceReceipt=>({nodeId:n.id,candidate:c});
  const evaluate=(p:ReliancePlan,v:SemanticSourceView,receipts:CandidateRelianceReceipt[])=>
    assessSemanticRelianceFromCandidates(p,semanticReliancePlanDigest(p),v,receipts,admittedRules(p,v.basis.revision));

  it("uses exact rechecks to propagate stale support while retaining an independently supplied current alternative",()=>{
    const d=derived("d",[[ref(x)]]),e=derived("e",[[ref(d)],[ref(y)]]);
    const p=plan([x,y,d,e]);
    const result=evaluate(p,current,[rr(x,oldPair),rr(y,freshPair)]);
    assert.equal(status(result,"x"),"requalification_required");
    assert.equal(status(result,"d"),"requalification_required");
    assert.equal(status(result,"y"),"candidate_basis_current");
    assert.equal(status(result,"e"),"candidate_basis_current");
    if(result.status!=="evaluated")throw Error("missing result");
    assert.deepEqual(result.nodes.find(n=>n.id==="e")?.alternatives,["requalification_required","candidate_basis_current"]);
    assert.equal(result.coverageAssertion,"none");assert.equal(result.authorityAssertion,"none");assert.equal(result.executionAssertion,"none");
    assert.equal(JSON.stringify(result).includes(sourceA.text),false);
  });
  it("does not allow a missing receipt or missing source to become current support",()=>{
    const d=derived("d",[[ref(y)]]);
    const p=plan([y,d]);
    for(const result of [evaluate(p,current,[]),evaluate(p,makeView("capture-current",[sourceA]),[rr(y,freshPair)])]){
      assert.equal(status(result,"y"),"unavailable");assert.equal(status(result,"d"),"unavailable");
    }
  });
  it("refuses rule observations bound to a different capture, even with an otherwise matching plan",()=>{
    const p=plan([y,derived("d",[[ref(y)]])]),digest=semanticReliancePlanDigest(p);
    assert.deepEqual(assessSemanticRelianceFromCandidates(p,digest,current,[rr(y,freshPair)],admittedRules(p,old.basis.revision)),
      {status:"unavailable",reason:"invalid_rule_observations"});
    const absent=assessSemanticRelianceFromCandidates(p,digest,current,[rr(y,freshPair)]);
    assert.equal(status(absent,y.id),"candidate_basis_current");
    assert.equal(status(absent,"d"),"unavailable");
  });
  it("rejects a historical nested rule pin in an otherwise current read without rewriting historical plan identity",()=>{
    const p={...plan([y,derived("d",[[ref(y)]])]),basis:{...basis,revision:old.basis.revision}};
    const digest=semanticReliancePlanDigest(p);
    const stale=admittedRules(p,current.basis.revision);
    assert.deepEqual(assessSemanticRelianceFromCandidates(p,digest,current,[rr(y,freshPair)],stale),
      {status:"unavailable",reason:"invalid_rule_observations"});
    const currentRead={...stale,observations:stale.observations.map(o=>({...o,basis:{...basis,revision:current.basis.revision}}))};
    const result=assessSemanticRelianceFromCandidates(p,digest,current,[rr(y,freshPair)],currentRead);
    assert.equal(status(result,"d"),"candidate_basis_current");
    assert.equal(p.basis.revision,old.basis.revision);
    assert.equal(semanticReliancePlanDigest(p),digest);
  });
  it("requires exact receipt interpretation and plan identity before evaluating any dependent result",()=>{
    const p=plan([x,y,derived("d",[[ref(y)]])]);
    const digest=semanticReliancePlanDigest(p);
    const tampered={...freshPair,claims:freshPair.claims.map(c=>({...c,actor:"administrator"})) as unknown as SemanticCandidate["claims"]};
    for(const receipts of [[rr(y,tampered)],[rr(x,freshPair)],[rr(y,freshPair),rr(y,freshPair)],
      [{nodeId:"d",candidate:freshPair}],[{nodeId:"foreign",candidate:freshPair}]]){
      assert.deepEqual(evaluate(p,current,receipts),{status:"unavailable",reason:"invalid_observations"});
    }
    assert.deepEqual(assessSemanticRelianceFromCandidates(p,"0".repeat(64),current,[rr(y,freshPair)]),
      {status:"unavailable",reason:"receipt_unverified"});
    assert.deepEqual(assessSemanticRelianceFromCandidates(plan([x]),digest,current,[rr(x,oldPair)]),
      {status:"unavailable",reason:"receipt_unverified"});
  });
  it("refuses unsupported receipt wrapper assertions without projecting away their meaning",()=>{
    const p=plan([x,y,derived("d",[[ref(y)]])]);
    const valid=rr(y,freshPair);
    const baseline=evaluate(p,current,[valid]);
    assert.equal(status(baseline,"y"),"candidate_basis_current");
    assert.deepEqual(evaluate(p,current,[{candidate:freshPair,nodeId:y.id}]),baseline);
    const invalid={status:"unavailable",reason:"invalid_observations"};
    for(const extra of [
      {counterevidence:[ref(x)]},{authority:"approved"},{sourceScope:{projectId:"foreign"}},
      {ruleAdmission:{state:"admitted"}},{receiptDigest:"a".repeat(64)},{candidateRevision:ref(y)}
    ]){
      const extended={...valid,...extra};
      assert.deepEqual(evaluate(p,current,[extended]),invalid);
      assert.deepEqual(evaluate(p,current,[rr(x,oldPair),extended]),invalid);
    }
    for(const malformed of [null,{}, {nodeId:y.id}, {candidate:freshPair}, [valid]]){
      assert.deepEqual(evaluate(p,current,[malformed as unknown as CandidateRelianceReceipt]),invalid);
    }
    const missing=evaluate(p,current,[]);
    assert.equal(status(missing,"y"),"unavailable");
    assert.deepEqual(evaluate(p,current,[valid]),baseline);
  });
  it("rejects aliases of an identical direct receipt rather than counting them as distinct nodes",()=>{
    const alias={...y,id:"alias"};
    const p=plan([y,alias,derived("d",[[ref(y)],[ref(alias)]])]);
    assert.deepEqual(evaluate(p,current,[rr(y,freshPair),rr(alias,freshPair)]),{status:"unavailable",reason:"invalid_plan"});
  });
  it("rejects exact reversed pair aliases without rewriting ordered historical receipt identity",()=>{
    const reversed=candidate(current,sourceC,sourceA);
    const alias=bind("reversed",reversed);
    assert.notEqual(alias.revision,y.revision);
    for(const supports of [[[ref(y),ref(alias)]],[[ref(y)],[ref(alias)]]]){
      const p=plan([y,alias,derived("d",supports)]);
      for(const receipts of [[rr(y,freshPair),rr(alias,reversed)],[rr(alias,reversed),rr(y,freshPair)],
        [rr(y,freshPair)],[rr(alias,reversed)]]){
        assert.deepEqual(evaluate(p,current,receipts),{status:"unavailable",reason:"invalid_plan"});
      }
    }
    assert.equal(status(evaluate(plan([alias]),current,[rr(alias,reversed)]),alias.id),"candidate_basis_current");
    // Without either receipt, the exact reversed relationship cannot be established.
    // This is unknown, not a clean plan or current support.
    const missing=evaluate(plan([y,alias,derived("d",[[ref(y)],[ref(alias)]])]),current,[]);
    assert.equal(status(missing,"d"),"unavailable");
    const distinct=evaluate(plan([y,x,derived("d",[[ref(y)],[ref(x)]])]),current,[rr(y,freshPair)]);
    assert.equal(status(distinct,"x"),"unavailable");
    assert.equal(status(distinct,"d"),"candidate_basis_current");
  });
  it("rejects repeated structural nominations with independently retained rationale revisions",()=>{
    for(const reverse of [false,true]){
      const original=reverse?candidate(current,sourceC,sourceA):freshPair;
      const edited:SemanticCandidate={...original,claims:[
        {...original.claims[0],rationale:"Revised explanation"},
        {...original.claims[1],counterexample:"Revised alternative explanation"}]};
      const alias=bind("edited",edited);
      assert.notEqual(alias.revision,y.revision);
      for(const supports of [[[ref(y),ref(alias)]],[[ref(y)],[ref(alias)]]]){
        const p=plan([y,alias,derived("d",supports)]);
        for(const receipts of [[rr(y,freshPair),rr(alias,edited)],[rr(alias,edited),rr(y,freshPair)]])
          assert.deepEqual(evaluate(p,current,receipts),{status:"unavailable",reason:"invalid_plan"});
      }
      assert.equal(status(evaluate(plan([alias]),current,[rr(alias,edited)]),alias.id),"candidate_basis_current");
    }
  });
  it("preserves distinct normalized conditions and capture revisions for the same exact source pair",()=>{
    const revised=reviewSemanticPair(current,current.basis,
      {...claim(sourceA),condition:"emergency"},{...claim(sourceC),condition:"emergency"});
    if(revised.status!=="candidate_only")throw Error("fixture did not nominate candidate");
    const historical=candidate(old,sourceA,sourceC);
    const other=bind("other-condition",revised), prior=bind("prior-capture",historical);
    const result=evaluate(plan([y,other,prior]),current,[rr(y,freshPair),rr(other,revised),rr(prior,historical)]);
    assert.equal(status(result,y.id),"candidate_basis_current");
    assert.equal(status(result,other.id),"candidate_basis_current");
    assert.equal(status(result,prior.id),"requalification_required");
  });
  it("retains distinct exact pairs and historical captures without asserting independence",()=>{
    const other=candidate(current,sourceB,sourceA),otherNode=bind("other",other);
    const p=plan([x,y,otherNode,derived("d",[[ref(y)],[ref(otherNode)]])]);
    const result=evaluate(p,current,[rr(x,oldPair),rr(y,freshPair),rr(otherNode,other)]);
    assert.equal(status(result,x.id),"requalification_required");
    assert.equal(status(result,y.id),"candidate_basis_current");
    assert.equal(status(result,otherNode.id),"candidate_basis_current");
    assert.equal(status(result,"d"),"candidate_basis_current");
    if(result.status!=="evaluated")throw Error("missing evaluation");
    assert.equal(result.authorityAssertion,"none");
  });
  it("refuses partial, malformed or foreign source views even without any direct receipt",()=>{
    const p=plan([y,derived("d",[[ref(y)]])]);
    for(const v of [{...current,inventory:"partial" as const},{...current,basis:{...current.basis,projectId:"foreign"}},
      {...current,basis:{...current.basis,scopeFingerprint:"different"}},{...current,basis:{...current.basis,methodRevision:"different"}},
      {...current,sources:[sourceA,{...sourceC,projectId:"foreign"}]},{...current,sources:[sourceA,sourceA]}]){
      assert.deepEqual(evaluate(p,v,[]),{status:"unavailable",reason:"invalid_observations"});
    }
  });
  it("does not silently refresh unchanged quotes on a later whole-view capture",()=>{
    const p=plan([x,derived("d",[[ref(x)]])]);
    const result=evaluate(p,current,[rr(x,oldPair)]);
    assert.equal(status(result,"x"),"requalification_required");assert.equal(status(result,"d"),"requalification_required");
    const same=evaluate(p,old,[rr(x,oldPair)]);
    assert.equal(status(same,"d"),"candidate_basis_current");
  });
  it("preserves exact full-source evidence even when cited text is unchanged",()=>{
    const p=plan([y,derived("d",[[ref(y)]])]);
    const v=makeView("capture-current",[sourceA,sourceB,{...sourceC,text:sourceC.text+" Exceptions apply."}]);
    assert.equal(status(evaluate(p,v,[rr(y,freshPair)]),"d"),"requalification_required");
  });
});


describe("dependency diagnostics without selective authority",()=>{
  const source=(id:string,text:string):SemanticSource=>({id,projectId:basis.projectId,kind:"policy",version:"v1",originId:id,text});
  const p=source("p","Submit report"),q=source("q","Submit report"),r=source("r","Other clause");
  const view=(revision:string,sources:SemanticSource[]):SemanticSourceView=>({basis:{...basis,revision},inventory:"complete",sources});
  const old=view("original",[p,q,r]);
  const claim=(s:SemanticSource):SemanticClaim=>({sourceId:s.id,version:s.version,start:0,end:s.text.length,quote:s.text,
    actor:"reviewer",action:"submit",target:"report",condition:"ordinary",effect:"required",
    rationale:"Proposed equivalent condition",counterexample:"Emergency exception"});
  const candidate=reviewSemanticPair(old,old.basis,claim(p),claim(q));
  if(candidate.status!=="candidate_only")throw Error("fixture did not nominate candidate");
  const n:RelianceNode={kind:"direct",id:"candidate",revision:semanticCandidateDigest(candidate)!};
  const d=derived("dependent",[[ref(n)]]);
  const input=plan([n,d]),digest=semanticReliancePlanDigest(input);
  const receipt={nodeId:n.id,candidate};
  const result=(v:SemanticSourceView,receipts:CandidateRelianceReceipt[]=[receipt])=>{
    const out=assessSemanticRelianceFromCandidates(input,digest,v,receipts,admittedRules(input,v.basis.revision));
    if(out.status!=="evaluated")throw Error("expected evaluation");
    return out;
  };
  it("distinguishes changes to necessary sources from a changed surrounding evidence frontier",()=>{
    const unrelated=result(view("different",[p,q,{...r,text:"Possible counterevidence"}]));
    assert.equal(status(unrelated,d.id),"requalification_required");
    assert.deepEqual(unrelated.directBasis,[{...ref(n),state:"requalification_required",reason:"broader_capture_changed"}]);
    for(const changed of [{...q,version:"v2"},{...q,text:"Submit report except in emergency"},{...q,originId:"changed-origin"}]){
      const out=result(view("different",[p,changed,r]));
      assert.equal(status(out,d.id),"requalification_required");
      assert.equal(out.directBasis[0].reason,"necessary_source_changed");
    }
    assert.equal(result(old).directBasis[0].reason,"exact_capture_current");
  });
  it("does not convert a missing source or missing receipt into a known changed source on a later capture",()=>{
    const missing=result(view("different",[p,r]));
    assert.equal(status(missing,d.id),"unavailable");
    assert.equal(missing.directBasis[0].reason,"necessary_source_unavailable");
    const noReceipt=result(old,[]);
    assert.equal(status(noReceipt,d.id),"unavailable");
    assert.equal(noReceipt.directBasis[0].reason,"receipt_missing");
    assert.equal(JSON.stringify(missing).includes(q.text),false);
  });
  it("cannot qualify an inconsistent historical source tuple even if its supplied digest matches",()=>{
    const inconsistent:SemanticCandidate={...candidate,sources:[candidate.sources[1],candidate.sources[0]]};
    const directNode:RelianceNode={...n,revision:semanticCandidateDigest(inconsistent)!};
    const otherPlan=plan([directNode,derived("dependent",[[ref(directNode)]])]);
    const out=assessSemanticRelianceFromCandidates(otherPlan,semanticReliancePlanDigest(otherPlan),old,
      [{nodeId:n.id,candidate:inconsistent}]);
    assert.equal(status(out,"dependent"),"unavailable");
    if(out.status!=="evaluated")throw Error("missing diagnostic");
    assert.equal(out.directBasis[0].reason,"inconsistent_candidate");
  });
});

describe("exact dependency explanations",()=>{
  it("retains every necessary premise even when a known stale premise dominates an unknown one",()=>{
    const absent={id:"absent",revision:"f".repeat(64)};
    const d=derived("d",[[ref(a),absent],[ref(c)]]);
    const e=derived("e",[[ref(d)]]);
    const out=run(plan([a,c,d,e]),[obs(a,"requalification_required"),obs(c)]);
    if(out.status!=="evaluated")throw Error("missing result");
    const item=(id:string)=>out.nodes.find(n=>n.id===id)!;
    assert.equal(item("d").state,"candidate_basis_current");
    assert.deepEqual(item("d").supportBasis,[
      {state:"requalification_required",premises:[
        {...ref(a),state:"requalification_required",reason:"dependency_evaluated"},
        {...absent,state:"unavailable",reason:"dependency_missing"}]},
      {state:"candidate_basis_current",premises:[{...ref(c),state:"candidate_basis_current",reason:"dependency_evaluated"}]}
    ]);
    assert.deepEqual(item("e").supportBasis,[{state:"candidate_basis_current",premises:[
      {...ref(d),state:"candidate_basis_current",reason:"dependency_evaluated"}]}]);
    assert.deepEqual(item("a").supportBasis,[]);
    assert.deepEqual(item("d").alternatives,item("d").supportBasis.map(s=>s.state));
  });
  it("distinguishes missing nodes, mismatched referenced revisions and unavailable evaluated dependencies",()=>{
    const stale={id:a.id,revision:"e".repeat(64)};
    const absent={id:"absent",revision:"f".repeat(64)};
    const d=derived("d",[[stale],[absent],[ref(b)]]);
    const out=run(plan([a,b,d]),[obs(a)]);
    if(out.status!=="evaluated")throw Error("missing result");
    const item=out.nodes.find(n=>n.id==="d")!;
    assert.equal(item.state,"unavailable");
    assert.deepEqual(item.supportBasis,[
      {state:"requalification_required",premises:[{...stale,state:"requalification_required",reason:"dependency_revision_changed"}]},
      {state:"unavailable",premises:[{...absent,state:"unavailable",reason:"dependency_missing"}]},
      {state:"unavailable",premises:[{...ref(b),state:"unavailable",reason:"dependency_evaluated"}]}
    ]);
  });
  it("keeps explanation size proportional to admitted edges instead of expanding every dependency path",()=>{
    const nodes:RelianceNode[]=[a,b];
    for(let i=0;i<14;i++){
      const previous=nodes.slice(-2);
      nodes.push(derived("x"+i,[[ref(previous[0])],[ref(previous[1])]]),
        derived("y"+i,[[ref(previous[0])],[ref(previous[1])]]));
    }
    const out=run(plan(nodes),[obs(a),obs(b)]);
    if(out.status!=="evaluated")throw Error("missing result");
    assert.equal(out.nodes.length,30);
    assert.equal(out.nodes.flatMap(n=>n.supportBasis).flatMap(s=>s.premises).length,56);
    assert.ok(out.nodes.every(n=>n.state==="candidate_basis_current"));
  });
  it("does not emit a partial explanation for an unverified plan or a cyclic plan",()=>{
    const p=plan([a,derived("d",[[ref(a)]])]);
    assert.deepEqual(assessSemanticReliance(p,"0".repeat(64),[obs(a)]),{status:"unavailable",reason:"receipt_unverified"});
    const cycle=derived("cycle",[[{id:"cycle",revision:"d".repeat(64)}],[ref(a)]]);
    assert.deepEqual(run(plan([a,cycle]),[obs(a)]),{status:"unavailable",reason:"cycle_or_depth_limit"});
  });
});

// Independent Boolean bounds oracle for this finite synthetic support circuit.
// Not independent human adjudication, rule admission or native truth evidence.
describe("reliance differential controls",()=>{
  it("matches from-scratch Boolean bounds for shared and alternative support across missing and changed roots",()=>{
    const d=derived("d",[[ref(a),ref(b)],[ref(c)]]);
    const e=derived("e",[[ref(d),ref(a)],[ref(b),ref(c)]]);
    const f=derived("f",[[ref(e),ref(b)],[ref(a),ref(c)]]);
    const nodes=[a,b,c,d,e,f];
    const orderings=[nodes,[...nodes].reverse(),[e,c,a,f,b,d]];
    const variants:readonly (RelianceState|"missing")[]=["candidate_basis_current","requalification_required","unavailable","missing"];
    const bounds=(s:RelianceState|"missing")=>s==="candidate_basis_current"?[true,true]:
      s==="requalification_required"?[false,false]:[false,true];
    // Write the circuit directly, without traversing plan nodes or calling the
    // evaluator's reducers. Evaluate worst/best possible missing premises.
    const circuit=(x:boolean,y:boolean,z:boolean)=>{
      const first=(x&&y)||z;
      const second=(first&&x)||(y&&z);
      return [x,y,z,first,second,(second&&y)||(x&&z)];
    };
    for(const sa of variants)for(const sb of variants)for(const sc of variants){
      const inputs=[sa,sb,sc];
      const observations=[a,b,c].flatMap((n,i)=>inputs[i]==="missing"?[]:[obs(n,inputs[i] as RelianceState)]);
      const lower=circuit(bounds(sa)[0],bounds(sb)[0],bounds(sc)[0]);
      const upper=circuit(bounds(sa)[1],bounds(sb)[1],bounds(sc)[1]);
      const expected=nodes.map((n,i)=>[n.id,lower[i]?"candidate_basis_current":upper[i]?"unavailable":"requalification_required"]);
      for(const ordering of orderings){
        const result=run(plan(ordering),observations);
        assert.deepEqual(nodes.map(n=>[n.id,status(result,n.id)]),expected);
      }
    }
  });
});


describe("exact current rule admission is necessary for derived reliance",()=>{
  const d=derived("d",[[ref(a)],[ref(b)]]), e=derived("e",[[ref(d)],[ref(c)]]), f=derived("f",[[ref(d)]]);
  const p=plan([a,b,c,d,e,f]), digest=semanticReliancePlanDigest(p);
  const observations=[obs(a),obs(b),obs(c)];
  const read=admittedRules(p);
  const apply=(ruleRead?:RuleAdmissionRead)=>assessSemanticReliance(p,digest,observations,ruleRead);
  const node=(r:ReturnType<typeof apply>,id:string)=>{
    if(r.status!=="evaluated")throw Error("expected evaluation");
    return r.nodes.find(n=>n.id===id)!;
  };
  it("keeps missing rule authority distinct from current premises and does not grant it to another derivation",()=>{
    const absent=apply();
    assert.equal(node(absent,"a").state,"candidate_basis_current");
    assert.equal(node(absent,"d").state,"unavailable");
    assert.deepEqual(node(absent,"d").ruleBasis,{ruleRevision:"rule-v1",state:"unavailable",reason:"rule_admission_missing"});
    assert.deepEqual(node(absent,"d").alternatives,["candidate_basis_current","candidate_basis_current"]);
    const partial=apply({...read,observations:read.observations.filter(o=>o.nodeId!=="d")});
    assert.equal(node(partial,"d").state,"unavailable");
    assert.equal(node(partial,"e").state,"candidate_basis_current");
    assert.equal(node(partial,"f").state,"unavailable");
  });
  it("requalifies a known changed or revoked rule without erasing unrelated and alternative support",()=>{
    for(const patch of [{observedRuleRevision:"rule-v2",state:"admitted" as const},{observedRuleRevision:"rule-v1",state:"revoked" as const}]){
      const result=apply({...read,observations:read.observations.map(o=>o.nodeId==="d"?{...o,...patch}:o)});
      assert.equal(node(result,"d").state,"requalification_required");
      assert.equal(node(result,"d").ruleBasis?.reason,patch.state==="revoked"?"rule_admission_revoked":"rule_revision_changed");
      assert.equal(node(result,"e").state,"candidate_basis_current");
      assert.equal(node(result,"f").state,"requalification_required");
      assert.equal(node(result,"b").state,"candidate_basis_current");
    }
    const unknown=apply({...read,observations:read.observations.map(o=>o.nodeId==="d"?{...o,state:"unavailable" as const,observedRuleRevision:null}:o)});
    assert.equal(node(unknown,"d").ruleBasis?.reason,"rule_admission_unavailable");
    assert.equal(node(unknown,"d").state,"unavailable");
    assert.equal(node(unknown,"e").state,"candidate_basis_current");
    assert.equal(node(apply(read),"f").state,"candidate_basis_current");
  });
  it("refuses duplicate, foreign, stale-plan, stale-node and malformed rule observations",()=>{
    const first=read.observations[0];
    const malformed=[{...first,nodeId:"a"},{...first,nodeRevision:"0".repeat(64)},
      {...first,planDigest:"0".repeat(64)},{...first,basis:{...basis,projectId:"foreign"}},
      {...first,observedRuleRevision:null},{...first,state:"unavailable" as const}];
    for(const entries of [[first,first],...malformed.map(o=>[o])]){
      assert.deepEqual(apply({...read,observations:entries}),{status:"unavailable",reason:"invalid_rule_observations"});
    }
  });
});

describe("v1 reliance plan refuses unsupported semantic extensions",()=>{
  it("does not let added counterevidence, rule metadata or premise polarity reuse a valid receipt",()=>{
    const d=derived("d",[[ref(a)]]);
    const p=plan([a,d]),digest=semanticReliancePlanDigest(p),rules=admittedRules(p);
    if(!digest)throw Error("valid plan fixture did not produce a receipt");
    const observations=[obs(a)];
    assert.equal(status(assessSemanticReliance(p,digest,observations,rules),"d"),"candidate_basis_current");
    const unsupported:ReliancePlan[]=[
      {...p,counterevidence:[ref(b)]} as ReliancePlan,
      {...p,nodes:[a,{...d,counterevidence:[ref(b)]} as unknown as RelianceNode]},
      {...p,nodes:[a,{...d,typedRule:{predicate:"verifies"}} as unknown as RelianceNode]},
      {...p,nodes:[a,derived("d",[[{...ref(a),polarity:"refutes"} as {id:string;revision:string}]])]},
      {...p,nodes:[{...a,alternatives:[[ref(b)]]} as RelianceNode,d]},
      {...p,basis:{...basis,counterevidence:"unknown"} as typeof basis}
    ];
    for(const variant of unsupported){
      assert.equal(semanticReliancePlanDigest(variant),null);
      assert.deepEqual(assessSemanticReliance(variant,digest,observations,rules),{status:"unavailable",reason:"invalid_plan"});
    }
    // Preserve the actual native caller's full capture-basis shape. v1 scope
    // identity remains unchanged; separate candidate/rule reads check capture.
    const nativeBasis={...basis,revision:"capture-v1"};
    assert.equal(semanticReliancePlanDigest({...p,basis:nativeBasis}),digest);
    assert.equal(status(assessSemanticReliance({...p,basis:nativeBasis},digest,observations,rules),"d"),"candidate_basis_current");
  });
});

describe("v1 reliance observation envelopes reject unsupported semantic extensions",()=>{
  const p=plan([a,derived("d",[[ref(a)]])]);
  const digest=semanticReliancePlanDigest(p);
  const observation=obs(a), read=admittedRules(p), rule=read.observations[0];
  const evaluate=(observations:readonly DirectObservation[],rules:RuleAdmissionRead=read)=>
    assessSemanticReliance(p,digest,observations,rules);
  it("preserves valid current, unavailable and revoked observations and full capture bases",()=>{
    assert.ok(digest);
    assert.equal(status(evaluate([observation]),"d"),"candidate_basis_current");
    assert.equal(status(evaluate([obs(a,"unavailable")]),"d"),"unavailable");
    assert.equal(status(evaluate([observation],{...read,observations:[{...rule,state:"revoked"}]}),"d"),"requalification_required");
    const nativeBasis={...basis,revision:"capture-v1"};
    assert.equal(status(evaluate([{...observation,basis:nativeBasis}],
      {...read,captureRevision:nativeBasis.revision,observations:[{...rule,basis:nativeBasis}]}),"d"),"candidate_basis_current");
  });
  const directVariants:[string,DirectObservation][]=[
    ["direct observation counterevidence",{...observation,counterevidence:[ref(b)]} as DirectObservation],
    ["direct basis counterevidence",{...observation,basis:{...basis,counterevidence:"unknown"} as typeof basis}],
    ["invalid direct basis capture revision",{...observation,basis:{...basis,revision:""} as typeof basis}]
  ];
  it.each(directVariants)("refuses %s",(_name,variant)=>{
    assert.equal(status(evaluate([observation]),"d"),"candidate_basis_current");
    assert.deepEqual(evaluate([variant]),{status:"unavailable",reason:"invalid_observations"});
  });
  it("requires an explicit rule capture pin to match the enclosing read for every disposition",()=>{
    const currentBasis={...basis,revision:read.captureRevision};
    const historicalBasis={...basis,revision:"historical-capture"};
    for(const disposition of [
      {state:"admitted" as const,observedRuleRevision:"rule-v1",expected:"candidate_basis_current"},
      {state:"revoked" as const,observedRuleRevision:"rule-v1",expected:"requalification_required"},
      {state:"unavailable" as const,observedRuleRevision:null,expected:"unavailable"}
    ]){
      const {expected,...fields}=disposition;
      const valid={...read,observations:[{...rule,...fields,basis:currentBasis}]};
      assert.equal(status(evaluate([observation],valid),"d"),expected);
      const contradictory={...read,observations:[{...rule,...fields,basis:historicalBasis}]};
      assert.deepEqual(evaluate([observation],contradictory),{status:"unavailable",reason:"invalid_rule_observations"});
      const scopeOnly={...read,observations:[{...rule,...fields,basis}]};
      assert.equal(status(evaluate([observation],scopeOnly),"d"),expected);
    }
  });
  it("refuses direct observations explicitly pinned to a different rule capture in every disposition",()=>{
    for(const state of ["candidate_basis_current","unavailable","requalification_required"] as const){
      const stale={...observation,state,basis:{...basis,revision:"historical-capture"}};
      assert.deepEqual(evaluate([stale]),{status:"unavailable",reason:"invalid_observations"});
      const current={...observation,state,basis:{...basis,revision:read.captureRevision}};
      assert.equal(status(evaluate([current]),"d"),state);
      assert.equal(status(evaluate([{...observation,state}]),"d"),state);
    }
  });
  it("refuses mixed explicit direct captures even without a rule read, independent of ordering",()=>{
    const directPlan=plan([a,b]), directDigest=semanticReliancePlanDigest(directPlan);
    const first={...obs(a),basis:{...basis,revision:"capture-one"}};
    const second={...obs(b),basis:{...basis,revision:"capture-two"}};
    for(const observations of [[first,second],[second,first]])
      assert.deepEqual(assessSemanticReliance(directPlan,directDigest,observations),
        {status:"unavailable",reason:"invalid_observations"});
    const consistent={...second,basis:first.basis};
    for(const observations of [[first,consistent],[obs(a),second]]){
      const result=assessSemanticReliance(directPlan,directDigest,observations);
      assert.equal(status(result,"a"),"candidate_basis_current");
      assert.equal(status(result,"b"),"candidate_basis_current");
    }
  });
  const ruleVariants:[string,RuleAdmissionRead][]=[
    ["rule read counterevidence",{...read,counterevidence:[ref(b)]} as RuleAdmissionRead],
    ["rule observation counterevidence",{...read,observations:[{...rule,counterevidence:[ref(b)]} as typeof rule]}],
    ["rule basis typed rule",{...read,observations:[{...rule,basis:{...basis,typedRule:{modality:"defeasible"}} as typeof basis}]}],
    ["invalid rule basis capture revision",{...read,observations:[{...rule,basis:{...basis,revision:""} as typeof basis}]}]
  ];
  it.each(ruleVariants)("refuses %s",(_name,variant)=>{
    assert.equal(status(evaluate([observation]),"d"),"candidate_basis_current");
    assert.deepEqual(evaluate([observation],variant),{status:"unavailable",reason:"invalid_rule_observations"});
  });
});


describe("bounded dependency frontier preserves alternate support and unresolved consumers",()=>{
  it("tracks affected ancestry through an intermediate retained by a current alternative without changing its state",()=>{
    const stale=derived("stale",[[ref(a)]]),retained=derived("retained",[[ref(stale)],[ref(b)]]),
      later=derived("later",[[ref(retained)]]),unrelated=derived("unrelated",[[ref(c)]]);
    const nodes=[a,b,c,stale,retained,later,unrelated];
    for(const order of [nodes,[...nodes].reverse()]){
      const result=run(plan(order),[obs(a,"requalification_required"),obs(b),obs(c)]);
      if(result.status!=="evaluated")throw Error("fixture unavailable");
      const frontier=result.dependencyFrontier;
      assert.equal(frontier.scope,"evaluated_plan_only");
      assert.equal(frontier.externalConsumerCompleteness,"unknown");
      assert.equal(frontier.currentWithoutKnownIssueCount,3);
      assert.deepEqual(frontier.affected.map(n=>n.id).sort(),["a","later","retained","stale"]);
      const get=(id:string)=>frontier.affected.find(n=>n.id===id)!;
      assert.deepEqual(get("a").causes,[{kind:"direct_observation",state:"requalification_required"}]);
      assert.equal(get("stale").state,"requalification_required");
      assert.equal(get("retained").state,"candidate_basis_current");
      assert.equal(get("later").state,"candidate_basis_current");
      assert.deepEqual(get("later").causes,[{kind:"affected_dependency",alternativeIndex:0,
        premise:ref(retained),state:"candidate_basis_current"}]);
      assert.equal(frontier.affected.some(n=>n.id==="unrelated"),false);
    }
  });
  it("retains missing and wrong-version references as local causes even when an alternate is current",()=>{
    const missing={id:"missing",revision:"f".repeat(64)},old={id:a.id,revision:"e".repeat(64)};
    const d=derived("d",[[missing],[old],[ref(b)]]);
    const out=run(plan([a,b,d]),[obs(a),obs(b)]);
    if(out.status!=="evaluated")throw Error("fixture unavailable");
    assert.deepEqual(out.dependencyFrontier.affected,[{...ref(d),state:"candidate_basis_current",causes:[
      {kind:"dependency_missing",alternativeIndex:0,premise:missing,state:"unavailable"},
      {kind:"dependency_revision_changed",alternativeIndex:1,premise:old,state:"requalification_required"}
    ]}]);
    assert.equal(out.dependencyFrontier.currentWithoutKnownIssueCount,2);
  });
  it("keeps independent rule refusal and absent direct evidence visible without declaring external consumers safe",()=>{
    const d=derived("d",[[ref(a)]]),e=derived("e",[[ref(d)]]),p=plan([a,b,d,e]);
    const out=assessSemanticReliance(p,semanticReliancePlanDigest(p),[obs(a)]);
    if(out.status!=="evaluated")throw Error("fixture unavailable");
    assert.deepEqual(out.dependencyFrontier.affected.find(n=>n.id==="b")?.causes,
      [{kind:"direct_observation",state:"unavailable"}]);
    assert.deepEqual(out.dependencyFrontier.affected.find(n=>n.id==="d")?.causes,
      [{kind:"rule_admission",basis:{ruleRevision:"rule-v1",state:"unavailable",reason:"rule_admission_missing"}}]);
    assert.equal(out.dependencyFrontier.affected.find(n=>n.id==="e")?.state,"unavailable");
    assert.equal(out.dependencyFrontier.externalConsumerCompleteness,"unknown");
  });
  it("keeps a completely current selected plan distinct from a complete external dependency inventory",()=>{
    const d=derived("d",[[ref(a)]]),result=run(plan([a,d]),[obs(a)]);
    if(result.status!=="evaluated")throw Error("fixture unavailable");
    assert.deepEqual(result.dependencyFrontier,{scope:"evaluated_plan_only",externalConsumerCompleteness:"unknown",
      affected:[],currentWithoutKnownIssueCount:2});
  });
});
