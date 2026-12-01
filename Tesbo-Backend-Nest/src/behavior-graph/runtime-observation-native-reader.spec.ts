import { createHash } from "node:crypto";
import { knowledgeDocumentContentDigest } from "../legacy/knowledge-document-revision";
import { RuntimeObservationNativeReader, projectNativeRuntimeCandidates, NATIVE_RUNTIME_CANDIDATE_READ_SQL,
  projectNativeRuntimeHistory, NATIVE_RUNTIME_HISTORY_READ_SQL,
  RUNTIME_CANDIDATE_SCHEMA, type NativeObservationReadRow, type NativeObservationRef, type NativeObservationVersionRow } from "./runtime-observation-native-reader";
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
