import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import { QaSemanticNativeReader, projectNativeSemanticSelection, NATIVE_SEMANTIC_READ_SQL } from "./qa-semantic-native-reader";
import type { DatabaseService } from "../database/database.service";
import type { NativeSemanticProjectAuthority } from "./qa-semantic-native-reader";

const project="00000000-0000-4000-8000-000000000001", user="00000000-0000-4000-8000-000000000002";
const doc="00000000-0000-4000-8000-000000000003", tc="00000000-0000-4000-8000-000000000004";
const governed={schemaVersion:"tesbo-governed-document/1",audience:"internal",subtype:"policy",confidentiality:"restricted",
  distribution:"withheld",sourceAuthority:{kind:"internal",label:"Owner",reference:null},
  effectivity:{from:"2026-01-01",to:"2026-12-31"},enforcementRefs:[]};
function approved(overrides:Record<string,unknown>={}){
  const d={id:doc,project_id:project,document_type:"policy",title:"Policy",content_text:"Reviewer must check the report.",
    content_json:null,content_html:null,governed_metadata:governed,reviewed_by:user,version_id:"reviewed-v1",
    representation:"Reviewer must check the report.",...overrides};
  return {...d,snapshot_metadata:{contentDigest:knowledgeDocumentContentDigest(d),actorKind:"human_session",actorId:user,
    authority:"governed_document_review",projectId:project,documentType:d.document_type}};
}
const caseRow={id:tc,project_id:project,version_id:"current-case-revision",representation:'{"title":"Verify reviewer checks report"}'};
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
    const changed=projectView({...row(),documents:[approved({version_id:"reviewed-v2"})]});
    if(changed.status!=="available")throw Error("missing view");
    expect(changed.view.basis.revision).not.toBe(result.view.basis.revision);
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
    expect(transaction).not.toHaveBeenCalled();
    expect(await reader.readForHuman(project,user,{kind:"human_session"},selected,"method-v1","2026-11-29")).toMatchObject({status:"available"});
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
