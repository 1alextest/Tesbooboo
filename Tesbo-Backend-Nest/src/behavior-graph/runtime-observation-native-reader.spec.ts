import { createHash } from "node:crypto";
import { RuntimeObservationNativeReader, projectNativeRuntimeCandidates, NATIVE_RUNTIME_CANDIDATE_READ_SQL,
  RUNTIME_CANDIDATE_SCHEMA, projectNativeRuntimeHistory, NATIVE_RUNTIME_HISTORY_READ_SQL, type NativeObservationReadRow, type NativeObservationRef } from "./runtime-observation-native-reader";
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
const row=(patch:Partial<NativeObservationReadRow>={}):NativeObservationReadRow=>({
  projectMembershipId:uuid(7),organizationMembershipId:uuid(8),versions:[
    {...prior,projectId:project,body:body(first)},{...incoming,projectId:project,body:body(next)}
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
  it("preserves reported conflicts with their exact source basis without authorizing repair",()=>{
    const changed={...next,fact:{...next.fact,effectFingerprint:hash("e")}};
    const r=row();r.versions[1].body=body(changed);
    expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"reported_identity_or_effect_conflict",
      reportedEvidenceIds:["evidence-1"],repairAuthorization:"none"});
  });
  it("distinguishes reported replay within the selected versions from global identity proof",()=>{
    const r=row();r.versions[1].body=body(first);
    expect(compare(r)).toMatchObject({status:"candidate_only",disposition:"reported_replay_in_selection",historyCompleteness:"unknown"});
    r.versions[1].body=body({...first,subjectId:"different"});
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
      const r=row();r.versions[1].body=invalid;
      expect(compare(r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
    }
    const large=row();large.versions[1].body="x".repeat(8193);
    expect(compare(large)).toEqual({status:"unavailable",reason:"selection_unavailable"});
  });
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
    expect(query).toHaveBeenCalledWith(NATIVE_RUNTIME_CANDIDATE_READ_SQL,[project,user,JSON.stringify([incoming,prior]),8192]);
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
    r.versions[1].body = body(value);
    r.versions.unshift({ ...unrelatedRef, projectId: project, body: body(unrelated) });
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


describe("bounded retained document history",()=>{
  const historyRow=(truncated=false)=>({...row(),versions:[row().versions[1],row().versions[0]],windowTruncated:truncated});
  it("discovers earlier exact versions without supplied history IDs and preserves candidate-only claims",()=>{
    const changed={...next,fact:{...next.fact,effectFingerprint:hash("e")}};
    const r=historyRow();r.versions[0].body=body(changed);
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
    r.versions=[r.versions[0],...Array.from({length:64},(_,i)=>({documentId:incoming.documentId,
      versionId:uuid(100+i),projectId:project,body:body({...first,eventId:"event-"+(100+i),evidenceId:"evidence-"+(100+i)})}))];
    expect(projectNativeRuntimeHistory(project,incoming,r)).toMatchObject({status:"candidate_only",windowTruncated:true,
      historyCompleteness:"unknown",disposition:"history_incomplete"});
    r.versions[1].body="x".repeat(8193);
    expect(projectNativeRuntimeHistory(project,incoming,r)).toEqual({status:"unavailable",reason:"selection_unavailable"});
    r.versions[1].body="{";
    expect(projectNativeRuntimeHistory(project,incoming,r)).toEqual({status:"unavailable",reason:"invalid_candidate_or_conflicting_identity"});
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
    expect(query).toHaveBeenCalledWith(NATIVE_RUNTIME_HISTORY_READ_SQL,[project,user,incoming.documentId,incoming.versionId,8192,65,65]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
