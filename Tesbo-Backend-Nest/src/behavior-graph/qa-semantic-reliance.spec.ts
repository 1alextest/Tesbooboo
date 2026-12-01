import { strict as assert } from "node:assert";
import { assessSemanticReliance, semanticReliancePlanDigest, type ReliancePlan, type RelianceNode, type DirectObservation, type RelianceState } from "./qa-semantic-reliance";

const basis={projectId:"project-a",scopeFingerprint:"authorized-selection",methodRevision:"method-v1"};
const direct=(id:string,rev="a"):RelianceNode=>({kind:"direct",id,revision:rev.repeat(64)});
const a=direct("a"),b=direct("b","b"),c=direct("c","c");
const ref=(n:RelianceNode)=>({id:n.id,revision:n.revision});
const derived=(id:string,alternatives:readonly (readonly {id:string;revision:string}[])[]):RelianceNode=>({kind:"derived",id,revision:"d".repeat(64),ruleRevision:"rule-v1",alternatives});
const plan=(nodes:readonly RelianceNode[]):ReliancePlan=>({basis,inventory:"complete",nodes});
const obs=(n:RelianceNode,state:RelianceState="candidate_basis_current"):DirectObservation=>({...ref(n),basis,state});
const run=(p:ReliancePlan,observations:readonly DirectObservation[])=>assessSemanticReliance(p,semanticReliancePlanDigest(p),observations);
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
