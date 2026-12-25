import { reviewSemanticPair, semanticCandidateDigest, type SemanticSource, type SemanticClaim } from "./qa-semantic-candidate";
import { semanticReliancePlanDigest, type ReliancePlan } from "./qa-semantic-reliance";
import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import { QaSemanticNativeReader, projectNativeSemanticSelection, NATIVE_SEMANTIC_READ_SQL } from "./qa-semantic-native-reader";
import type { DatabaseService } from "../database/database.service";
import type { NativeSemanticProjectAuthority } from "./qa-semantic-native-reader";

const project="00000000-0000-4000-8000-000000000001", user="00000000-0000-4000-8000-000000000002";
const doc="00000000-0000-4000-8000-000000000003", tc="00000000-0000-4000-8000-000000000004";
const reviewedV1="00000000-0000-4000-8000-000000000011", reviewedV2="00000000-0000-4000-8000-000000000012";
const submittedV1="00000000-0000-4000-8000-000000000013";
const architectureV1="00000000-0000-4000-8000-000000000014", architectureV2="00000000-0000-4000-8000-000000000015";
const governed={schemaVersion:"tesbo-governed-document/1",audience:"internal",subtype:"policy",confidentiality:"restricted",
  distribution:"withheld",sourceAuthority:{kind:"internal",label:"Owner",reference:null},
  effectivity:{from:"2026-01-01",to:"2026-12-31"},enforcementRefs:[]};
function approved(overrides:Record<string,unknown>={}){
  const d={id:doc,project_id:project,document_type:"policy",title:"Policy",content_text:"Reviewer must check the report.",
    content_json:null,content_html:null,governed_metadata:governed,reviewed_by:user,version_id:reviewedV1,
    representation:"Reviewer must check the report.",...overrides};
  return {...d,snapshot_metadata:{contentDigest:knowledgeDocumentContentDigest(d),actorKind:"human_session",actorId:user,
    authority:"governed_document_review",projectId:project,documentType:d.document_type,sourceVersionId:submittedV1}};
}
const caseRow={id:tc,project_id:project,version_id:"a".repeat(64),
  approval_receipt_id:"00000000-0000-4000-8000-000000000006",approval_receipt_count:"1",status_epoch:"1",
  representation:'{"title":"Verify reviewer checks report"}'};
