import { createHash } from "node:crypto";
import { RUNTIME_CANDIDATE_DISCOVERY_TOOL } from "../mcp/mcp-access";
import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import { RuntimeObservationNativeReader, projectNativeRuntimeCandidates, NATIVE_RUNTIME_CANDIDATE_READ_SQL,
  projectNativeRuntimeHistory, NATIVE_RUNTIME_HISTORY_READ_SQL,
  RUNTIME_CANDIDATE_SCHEMA, type NativeObservationReadRow, type NativeObservationRef, type NativeObservationVersionRow,
  parseNativeRuntimeCandidateQuery, projectNativeRuntimeCandidatePage, NATIVE_RUNTIME_CANDIDATE_SCAN_SQL, NATIVE_RUNTIME_SUBJECT_SCAN_SQL } from "./runtime-observation-native-reader";
import type { RuntimeObservation } from "./runtime-observation-reconciliation";
import type { DatabaseService } from "../database/database.service";
import type { NativeSemanticProjectAuthority } from "./qa-semantic-native-reader";

const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const project=uuid(1), user=uuid(2), otherProject=uuid(3);
const incoming={documentId:uuid(4),versionId:uuid(5)}, prior={documentId:uuid(4),versionId:uuid(6)};
const hash=(c:string)=>c.repeat(64);
const first: RuntimeObservation = {
  scope:{projectId:project,bindingId:"target",bindingRevision:"r1",environmentId:"qa",adapterProfileId:"web",
    buildRevision:"b1",actorContextId:"editor",stateContextId:"draft"},
  subjectId:"record-submit",producerId:"runner",eventId:"event-1",evidenceId:"evidence-1",
  evidenceSha256:hash("a"),observedAt:"2026-12-01T10:00:00.000Z",
  fact:{kind:"observed",identityFingerprint:hash("b"),interactionFingerprint:hash("c"),effectFingerprint:hash("d")}
};
const next: RuntimeObservation={...first,eventId:"event-2",evidenceId:"evidence-2",observedAt:"2026-12-01T10:01:00.000Z"};
const body=(observation:unknown)=>JSON.stringify({schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation});
// Model the exact historical snapshot shape written by writeKnowledgeGovernedVersion.
const version = (r: NativeObservationRef, text: string): NativeObservationVersionRow => {
  const title = "Runtime candidate";
  const contentJson = { type: "doc", content: [] };
  const contentHtml = null;
  const folderId = uuid(11);
  const contentDigest = knowledgeDocumentContentDigest({
    project_id: project, folder_id: folderId, title, content_json: contentJson,
    content_html: contentHtml, content_text: text, document_type: "ai_memory",
    source_provider: null, source_external_id: null, source_url: null,
    source_role: null, is_read_only: false
  });
  return { ...r, projectId: project, body: text, title, contentJson, contentHtml,
    snapshotMetadata: { schemaVersion: 1, actorId: user, actorKind: "human_session",
      expectedRevision: hash("f"), contentDigest, documentType: "ai_memory",
      projectId: project, folderId, sourceProvider: null, sourceExternalId: null,
      sourceUrl: null, sourceRole: null, isReadOnly: false, authority: "candidate" } };
};
const row=(patch:Partial<NativeObservationReadRow>={}):NativeObservationReadRow=>({
  projectMembershipId:uuid(7),organizationMembershipId:uuid(8),versions:[
    version(prior, body(first)), version(incoming, body(next))
  ],...patch
});
const compare=(r=row(), selected:readonly NativeObservationRef[]=[incoming,prior])=>projectNativeRuntimeCandidates(project,selected,r);