const selected=[{kind:"policy" as const,id:doc},{kind:"test_case" as const,id:tc}];
const row=()=>({project_membership_id:"pm-1",organization_membership_id:"om-1",budget_exceeded:false,documents:[approved()],cases:[caseRow]});
const projectView=(r=row(), date="2026-11-29")=>projectNativeSemanticSelection(project,user,selected,"method-v1",date,r);
describe("human-only native semantic selection",()=>{
  it("binds the explicit approved selection to native versions, whole content and current membership generation",()=>{
    const result=projectView();
    expect(result.status).toBe("available");
    if(result.status!=="available")throw Error("missing view");
    expect(result.purpose).toBe("local_human_review_only");
    expect(result.view.sources.map(s=>s.kind)).toEqual(["policy","test_case"]);
    expect(result.view.sources[0].text).toBe("Reviewer must check the report.");
    expect(result.view.sources[0]).not.toHaveProperty("snapshot_metadata");
    const newGeneration=projectView({...row(),project_membership_id:"pm-2"});
    if(newGeneration.status!=="available")throw Error("missing view");
    expect(newGeneration.view.basis.scopeFingerprint).not.toBe(result.view.basis.scopeFingerprint);
    const changed=projectView({...row(),documents:[approved({version_id:reviewedV2})]});
    if(changed.status!=="available")throw Error("missing view");
    expect(changed.view.basis.revision).not.toBe(result.view.basis.revision);
  });
  it("returns exact native witness locators in selected source order without changing semantic source grain",()=>{
    const first=projectView();
    if(first.status!=="available")throw Error("missing view");
    expect(first.sourceWitnesses).toEqual([
      {kind:"knowledge_document",sourceId:first.view.sources[0].id,sourceRevision:first.view.sources[0].version,
        documentId:doc,approvedVersionId:reviewedV1,submittedVersionId:submittedV1,
        contentDigest:approved().snapshot_metadata.contentDigest},
      {kind:"test_case",sourceId:first.view.sources[1].id,sourceRevision:first.view.sources[1].version,
        testcaseId:tc,semanticRevision:caseRow.version_id,approvalReceiptId:caseRow.approval_receipt_id,
        approvalReceiptCount:"1",statusEpoch:"1"}
    ]);
    expect(JSON.stringify(first.sourceWitnesses)).not.toContain(approved().representation);
    for(const invalid of [
      approved({version_id:"not-a-native-version"}),
      {...approved(),snapshot_metadata:{...approved().snapshot_metadata,sourceVersionId:undefined}},
      {...approved(),snapshot_metadata:{...approved().snapshot_metadata,sourceVersionId:reviewedV1}},
      {...approved(),snapshot_metadata:{...approved().snapshot_metadata,sourceVersionId:"bad"}}
    ])expect(projectNativeSemanticSelection(project,user,selected,"method-v1","2026-11-29",
      {...row(),documents:[invalid]})).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("binds case source content and the independent native receipt/status readback basis without disclosing witness fields",()=>{
    const first=projectView();
    if(first.status!=="available")throw Error("missing view");
    const baseline=first.view.sources[1];
    expect(baseline.version).not.toBe(caseRow.version_id);
    expect(baseline).not.toHaveProperty("approval_receipt_id");
    expect(baseline).not.toHaveProperty("status_epoch");
    expect(first.sourceWitnesses[1]).toMatchObject({kind:"test_case",approvalReceiptId:caseRow.approval_receipt_id,statusEpoch:"1"});
    expect(projectView()).toEqual(first);
    for(const change of [
      {approval_receipt_id:"00000000-0000-4000-8000-000000000007"},
      {approval_receipt_count:"2"}, {status_epoch:"3"}, {version_id:"b".repeat(64)}
    ]){
      const changed=projectView({...row(),cases:[{...caseRow,...change}]});
      if(changed.status!=="available")throw Error("changed source unavailable");
      expect(changed.view.basis.scopeFingerprint).toBe(first.view.basis.scopeFingerprint);
      expect(changed.view.basis.revision).not.toBe(first.view.basis.revision);
      expect(changed.view.sources[0]).toEqual(first.view.sources[0]);
      expect(changed.view.sources[1]).toMatchObject({id:baseline.id,text:baseline.text});
      expect(changed.view.sources[1].version).not.toBe(baseline.version);
      expect(changed.sourceWitnesses[0]).toEqual(first.sourceWitnesses[0]);
      expect(changed.sourceWitnesses[1]).toMatchObject({sourceRevision:changed.view.sources[1].version});
      expect(changed.sourceWitnesses[1]).not.toEqual(first.sourceWitnesses[1]);
    }
    for(const change of [{approval_receipt_id:""}, {approval_receipt_count:"0"}, {status_epoch:""},
      {status_epoch:"0"}, {version_id:"invalid"}]){
      expect(projectView({...row(),cases:[{...caseRow,...change}]}))
        .toEqual({status:"unavailable",reason:"selection_unavailable"});
    }
  });
  it("does not turn absent, foreign, stale, expired or future selected sources into a complete view",()=>{
    for(const r of [
      {...row(),documents:[]},
      {...row(),documents:[approved({project_id:"foreign"})]},
      {...row(),documents:[{...approved(),content_text:"changed outside review"}]},
      {...row(),documents:[{...approved(),snapshot_metadata:{...approved().snapshot_metadata,authority:"candidate"}}]}
    ])expect(projectView(r)).toEqual({status:"unavailable",reason:"selection_unavailable"});
    for(const date of ["2025-12-31","2027-01-01"])expect(projectView(row(),date)).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("admits only exact current project-shared architecture as descriptive human-review context",()=>{
    const arch="00000000-0000-4000-8000-000000000005";
    const metadata={...governed,subtype:"architecture_constraint",confidentiality:"internal",distribution:"internal"};
    const architecture=approved({id:arch,document_type:"architecture",governed_metadata:metadata,title:"Design",version_id:architectureV1});
    const selection=[{kind:"policy" as const,id:doc},{kind:"architecture" as const,id:arch}];
    const sourceRow={...row(),documents:[approved(),architecture],cases:[]};
    const read=(r=sourceRow,date="2026-11-29")=>projectNativeSemanticSelection(project,user,selection,"method-v1",date,r);
    const view=read();
    if(view.status!=="available")throw Error("approved architecture context unavailable");
    expect(view.purpose).toBe("local_human_review_only");
    expect(view.view.sources.map(s=>s.kind)).toEqual(["policy","architecture"]);
    const [policy,design]=view.view.sources;
    const claim=(s:SemanticSource,effect:"required"|"forbidden"):SemanticClaim=>({sourceId:s.id,version:s.version,
      start:0,end:s.text.length,quote:s.text,actor:"reviewer",action:"check",target:"report",condition:"ordinary",
      effect,rationale:"Proposed interpretation",counterexample:"Different design condition"});
    for(const [left,right] of [[policy,design],[design,policy]]){
      const comparison=reviewSemanticPair(view.view,view.view.basis,claim(left,"required"),claim(right,"forbidden"));
      expect(comparison).toMatchObject({status:"candidate_only",kind:"possible_interpretation_conflict",
        authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"});
      expect(semanticCandidateDigest(comparison)).not.toBeNull();
    }
    const changed=read({...sourceRow,documents:[approved(),approved({...architecture,version_id:architectureV2})]});
    if(changed.status!=="available")throw Error("replacement approved version unavailable");
    expect(changed.view.basis.revision).not.toBe(view.view.basis.revision);
    for(const invalid of [approved({...architecture,governed_metadata:{...metadata,confidentiality:"restricted"}}),
      approved({...architecture,governed_metadata:{...metadata,distribution:"withheld"}}),
      approved({...architecture,project_id:"foreign"}),
      {...architecture,snapshot_metadata:{...architecture.snapshot_metadata,authority:"candidate"}}]){
      expect(read({...sourceRow,documents:[approved(),invalid]})).toEqual({status:"unavailable",reason:"selection_unavailable"});
    }
    expect(read(sourceRow,"2027-01-01")).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(read({...sourceRow,documents:[approved()]})).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("preserves exact case witness selection order and refuses the whole view at character limits",()=>{
    const makeCase=(index:number,chars:number)=>({...caseRow,
      id:"00000000-0000-4000-8000-"+String(100+index).padStart(12,"0"),
      approval_receipt_id:"00000000-0000-4000-8000-"+String(200+index).padStart(12,"0"),
      representation:"x".repeat(chars)});
    const read=(cases:typeof caseRow[],selection=cases.map(c=>({kind:"test_case" as const,id:c.id})))=>
      projectNativeSemanticSelection(project,user,selection,"method-v1","2026-11-29",{...row(),documents:[],cases});
    const pair=[makeCase(1,30),makeCase(2,30)];
    const order=pair.map(c=>({kind:"test_case" as const,id:c.id}));
    const first=read(pair,order);
    if(first.status!=="available")throw Error("exact selection unavailable");
    expect(read([...pair].reverse(),order)).toEqual(first);
    const reversed=read(pair,[...order].reverse());
    if(reversed.status!=="available")throw Error("reordered selection unavailable");
    expect(reversed.sourceWitnesses).toEqual([...first.sourceWitnesses].reverse());
    expect(reversed.view.basis.scopeFingerprint).not.toBe(first.view.basis.scopeFingerprint);
    expect(read([makeCase(1,100000)]).status).toBe("available");
    const unavailable={status:"unavailable",reason:"source_budget_exceeded"};
    expect(read([makeCase(1,100001)])).toEqual(unavailable);
    const atLimit=Array.from({length:5},(_,i)=>makeCase(i,100000));
    const bounded=read(atLimit);
    if(bounded.status!=="available")throw Error("exact aggregate character limit unavailable");
    expect(bounded.sourceWitnesses).toHaveLength(5);
    expect(read([...atLimit,makeCase(5,1)])).toEqual(unavailable);
  });
  it("classifies bounded SQL markers without turning them into verified sources or masking a typed mismatch",()=>{
    const capacity={status:"unavailable",reason:"source_budget_exceeded"};
    const missing={status:"unavailable",reason:"selection_unavailable"};
    const documentMarker={id:doc,project_id:project,document_type:"policy",payload_exceeded:true,governed_metadata:governed};
    const caseMarker={id:caseRow.id,project_id:caseRow.project_id,version_id:caseRow.version_id,
      approval_receipt_id:caseRow.approval_receipt_id,approval_receipt_count:caseRow.approval_receipt_count,status_epoch:caseRow.status_epoch};
    const read=(r:Parameters<typeof projectNativeSemanticSelection>[5],selection:Parameters<typeof projectNativeSemanticSelection>[2]=selected,date="2026-11-29")=>
      projectNativeSemanticSelection(project,user,selection,"method-v1",date,r);
    const marked={...row(),documents:[documentMarker]};
    expect(read(marked)).toEqual(capacity);
    expect(read(marked,[{kind:"user_manual",id:doc},selected[1]])).toEqual(missing);
    expect(read(marked,selected,"2027-01-01")).toEqual(missing);
    expect(read({...marked,documents:[{...documentMarker,governed_metadata:null}]})).toEqual(missing);
    expect(read({...marked,cases:[]})).toEqual(missing);
    const largeCase={...row(),cases:[{...caseMarker,payload_exceeded:true}]};
    expect(read(largeCase)).toEqual(capacity);
    for(const selection of [[selected[1],{kind:"user_manual" as const,id:doc}],[{kind:"user_manual" as const,id:doc},selected[1]]]){
      expect(read(largeCase,selection)).toEqual(missing);
      expect(read({...row(),cases:[{...caseRow,representation:"x".repeat(100001)}]},selection)).toEqual(missing);
    }
    expect(read(row()).status).toBe("available");
  });
  it("does not disclose a partial inventory on a payload budget breach",()=>{
    expect(projectView({...row(),budget_exceeded:true})).toEqual({status:"unavailable",reason:"source_budget_exceeded"});
  });
  it("refuses machine principals before database reads and requires a bounded exact human selection",async()=>{
    const query=jest.fn(async()=>({rows:[row()]}));
    const transaction=jest.fn(async(fn:(c:unknown)=>Promise<unknown>)=>fn({query}));
    const requireCurrentProjectAuthority=jest.fn(async()=>({}));
    const reader=new QaSemanticNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority} as unknown as NativeSemanticProjectAuthority);
    await expect(reader.readForHuman(project,user,{kind:"api_token"},selected,"method-v1","2026-11-29")).rejects.toMatchObject({status:403});
    await expect(reader.readForHuman(project,user,{kind:"human_session"},[...selected,selected[0]],"method-v1","2026-11-29")).rejects.toMatchObject({status:400});
    // Current identity selection must not silently reinterpret a historical
    // version or an alternate scope as the current authorized local source.
    for (const extra of [{version:"historical"}, {versionId:doc}, {projectId:tc},
      {asOfDate:"2026-01-01"}, {authority:"approved"}]) {
      const invalid=[selected[0],{...selected[1],...extra}];
      await expect(reader.readForHuman(project,user,{kind:"human_session"},invalid,"method-v1","2026-11-29"))
        .rejects.toMatchObject({status:400});
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(requireCurrentProjectAuthority).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    const reordered=selected.map(s=>({id:s.id,kind:s.kind}));
    expect(await reader.readForHuman(project,user,{kind:"human_session"},reordered,"method-v1","2026-11-29")).toMatchObject({status:"available"});
    expect(requireCurrentProjectAuthority).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(NATIVE_SEMANTIC_READ_SQL,[project,user,[doc],[tc]]);
  });
  it("rejects sparse source selections before opening a transaction or reading authority",async()=>{
    const query=jest.fn(async()=>({rows:[row()]}));
    const transaction=jest.fn(async(fn:(c:unknown)=>Promise<unknown>)=>fn({query}));
    const requireCurrentProjectAuthority=jest.fn(async()=>({}));
    const reader=new QaSemanticNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority} as unknown as NativeSemanticProjectAuthority);
    const missing=new Array<(typeof selected)[number]>(1);
    const mixed=[...selected];
    mixed.length+=1;
    for(const invalid of [missing,mixed]){
      await expect(reader.readForHuman(project,user,{kind:"human_session"},invalid,"method-v1","2026-11-29")).rejects.toMatchObject({status:400});
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(requireCurrentProjectAuthority).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
  it("does not query selected sources after the current authority check denies access",async()=>{
    const query=jest.fn(async()=>({rows:[row()]}));
    const client={query};
    const transaction=jest.fn(async(fn:(c:unknown)=>Promise<unknown>)=>fn(client));
    const denied=new Error("current authority denied");
    const requireCurrentProjectAuthority=jest.fn(async()=>{throw denied;});
    const reader=new QaSemanticNativeReader({transaction} as unknown as DatabaseService,
      {requireCurrentProjectAuthority});
    await expect(reader.readForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29")).rejects.toBe(denied);
    expect(requireCurrentProjectAuthority).toHaveBeenCalledWith(client,project,user);
    expect(query).not.toHaveBeenCalled();
  });
  it("denies a missing authorized statement row instead of returning source or counts",async()=>{
    const query=jest.fn(async()=>({rows:[]}));
    const reader=new QaSemanticNativeReader({transaction:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query})} as unknown as DatabaseService,
      {requireCurrentProjectAuthority:async()=>({})} as unknown as NativeSemanticProjectAuthority);
    await expect(reader.readForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29")).rejects.toMatchObject({status:403});
  });
});


describe("native human semantic reliance composition",()=>{
  function historicalPlan(){
    const first=projectView();
    if(first.status!=="available")throw Error("fixture unavailable");
    const [a,b]=first.view.sources;
    const claim=(s:SemanticSource):SemanticClaim=>({sourceId:s.id,version:s.version,start:0,end:s.text.length,quote:s.text,
      actor:"reviewer",action:"check",target:"report",condition:"ordinary",effect:"required",
      rationale:"Proposed corresponding behavior",counterexample:"Different condition"});
    const c=reviewSemanticPair(first.view,first.view.basis,claim(a),claim(b));
    if(c.status!=="candidate_only")throw Error("fixture candidate unavailable");
    const n={kind:"direct" as const,id:"candidate",revision:semanticCandidateDigest(c)!};
    const plan:ReliancePlan={basis:first.view.basis,inventory:"complete",nodes:[n,
      {kind:"derived",id:"dependent",revision:"d".repeat(64),ruleRevision:"rule-v1",
        alternatives:[[{id:n.id,revision:n.revision}]]}]};
    return {plan,digest:semanticReliancePlanDigest(plan),receipts:[{nodeId:n.id,candidate:c}]};
  }
  function context(readRow=row()){
    const events:string[]=[];
    const query=jest.fn(async()=>{events.push("read");return {rows:[readRow]};});
    const transaction=jest.fn(async(fn:(c:unknown)=>Promise<unknown>)=>{
      events.push("begin");const result=await fn({query});events.push("end");return result;
    });
    const authority=jest.fn(async()=>{events.push("authority");return {};});
    const reader=new QaSemanticNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority:authority});
    return {reader,events,query,transaction,authority};
  }
  it("uses one authority-checked native transaction and emits only reliance, not source material",async()=>{
    const {plan,digest,receipts}=historicalPlan(), c=context();
    const out=await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",plan,digest,receipts);
    expect(out).toMatchObject({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"evaluated",nodes:[{id:"candidate",state:"candidate_basis_current",supportBasis:[]},
        {id:"dependent",state:"unavailable",ruleBasis:{ruleRevision:"rule-v1",state:"unavailable",reason:"rule_admission_missing"},supportBasis:[{state:"candidate_basis_current",
          premises:[{id:"candidate",revision:plan.nodes[0].revision,state:"candidate_basis_current",reason:"dependency_evaluated"}]}]}],authorityAssertion:"none",
        coverageAssertion:"none",executionAssertion:"none"}});
    expect(out).not.toHaveProperty("view");
    expect(JSON.stringify(out)).not.toContain(row().documents[0].representation);
    expect(c.events).toEqual(["begin","authority","read","end"]);
    expect(c.query).toHaveBeenCalledTimes(1);
  });
  it("requires requalification of the old interpretation after a case status occurrence changes with identical text and content revision",async()=>{
    const {plan,digest,receipts}=historicalPlan();
    const changed=context({...row(),cases:[{...caseRow,status_epoch:"3"}]});
    const out=await changed.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",plan,digest,receipts);
    expect(out).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:"candidate",state:"requalification_required"},{id:"dependent",state:"requalification_required"}],
      directBasis:[{id:"candidate",state:"requalification_required",reason:"necessary_source_changed"}],
      authorityAssertion:"none",coverageAssertion:"none",executionAssertion:"none"}});
    expect(JSON.stringify(out)).not.toContain(caseRow.representation);
    expect(changed.events).toEqual(["begin","authority","read","end"]);
  });
  it("keeps unapproved or unavailable native selection generic and rejects a changed membership basis",async()=>{
    const {plan,digest,receipts}=historicalPlan();
    const missing=context({...row(),documents:[]});
    expect(await missing.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",plan,digest,receipts))
      .toEqual({status:"unavailable",reason:"selection_unavailable"});
    const generation=context({...row(),project_membership_id:"replacement"});
    expect(await generation.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",plan,digest,receipts))
      .toMatchObject({status:"available",assessment:{status:"unavailable",reason:"invalid_observations"}});
  });
  it("refuses a known reversed alias in the selected plan even if only one receipt is available",async()=>{
    const {plan,receipts}=historicalPlan(), c=context();
    const prior=receipts[0].candidate;
    const alias={kind:"direct" as const,id:"reversed",revision:semanticCandidateDigest({...prior,
      sources:[prior.sources[1],prior.sources[0]],claims:[prior.claims[1],prior.claims[0]]})!};
    const duplicated:ReliancePlan={...plan,nodes:[...plan.nodes,alias]};
    const out=await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",
      duplicated,semanticReliancePlanDigest(duplicated),receipts);
    expect(out).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"unavailable",reason:"invalid_plan"}});
    expect(c.events).toEqual(["begin","authority","read","end"]);
    expect(JSON.stringify(out)).not.toContain(row().documents[0].representation);
  });
  it("does not count an edited explanation as another nomination in the authorized selected view",async()=>{
    const {plan,receipts}=historicalPlan(), c=context();
    const prior=receipts[0].candidate;
    const edited={...prior,claims:[
      {...prior.claims[0],rationale:"Revised explanation"},
      {...prior.claims[1],counterexample:"Revised counterexample"}] as typeof prior.claims};
    const alias={kind:"direct" as const,id:"edited",revision:semanticCandidateDigest(edited)!};
    expect(alias.revision).not.toBe(plan.nodes[0].revision);
    const duplicated:ReliancePlan={...plan,nodes:[...plan.nodes,alias]};
    const out=await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",
      duplicated,semanticReliancePlanDigest(duplicated),[...receipts,{nodeId:alias.id,candidate:edited}]);
    expect(out).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"unavailable",reason:"invalid_plan"}});
    expect(c.events).toEqual(["begin","authority","read","end"]);
    expect(JSON.stringify(out)).not.toContain(row().documents[0].representation);
  });
  it("refuses unsupported counterevidence fields without returning a current direct basis or source text",async()=>{
    const {plan,digest,receipts}=historicalPlan(), c=context();
    const extended={...plan,nodes:plan.nodes.map(n=>n.kind==="derived"?
      {...n,counterevidence:[{id:"unresolved-counterevidence",revision:"e".repeat(64)}]}:n)};
    expect(await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",
      plan,digest,receipts)).toMatchObject({status:"available",assessment:{status:"evaluated",
      nodes:[{id:"candidate",state:"candidate_basis_current"},{id:"dependent",state:"unavailable"}]}});
    const out=await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",
      extended,digest,receipts);
    expect(out).toEqual({status:"available",purpose:"local_human_review_only",asOfDate:"2026-11-29",
      assessment:{status:"unavailable",reason:"invalid_plan"}});
    expect(JSON.stringify(out)).not.toContain(row().documents[0].representation);
  });
  it("refuses a machine before any native transaction and rejects an unverified plan",async()=>{
    const {plan,digest,receipts}=historicalPlan(), c=context();
    await expect(c.reader.assessForHuman(project,user,{kind:"api_token"},selected,"method-v1","2026-11-29",plan,digest,receipts))
      .rejects.toMatchObject({status:403});
    expect(c.transaction).not.toHaveBeenCalled();
    expect(await c.reader.assessForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29",plan,"0".repeat(64),receipts))
      .toMatchObject({status:"available",assessment:{status:"unavailable",reason:"receipt_unverified"}});
  });
});