describe("native runtime candidate version review",()=>{
  it("pins exact versions and never treats a matching selected history as complete or approved",()=>{
    const actual=compare();
    expect(actual).toMatchObject({status:"candidate_only",purpose:"local_human_review_only",
      historyCompleteness:"unknown",disposition:"history_incomplete",authorityAssertion:"none",
      coverageAssertion:"none",removalAssertion:"none",repairAuthorization:"none",
      sources:[{...incoming,bodySha256:createHash("sha256").update(body(next),"utf8").digest("hex")},
        {...prior,bodySha256:createHash("sha256").update(body(first),"utf8").digest("hex")}]});
    expect(JSON.stringify(actual)).not.toContain("record-submit");
  });
  it("does not infer new application knowledge from a single selected candidate",()=>{
    expect(compare(row({versions:[row().versions[1]]}),[incoming])).toMatchObject({status:"candidate_only",disposition:"history_incomplete"});
  });
  it("retains exact related versions when historical actor or state is unknown",()=>{
    for(const patch of [{actorContextId:null},{stateContextId:null}]){
      const historical={...first,scope:{...first.scope,...patch}};
      const r=row();r.versions[0]=version(prior,body(historical));
      expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"limited_observation",
        historyCompleteness:"unknown",reportedEvidenceIds:["evidence-1"],
        reportedRelatedSources:[{...prior,bodySha256:createHash("sha256").update(body(historical),"utf8").digest("hex"),
          reportedEvidenceId:"evidence-1"}],authorityAssertion:"none",coverageAssertion:"none",repairAuthorization:"none"});
      r.versions[0]=version(prior,body({...historical,scope:{...historical.scope,environmentId:"staging"}}));
      expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"history_incomplete",reportedRelatedSources:[]});
    }
  });
  it("preserves reported conflicts with their exact source basis without authorizing repair",()=>{
    const changed={...next,fact:{...next.fact,effectFingerprint:hash("e")}};
    const r=row();r.versions[1]=version(incoming,body(changed));
    expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"reported_identity_or_effect_conflict",
      reportedEvidenceIds:["evidence-1"],repairAuthorization:"none"});
  });
  it("distinguishes reported replay within the selected versions from global identity proof",()=>{
    const r=row();r.versions[1]=version(incoming,body(first));
    expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"reported_replay_in_selection",historyCompleteness:"unknown"});
    r.versions[1]=version(incoming,body({...first,subjectId:"different"}));
    expect(compare(r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
  });
  it("refuses omitted, duplicate, foreign and incorrectly paired version rows",()=>{
    const variants=[row({versions:[row().versions[0]]}),row({versions:[row().versions[0],row().versions[0]]}),
      row({versions:[{...row().versions[0],projectId:otherProject},row().versions[1]]}),
      row({versions:[{...row().versions[0],documentId:uuid(9)},row().versions[1]]})];
    for(const r of variants)expect(compare(r)).toEqual({status:"unavailable",reason:"selection_unavailable"});
    expect(compare(row(),[incoming,incoming])).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("refuses oversized, malformed, extra-field and foreign-project candidate payloads",()=>{
    const variants=["{",JSON.stringify({schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation:next,approved:true}),
      body({...next,scope:{...next.scope,projectId:otherProject}}),body({...next,rawLocator:"not admitted"})];
    for(const invalid of variants){
      const r=row();r.versions[1]=version(incoming,invalid);
      expect(compare(r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
    }
    const large=row();large.versions[1].body="x".repeat(8193);
    expect(compare(large)).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("refuses ambiguous raw members without discarding retained bytes or accepting the last identity",()=>{
    const valid=body(next);
    const ambiguous=[
      valid.replace('"schemaVersion":','"schemaVersion":"wrong","schemaVersion":'),
      valid.replace('"projectId":','"projectId":"foreign-project","projectId":'),
      valid.replace('"producerId":','"producerId":"other-runner","producerId":'),
      valid.replace('"eventId":','"eventId":"other-event","eventId":'),
      valid.replace('"eventId":','"event\\u0049d":"other-event","eventId":'),
      valid.replace('"effectFingerprint":','"effectFingerprint":null,"effectFingerprint":'),
      valid.replace('"eventId":','"eventId":"event-2","eventId":'),
      valid.replace('"observation":','"observation":{"hidden":true},"observation":')
    ];
    for(const text of ambiguous){
      const r=row();r.versions[1]=version(incoming,text);
      // The native digest is valid for the original ambiguous text. It must
      // not be treated as proof of one unambiguous interpreted candidate.
      expect(compare(r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
    }
    for(const text of [valid," \n"+valid+"\n",valid.replace('"eventId":','"event\\u0049d":'),
      JSON.stringify({observation:next,schemaVersion:RUNTIME_CANDIDATE_SCHEMA})]){
      const r=row();r.versions[1]=version(incoming,text);
      expect(compare(r)).toMatchObject({status:"candidate_only",historyCompleteness:"unknown"});
    }
    for(const kind of ["blocked","unknown","not_observed"] as const){
      const r=row();r.versions[1]=version(incoming,body({...next,fact:{kind}}));
      expect(compare(r)).toMatchObject({status:"candidate_only"});
    }
  });
  it.each(["observed","not_observed","blocked","unknown"] as const)(
    "refuses every duplicate raw member in a %s candidate without losing valid encodings",kind=>{
      const observation:RuntimeObservation=kind==="observed"?next:{...next,fact:{kind}};
      const envelope={schemaVersion:RUNTIME_CANDIDATE_SCHEMA,observation};
      const paths:string[]=[];
      const collect=(obj:Record<string,unknown>,parent:string[])=>{
        for(const [key,value] of Object.entries(obj)){
          const path=[...parent,key];paths.push(path.join("."));
          if(value!==null&&typeof value==="object")collect(value as Record<string,unknown>,path);
        }
      };
      collect(envelope,[]);
      const encode=(obj:Record<string,unknown>,parent:string[],target:string,
        escaped:boolean,first:boolean,decoy:boolean):string=>{
        const members=Object.entries(obj).flatMap(([key,value])=>{
          const path=[...parent,key];
          const raw=value!==null&&typeof value==="object"
            ?encode(value as Record<string,unknown>,path,target,escaped,first,decoy)
            :JSON.stringify(value);
          const member=JSON.stringify(key)+":"+raw;
          if(path.join(".")!==target)return [member];
          const duplicateKey=escaped?'"\\u'+key.charCodeAt(0).toString(16).padStart(4,"0")+key.slice(1)+'"':JSON.stringify(key);
          const duplicate=duplicateKey+":"+(decoy?JSON.stringify({hidden:'colon: and quote "'}):raw);
          return first?[duplicate,member]:[member,duplicate];
        });
        return "{"+members.join(",")+"}";
      };
      const valid=JSON.stringify(envelope);
      for(const text of [valid,JSON.stringify(envelope,null,2),valid.replace('"producerId"','"\\u0070roducerId"')]){
        const r=row();r.versions[1]=version(incoming,text);
        expect(compare(r)).toMatchObject({status:"candidate_only",historyCompleteness:"unknown"});
      }
      const verify=(text:string,label:string)=>{
        // Verify the surviving JSON is the conforming candidate, so a refusal
        // discriminates raw ambiguity rather than malformed surviving shape.
        expect({label,surviving:JSON.parse(text)}).toEqual({label,surviving:envelope});
        const r=row();r.versions[1]=version(incoming,text);
        expect({label,result:compare(r)}).toEqual({label,result:{
          status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"
        }});
      };
      for(const path of paths){
        for(const escaped of [false,true])for(const first of [false,true]){
          verify(encode(envelope,[],path,escaped,first,false),
            path+" / "+(escaped?"escaped":"literal")+" / "+(first?"before":"after"));
        }
        verify(encode(envelope,[],path,true,true,true),path+" / overwritten object");
      }
      // Guard against an accidental empty or truncated generator.
      expect(paths).toHaveLength(kind==="observed"?22:19);
    }
  );
  it("refuses machine access and malformed selections before reading native versions",async()=>{
    const query=jest.fn(async()=>({rows:[row()]}));
    const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>fn({query}));
    const requireCurrentProjectAuthority=jest.fn(async()=>({}));
    const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,
      {requireCurrentProjectAuthority} as unknown as NativeSemanticProjectAuthority);
    await expect(reader.reviewForHuman(project,user,{kind:"api_token"},incoming,[prior])).rejects.toMatchObject({status:403});
    await expect(reader.reviewForHuman(project,user,{kind:"human_session"},incoming,[incoming])).rejects.toMatchObject({status:400});
    await expect(reader.reviewForHuman(project,user,{kind:"human_session"},incoming,Array(1))).rejects.toMatchObject({status:400});
    expect(transaction).not.toHaveBeenCalled();
    await expect(reader.reviewForHuman(project,user,{kind:"human_session"},incoming,[prior])).resolves.toMatchObject({status:"candidate_only"});
    expect(requireCurrentProjectAuthority).toHaveBeenCalledWith(expect.objectContaining({query}),project,user);
    expect(query).toHaveBeenCalledWith(NATIVE_RUNTIME_CANDIDATE_READ_SQL,[project,user,JSON.stringify([incoming,prior]),8192,65_536]);
  });
  it("does not return candidates if the native authority check or current selection is unavailable",async()=>{
    const query=jest.fn(async()=>({rows:[]}));
    const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>fn({query}));
    const requireCurrentProjectAuthority=jest.fn().mockRejectedValueOnce(new Error("authority unavailable")).mockResolvedValueOnce({});
    const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,
      {requireCurrentProjectAuthority} as unknown as NativeSemanticProjectAuthority);
    await expect(reader.reviewForHuman(project,user,{kind:"human_session"},incoming,[prior])).rejects.toThrow("authority unavailable");
    expect(query).not.toHaveBeenCalled();
    await expect(reader.reviewForHuman(project,user,{kind:"human_session"},incoming,[prior])).rejects.toMatchObject({status:403});
  });
});

describe("native related source attribution", () => {
  const unrelatedRef = { documentId: uuid(9), versionId: uuid(10) };
  const unrelated: RuntimeObservation = { ...first, producerId: "another-runner", subjectId: "unrelated-subject" };
  const rows = (value: RuntimeObservation) => {
    const r = row();
    r.versions[1] = version(incoming,body(value));
    r.versions.unshift(version(unrelatedRef,body(unrelated)));
    return r;
  };
  const expectedPrior = { ...prior, bodySha256: createHash("sha256").update(body(first), "utf8").digest("hex"), reportedEvidenceId: first.evidenceId };

  it("attributes a reported conflict only to related exact versions despite shared evidence IDs", () => {
    const changed: RuntimeObservation = { ...next, fact: { kind: "observed",
      identityFingerprint: hash("b"), interactionFingerprint: hash("c"), effectFingerprint: hash("e") } };
    const actual = compare(rows(changed), [incoming, unrelatedRef, prior]);
    expect(actual).toMatchObject({ status: "candidate_only", disposition: "reported_identity_or_effect_conflict",
      sources: [expect.objectContaining(incoming), expect.objectContaining(unrelatedRef), expect.objectContaining(prior)],
      reportedEvidenceIds: ["evidence-1"], reportedRelatedSources: [expectedPrior], authorityAssertion: "none" });
    expect(JSON.stringify(actual)).not.toContain("unrelated-subject");
    if (actual.status !== "candidate_only") throw Error("missing candidate");
    expect(actual.reportedRelatedSources).toEqual([expectedPrior]);
  });
  it("attributes a replay only to the matching version, not the incoming version or shared evidence", () => {
    const actual = compare(rows(first), [incoming, unrelatedRef, prior]);
    expect(actual).toMatchObject({ status: "candidate_only", disposition: "reported_replay_in_selection",
      reportedRelatedSources: [expectedPrior], historyCompleteness: "unknown" });
    if (actual.status !== "candidate_only") throw Error("missing candidate");
    expect(actual.reportedRelatedSources).toEqual([expectedPrior]);
  });
  it("does not invent related versions from an incoming-only selection", () => {
    expect(compare(row({ versions: [row().versions[1]] }), [incoming])).toMatchObject({
      status: "candidate_only", disposition: "history_incomplete", reportedRelatedSources: []
    });
  });
});


describe("native historical snapshot integrity", () => {
  const refusal = { status: "unavailable", reason: "selection_unavailable" };
  it("rejects changed historical representation even when the candidate body is unchanged", () => {
    const changes: Array<Partial<NativeObservationVersionRow>> = [
      { title: "Another title" }, { contentJson: { type: "doc", content: [{ type: "paragraph" }] } },
      { contentHtml: "<p>Changed</p>" }, { body: body({ ...next, subjectId: "different" }) }
    ];
    for (const change of changes) {
      const r = row();
      r.versions[0] = { ...r.versions[0], ...change };
      expect(compare(r)).toEqual(refusal);
    }
    expect(compare()).toMatchObject({status:"candidate_only", authorityAssertion:"none"});
  });
  it("rejects an absent, unsupported or mismatched snapshot metadata basis", () => {
    const original = row().versions[0].snapshotMetadata as Record<string, unknown>;
    const { sourceRole, ...missingRole } = original;
    expect(sourceRole).toBeNull();
    for (const snapshotMetadata of [null, {}, missingRole, { ...original, schemaVersion: 2 },
      { ...original, contentDigest: hash("0") }, { ...original, folderId: uuid(12) },
      { ...original, projectId: otherProject }, { ...original, authority: "approved" }]) {
      const r = row();
      r.versions[0] = { ...r.versions[0], snapshotMetadata };
      expect(compare(r)).toEqual(refusal);
    }
  });
  it("bounds the full historical representation rather than only its text", () => {
    const r = row();
    r.versions[0].contentHtml = "x".repeat(65_537);
    const metadata = r.versions[0].snapshotMetadata as Record<string, unknown>;
    r.versions[0].snapshotMetadata = { ...metadata, contentDigest: knowledgeDocumentContentDigest({
      project_id: project, folder_id: metadata.folderId, title: r.versions[0].title,
      content_json: r.versions[0].contentJson, content_html: r.versions[0].contentHtml,
      content_text: r.versions[0].body, document_type: metadata.documentType,
      source_provider: null, source_external_id: null, source_url: null, source_role: null, is_read_only: false
    }) };
    expect(compare(r)).toEqual(refusal);
  });
});

describe("bounded retained document history",()=>{
  const historyRow=(truncated=false)=>({...row(),versions:[row().versions[1],row().versions[0]],windowTruncated:truncated});
  it("discovers earlier exact versions without supplied history IDs and preserves candidate-only claims",()=>{
    const changed={...next,fact:{...next.fact,effectFingerprint:hash("e")}};
    const r=historyRow();r.versions[0]=version(incoming,body(changed));
    expect(projectNativeRuntimeHistory(project,incoming,r)).toMatchObject({status:"candidate_only",
      disposition:"reported_identity_or_effect_conflict",retainedWindow:"bounded_prior_document_versions",
      windowTruncated:false,historyCompleteness:"unknown",reportedRelatedSources:[expect.objectContaining(prior)],
      coverageAssertion:"none",authorityAssertion:"none"});
  });
  it("rejects inconsistent anchor, foreign document and impossible truncation rather than guessing",()=>{
    const r=historyRow();
    for(const invalid of [historyRow(true),{...r,versions:[r.versions[1],r.versions[0]]},
      {...r,versions:[r.versions[0],{...r.versions[1],documentId:uuid(9)}]},
      {...r,versions:[]}])
      expect(projectNativeRuntimeHistory(project,incoming,invalid)).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
  it("retains a bounded window as incomplete and refuses oversized or malformed retained bodies",()=>{
    const r=historyRow();r.windowTruncated=true;
    r.versions=[r.versions[0],...Array.from({length:64},(_,i)=>version({documentId:incoming.documentId,
      versionId:uuid(100+i)},body({...first,eventId:"event-"+(100+i),evidenceId:"evidence-"+(100+i)})))];
    expect(projectNativeRuntimeHistory(project,incoming,r)).toMatchObject({status:"candidate_only",windowTruncated:true,
      historyCompleteness:"unknown",disposition:"history_incomplete"});
    r.versions[1].body="x".repeat(8193);
    expect(projectNativeRuntimeHistory(project,incoming,r)).toEqual({status:"unavailable",reason:"selection_unavailable"});
    r.versions[1]=version({documentId:incoming.documentId,versionId:uuid(100)},"{");
    expect(projectNativeRuntimeHistory(project,incoming,r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
  });
  it("uses the same full native integrity check for automatically selected history",()=>{
    const refusal={status:"unavailable",reason:"selection_unavailable"};
    const valid=historyRow();
    expect(projectNativeRuntimeHistory(project,incoming,valid)).toMatchObject({status:"candidate_only"});
    for(const index of [0,1]){
      const r=historyRow();
      r.versions[index].contentHtml="<p>Changed historical representation</p>";
      expect(projectNativeRuntimeHistory(project,incoming,r)).toEqual(refusal);
    }
    const r=historyRow();
    const invalid={...r.versions[1],body:null};
    // The bounded SQL deliberately retains a reference but no payload for an over-budget row.
    expect(projectNativeRuntimeHistory(project,incoming,{...r,versions:[r.versions[0],invalid]} as unknown as typeof r)).toEqual(refusal);
    expect(NATIVE_RUNTIME_HISTORY_READ_SQL).toContain('octet_length(v.content_text)<=$5');
    expect(NATIVE_RUNTIME_HISTORY_READ_SQL).toContain('octet_length(v.snapshot_metadata::text)<=$8');
    expect(NATIVE_RUNTIME_HISTORY_READ_SQL).toContain("'snapshotMetadata',v.snapshot_metadata");
    expect(NATIVE_RUNTIME_HISTORY_READ_SQL).toContain("ELSE jsonb_build_object('body',NULL::text)");
  });
  it("uses the existing human authority and a single bounded query",async()=>{
    const query=jest.fn(async()=>({rows:[historyRow()]}));
    const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>fn({query}));
    const authority=jest.fn(async()=>({}));
    const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority:authority});
    await expect(reader.reviewRetainedHistoryForHuman(project,user,{kind:"api_token"},incoming)).rejects.toMatchObject({status:403});
    expect(transaction).not.toHaveBeenCalled();
    await expect(reader.reviewRetainedHistoryForHuman(project,user,{kind:"human_session"},incoming)).resolves.toMatchObject({status:"candidate_only"});
    expect(authority).toHaveBeenCalledWith(expect.objectContaining({query}),project,user);
    expect(query).toHaveBeenCalledWith(NATIVE_RUNTIME_HISTORY_READ_SQL,[project,user,incoming.documentId,incoming.versionId,8192,65,65,65_536]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("bounded native runtime candidate discovery",()=>{
  const query=(q:Record<string,unknown>={})=>parseNativeRuntimeCandidateQuery({subjectId:first.subjectId,...q});
  const scan=(versions: Array<{documentId:string;versionId:string;projectId:string;snapshot:Omit<NativeObservationVersionRow,"documentId"|"versionId"|"projectId">|null}>)=>({
    projectMembershipId:uuid(7),organizationMembershipId:uuid(8),versions
  });
  const item=(n:number,observation:unknown=first)=>{
    const {documentId,versionId,projectId,snapshotMetadata,title,contentJson,contentHtml,body:text}=
      version({documentId:incoming.documentId,versionId:uuid(n)},body(observation));
    return {documentId,versionId,projectId,snapshot:{snapshotMetadata,title,contentJson,contentHtml,body:text}};
  };
  it("filters exact subject and context, returns exact versions and does not claim authority",()=>{
    const actual=projectNativeRuntimeCandidatePage(project,query({actorContextId:"editor",buildRevision:"b1"}),
      scan([item(12),item(11,{...first,scope:{...first.scope,actorContextId:"viewer"}}),
        item(10,{...first,subjectId:"other"})]));
    expect(actual).toMatchObject({status:"candidate_only",historyCompleteness:"unknown",scannedCount:3,omittedCount:2,
      unrecognizedOrUnavailableCount:0,nextCursor:null,authorityAssertion:"none",repairAuthorization:"none",
      candidates:[{documentId:incoming.documentId,versionId:uuid(12),reportedSubjectId:first.subjectId,
        bodySha256:createHash("sha256").update(body(first),"utf8").digest("hex"),
        reportedContext:{actorContextId:"editor",buildRevision:"b1"},reportedFactKind:"observed"}]});
    expect(actual.candidates[0].reportedContext).toEqual({
      bindingId:first.scope.bindingId,bindingRevision:first.scope.bindingRevision,
      environmentId:first.scope.environmentId,adapterProfileId:first.scope.adapterProfileId,
      buildRevision:first.scope.buildRevision,actorContextId:first.scope.actorContextId,
      stateContextId:first.scope.stateContextId});
    expect(JSON.stringify(actual)).not.toContain(first.evidenceSha256);
  });
  it("advances a scan with no matches and never equates an empty page with absent behavior",()=>{
    const ordinary=item(14);
    const invalid={...ordinary,snapshot:{...ordinary.snapshot,body:"ordinary note"}};
    const result=projectNativeRuntimeCandidatePage(project,query({scanLimit:"2"}),
      scan([invalid,item(13,{...first,subjectId:"different"}),item(12)]));
    expect(result).toMatchObject({candidates:[],nextCursor:uuid(13),scannedCount:2,omittedCount:1,
      unrecognizedOrUnavailableCount:1,historyCompleteness:"unknown",removalAssertion:"none"});
    expect(projectNativeRuntimeCandidatePage(project,query({scanLimit:"2",beforeVersionId:result.nextCursor}),
      scan([item(12)])).candidates.map(c=>c.versionId)).toEqual([uuid(12)]);
  });
  it("counts an ambiguous retained member as unavailable and still returns a valid neighbor",()=>{
    const valid=item(12);
    const invalid=item(11);
    const ambiguous=body(first).replace('"producerId":','"producerId":"other-runner","producerId":');
    const {documentId,versionId,projectId,snapshotMetadata,title,contentJson,contentHtml,body:text}=
      version(invalid,ambiguous);
    const actual=projectNativeRuntimeCandidatePage(project,query(),scan([valid,
      {documentId,versionId,projectId,snapshot:{snapshotMetadata,title,contentJson,contentHtml,body:text}}]));
    expect(actual).toMatchObject({status:"candidate_only",scannedCount:2,omittedCount:0,
      unrecognizedOrUnavailableCount:1,historyCompleteness:"unknown",
      candidates:[{versionId:valid.versionId}]});
    expect(actual.candidates).toHaveLength(1);
  });
  it("counts unavailable or malformed candidates without silently upgrading reported facts",()=>{
    const r=projectNativeRuntimeCandidatePage(project,query(),scan([
      {...item(13),snapshot:null},item(12,{...first,scope:{...first.scope,projectId:otherProject}}),
      item(11,{...first,fact:{kind:"unknown"}})
    ]));
    expect(r).toMatchObject({scannedCount:3,unrecognizedOrUnavailableCount:2,historyCompleteness:"unknown",
      candidates:[{versionId:uuid(11),reportedFactKind:"unknown"}]});
  });
  it("does not disclose a candidate whose historical rich representation contradicts its native digest",()=>{
    const tampered=item(13);
    tampered.snapshot.title="Different historical title";
    const actual=projectNativeRuntimeCandidatePage(project,query(),scan([tampered,item(12)]));
    expect(actual).toMatchObject({scannedCount:2,unrecognizedOrUnavailableCount:1,
      candidates:[{versionId:uuid(12)}],historyCompleteness:"unknown"});
  });
  it("refuses foreign, duplicated, nonordered, over-budget and nonadvancing native pages",()=>{
    for(const versions of [[{...item(12),projectId:otherProject}],[item(12),item(12)],[item(11),item(12)],[item(13),item(12),item(11)]]){
      expect(()=>projectNativeRuntimeCandidatePage(project,query({scanLimit:"1"}),scan(versions))).toThrow("Invalid native runtime candidate page");
    }
    expect(()=>projectNativeRuntimeCandidatePage(project,query({beforeVersionId:uuid(12)}),scan([item(12)]))).toThrow();
  });
  it("rejects malformed query, unknown keys, coerced limits and invalid exact context",()=>{
    for(const raw of [{},{subjectId:["record-submit"]},{subjectId:first.subjectId,projectId:otherProject},
      {subjectId:first.subjectId,scanLimit:"65"},{subjectId:first.subjectId,scanLimit:1},
      {subjectId:first.subjectId,actorContextId:""},{subjectId:first.subjectId,beforeVersionId:"bad"}]){
      expect(()=>parseNativeRuntimeCandidateQuery(raw)).toThrow();
    }
  });
  it("uses the native current authority and one coherent bounded scan; rejects machine before reading",async()=>{
    const queryDb=jest.fn(async()=>({rows:[scan([item(12)])]}));
    const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>fn({query:queryDb}));
    const requireCurrentProjectAuthority=jest.fn(async()=>({}));
    const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,
      {requireCurrentProjectAuthority} as unknown as NativeSemanticProjectAuthority);
    const request={subjectId:first.subjectId,scanLimit:"2"};
    await expect(reader.searchForHuman(project,user,{kind:"api_token"},request)).rejects.toMatchObject({status:403});
    expect(transaction).not.toHaveBeenCalled();
    await expect(reader.searchForHuman(project,user,{kind:"human_session"},request)).resolves.toMatchObject({scannedCount:1});
    expect(requireCurrentProjectAuthority).toHaveBeenCalledWith(expect.objectContaining({query:queryDb}),project,user);
    expect(queryDb).toHaveBeenCalledWith(NATIVE_RUNTIME_CANDIDATE_SCAN_SQL,[project,user,null,8192,65_536,3]);
  });
  it("reuses the native scan only after locked current explicitly named API consent",async()=>{
    const tokenId=uuid(20);
    const access=(allowedTools:string[]|null,expiresAt:string|null=null)=>({settings:{externalMcpAccess:{
      enabled:true,revision:1,clients:[{tokenId,clientName:"Fixture",scopes:["read"],allowedTools,expiresAt}]
    }}});
    const queryDb=jest.fn(async(sql:string)=>sql===NATIVE_RUNTIME_SUBJECT_SCAN_SQL
      ?{rows:[scan([item(12)])]}:{rows:[{scopes:"read"}]});
    const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>fn({query:queryDb}));
    const requireCurrentProjectAuthority=jest.fn(async()=>access([RUNTIME_CANDIDATE_DISCOVERY_TOOL]));
    const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority});
    const result=await reader.searchForMcpClient(project,user,tokenId,{subjectId:first.subjectId});
    expect(result).toMatchObject({status:"candidate_only",purpose:"delegated_candidate_discovery_only",
      authorityAssertion:"none",historyCompleteness:"unknown",repairAuthorization:"none",population:"indexable_submitted_subject_candidates",candidates:[{versionId:uuid(12)}]});
    expect(queryDb.mock.calls[0][0]).toContain("project_membership_id IS NOT NULL");
    expect(queryDb.mock.calls[0][0]).toContain("FOR SHARE OF t");
    expect(queryDb).toHaveBeenCalledWith(NATIVE_RUNTIME_SUBJECT_SCAN_SQL,[project,user,null,8192,65_536,26,first.subjectId]);
    expect(JSON.stringify(result)).not.toContain(first.evidenceSha256);
    expect(NATIVE_RUNTIME_SUBJECT_SCAN_SQL).toContain('runtime_observation_candidate_subject_v1(v.content_text) COLLATE "C"=$7');
    expect(NATIVE_RUNTIME_CANDIDATE_SCAN_SQL).not.toContain("runtime_observation_candidate_subject_v1");
    for(const authority of [access(null),access(["list_projects"]),access([RUNTIME_CANDIDATE_DISCOVERY_TOOL],"2000-01-01T00:00:00.000Z")]){
      queryDb.mockClear();
      requireCurrentProjectAuthority.mockResolvedValueOnce(authority);
      await expect(reader.searchForMcpClient(project,user,tokenId,{subjectId:first.subjectId})).rejects.toMatchObject({status:403});
      expect(queryDb.mock.calls.some(c=>c[0]===NATIVE_RUNTIME_SUBJECT_SCAN_SQL)).toBe(false);
    }
    queryDb.mockClear();
    queryDb.mockResolvedValueOnce({rows:[]});
    await expect(reader.searchForMcpClient(project,user,tokenId,{subjectId:first.subjectId})).rejects.toMatchObject({status:403});
    expect(queryDb.mock.calls.some(c=>c[0]===NATIVE_RUNTIME_SUBJECT_SCAN_SQL)).toBe(false);
    queryDb.mockClear();
    await expect(reader.searchForMcpClient(project,user,undefined,{subjectId:first.subjectId})).rejects.toMatchObject({status:403});
    expect(queryDb).not.toHaveBeenCalled();
  });

  it("refuses disclosure if named consent expires during the native scan or transaction settlement",async()=>{
    const tokenId=uuid(20);
    const deadline=Date.parse("2026-12-01T10:00:00.000Z");
    let now=deadline-2,settledAt=deadline-1,committedAt=deadline-1,commits=0;
    const clock=jest.spyOn(Date,"now").mockImplementation(()=>now);
    try{
      const queryDb=jest.fn(async(sql:string)=>{
        if(sql===NATIVE_RUNTIME_SUBJECT_SCAN_SQL){
          now=settledAt;
          return {rows:[scan([item(12)])]};
        }
        return {rows:[{scopes:"read"}]};
      });
      const transaction=jest.fn(async(fn:(client:unknown)=>Promise<unknown>)=>{
        const result=await fn({query:queryDb});
        // DatabaseService still awaits COMMIT after the callback has succeeded.
        commits++;
        now=committedAt;
        return result;
      });
      const requireCurrentProjectAuthority=jest.fn(async()=>({settings:{externalMcpAccess:{
        enabled:true,revision:1,clients:[{tokenId,clientName:"Fixture",scopes:["read"],
          allowedTools:[RUNTIME_CANDIDATE_DISCOVERY_TOOL],expiresAt:new Date(deadline).toISOString()}]
      }}}));
      const reader=new RuntimeObservationNativeReader({transaction} as unknown as DatabaseService,{requireCurrentProjectAuthority});
      const read=()=>reader.searchForMcpClient(project,user,tokenId,{subjectId:first.subjectId});
      await expect(read()).resolves.toMatchObject({status:"candidate_only",authorityAssertion:"none",
        candidates:[{versionId:uuid(12)}]});
      for(const end of [deadline,deadline+1]){
        // Independent simulated requests. Advance the clock only inside the scan.
        now=deadline-1;
        settledAt=end;
        queryDb.mockClear();
        await expect(read()).rejects.toMatchObject({status:403});
        expect(queryDb).toHaveBeenCalledWith(NATIVE_RUNTIME_SUBJECT_SCAN_SQL,[project,user,null,8192,65_536,26,first.subjectId]);
      }
      // The subject scan and its in-transaction expiry fence succeed, but
      // the transaction settles at or after expiry. No candidate page may escape.
      settledAt=deadline-1;
      for(const end of [deadline,deadline+1]){
        now=deadline-2;
        committedAt=end;
        const before=commits;
        queryDb.mockClear();
        await expect(read()).rejects.toMatchObject({status:403});
        expect(commits).toBe(before+1);
        expect(queryDb).toHaveBeenCalledWith(NATIVE_RUNTIME_SUBJECT_SCAN_SQL,[project,user,null,8192,65_536,26,first.subjectId]);
      }
      // A fresh simulated request that settles within the same grant succeeds.
      now=deadline-2;
      committedAt=deadline-1;
      await expect(read()).resolves.toMatchObject({status:"candidate_only",candidates:[{versionId:uuid(12)}]});
      now=deadline;
      queryDb.mockClear();
      await expect(read()).rejects.toMatchObject({status:403});
      expect(queryDb.mock.calls.some(c=>c[0]===NATIVE_RUNTIME_SUBJECT_SCAN_SQL)).toBe(false);
    }finally{
      clock.mockRestore();
    }
  });

});


describe("native version review retains inconclusive same-context attempts", () => {
  it("retains exact historical versions of both observed and inconclusive attempts without granting reliance", () => {
    const additional = { documentId: uuid(12), versionId: uuid(13) };
    for (const kind of ["blocked", "unknown"] as const) {
      const inconclusive: RuntimeObservation = { ...first, eventId: "event-3", evidenceId: "evidence-3", fact: { kind } };
      const r = row({ versions: [version(prior, body(first)), version(additional, body(inconclusive)), version(incoming, body(next))] });
      const actual = compare(r, [incoming, prior, additional]);
      expect(actual).toMatchObject({ status: "candidate_only", disposition: "limited_observation", historyCompleteness: "unknown",
        reportedEvidenceIds: ["evidence-1", "evidence-3"], reportedRelatedSources: [
          { ...prior, bodySha256: createHash("sha256").update(body(first), "utf8").digest("hex"), reportedEvidenceId: "evidence-1" },
          { ...additional, bodySha256: createHash("sha256").update(body(inconclusive), "utf8").digest("hex"), reportedEvidenceId: "evidence-3" }
        ], authorityAssertion: "none", coverageAssertion: "none", removalAssertion: "none", repairAuthorization: "none" });
    }
  });
});
