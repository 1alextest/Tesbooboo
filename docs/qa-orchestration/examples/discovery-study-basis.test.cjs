const assert=require('node:assert/strict');
const test=require('node:test');
const {freezePairedDiscovery,verifyFrozenDiscovery,verifySubjectPacket,verifyPairedDelivery}=require('./discovery-study-basis.cjs');
const {createHash}=require('node:crypto');
const copy=structuredClone;
const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(value,null,2)+'\n').digest('hex');
function practiceStudy(){
  const pair=(id,expectedDisposition,targets=[])=>({id,ordinaryTrialId:id+'-1',candidateTrialId:id+'-2',
    input:{story:'Review this isolated change',acceptanceCriteria:'',context:'Authorized source excerpt',language:'en',requestedCount:3},expectedDisposition,targets});
  return {scopeRef:'practice:scope',cutoffRef:'practice:cutoff',rubricRef:'practice:rubric',
    settings:{nativeBuildRef:'practice:build',modelRef:'practice:model',clientRef:'practice:client',grantRef:'practice:read-only',
      budget:{maxWallMs:20000,maxToolCalls:0,maxOutputTokens:2000}},ordinaryMethodRef:'practice:ordinary',candidateMethodRef:'practice:candidate',candidateMethod:'Review possible downstream effects.',
    pairs:[pair('p1','FINDINGS',[{id:'private-target',kind:'RISK',oracleRef:'private-oracle'}]),pair('p2','NO_FINDINGS'),pair('p3','UNKNOWN')]};
}
test('freeze balanced pairs; only intended context changes; private labels stay outside subjects',()=>{
  const study=practiceStudy();const {manifest,subjectPackets}=freezePairedDiscovery(study);
  assert.equal(manifest.trials.length,6);assert.equal(subjectPackets.length,6);
  assert.equal(manifest.ref,freezePairedDiscovery(study).manifest.ref);
  assert.equal(verifyFrozenDiscovery(manifest,manifest.ref),manifest);
  for(let i=0;i<6;i+=2){
    const a=verifySubjectPacket(subjectPackets[i],manifest,manifest.ref),b=verifySubjectPacket(subjectPackets[i+1],manifest,manifest.ref);
    assert.deepEqual(b,{...a,context:a.context+'\n\n'+study.candidateMethod});
    assert.deepEqual(Object.keys(subjectPackets[i]),['trialId','subjectInputRef','input']);
    assert.equal(/private-target|private-oracle|expectedDisposition|candidateMethodRef|rubricRef/.test(JSON.stringify([subjectPackets[i],subjectPackets[i+1]])),false);
  }
  study.pairs[0].input.context='changed after freeze';study.settings.budget.maxToolCalls=3;
  assert.equal(verifySubjectPacket(subjectPackets[0],manifest,manifest.ref).context,'Authorized source excerpt');
  assert.equal(manifest.settings.budget.maxToolCalls,0);
});
test('reject modified private oracle, assignment, budget and recomputed manifest against original pin',()=>{
  const {manifest}=freezePairedDiscovery(practiceStudy());const pin=manifest.ref;
  for(const mutate of [m=>m.trials[0].targets[0].oracleRef='changed',m=>m.trials[0].arm='candidate',m=>m.settings.budget.maxToolCalls=5]){
    const m=copy(manifest);mutate(m);assert.throws(()=>verifyFrozenDiscovery(m,pin),/digest mismatch/);
    const {ref,...body}=m;m.ref=digest(body);assert.throws(()=>verifyFrozenDiscovery(m,pin),/digest mismatch/);
  }
});
test('reject stale, tampered, cross-trial or extra-field delivery',()=>{
  const {manifest,subjectPackets}=freezePairedDiscovery(practiceStudy());const pin=manifest.ref;
  let p=copy(subjectPackets[0]);p.input.context='different';assert.throws(()=>verifySubjectPacket(p,manifest,pin),/input digest/);
  p=copy(subjectPackets[0]);p.trialId=subjectPackets[1].trialId;assert.throws(()=>verifySubjectPacket(p,manifest,pin),/input digest/);
  p=copy(subjectPackets[0]);p.oracleRef='private';assert.throws(()=>verifySubjectPacket(p,manifest,pin),/subject packet fields/);
  p=copy(subjectPackets[0]);p.input.oracleRef='private';assert.throws(()=>verifySubjectPacket(p,manifest,pin),/native input fields/);
  const authorized=verifySubjectPacket(subjectPackets[0],manifest,pin);authorized.story='local mutation';
  assert.notEqual(authorized.story,subjectPackets[0].input.story);
});
test('reject invalid, unbalanced or answer-bearing input before freeze',()=>{
  let s=practiceStudy();s.pairs[0].input.oracleRef='private';assert.throws(()=>freezePairedDiscovery(s),/input fields/);
  s=practiceStudy();s.pairs[1].candidateTrialId=s.pairs[0].ordinaryTrialId;assert.throws(()=>freezePairedDiscovery(s),/duplicate paired assignment/);
  s=practiceStudy();s.pairs.pop();assert.throws(()=>freezePairedDiscovery(s),/insufficient-evidence controls/);
  s=practiceStudy();s.pairs[0].targets=[];assert.throws(()=>freezePairedDiscovery(s),/target\/control inventory/);
  s=practiceStudy();s.settings.budget.maxWallMs=0;assert.throws(()=>freezePairedDiscovery(s),/budget/);
  const {manifest}=freezePairedDiscovery(practiceStudy());const m=copy(manifest);m.trials.pop();const {ref,...body}=m;m.ref=digest(body);
  assert.throws(()=>verifyFrozenDiscovery(m,m.ref),/Unmatched paired assignment/);
});


test('integrated blinded scoring preserves missing trials and rejects mismatched observed execution',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const receipt=trial=>({
    trialId:trial.id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,
    outputRef:'practice:output:'+trial.id,reviewRef:'practice:review:'+trial.id,
    disposition:'FINDINGS',review:'COMPLETE',
    claims:[{id:'claim-1',verdict:'CONFIRMED',targetId:'private-target',evidenceRef:'practice:oracle'}],
    execution:{
      attemptRef:'practice:attempt:'+trial.id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+trial.id,
      subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
      usage:{wallMs:100,toolCalls:0,outputTokens:50}
    }
  });
  const receipts=manifest.trials.slice(0,2).map(receipt);
  const result=scoreDiscovery(manifest,receipts,manifest.ref);
  assert.equal(result.purpose,'BLINDED_TRIAL');
  for(const arm of result.arms){
    assert.equal(arm.assigned,3);assert.equal(arm.available,1);
    assert.deepEqual(arm.risk,{assigned:1,discovered:1,missed:0,unknown:0,unavailable:0});
    assert.equal(arm.controls.UNAVAILABLE,2);
  }
  const mutations=[
    [r=>delete r.execution,/execution observation fields/],
    [r=>r.execution.attemptOrdinal=2,/First-attempt/],
    [r=>r.execution.runtimeEvidenceRef='',/First-attempt/],
    [r=>r.execution.subjectInputRef=manifest.trials[1].subjectInputRef,/input mismatch/],
    [r=>r.execution.methodRef=manifest.methods.candidateRef,/method mismatch/],
    [r=>r.execution.configuration.modelRef='different',/configuration mismatch/],
    [r=>delete r.execution.usage.outputTokens,/usage fields/],
    [r=>r.execution.usage.wallMs=-1,/invalid execution usage/],
    [r=>r.execution.usage.toolCalls=1,/exceeds frozen budget/]
  ];
  for(const [mutate,reason] of mutations){
    const altered=copy(receipts);mutate(altered[0]);assert.throws(()=>scoreDiscovery(manifest,altered,manifest.ref),reason);
  }
  const reused=copy(receipts);reused[1].execution.attemptRef=reused[0].execution.attemptRef;
  assert.throws(()=>scoreDiscovery(manifest,reused,manifest.ref),/attempt reused/);
  const changed=copy(manifest);changed.trials[0].targets[0].oracleRef='unreviewed';
  assert.throws(()=>scoreDiscovery(changed,receipts,manifest.ref),/digest mismatch/);
});

const {ARTIFACT_DOMAINS,prepareCrossArtifactContext,bindCrossArtifactCitation,crossArtifactPracticeStudy}=require('./cross-artifact-calibration.cjs');

test('cross-artifact practice uses the existing frozen paired-study owner without exposing private targets',()=>{
  const study=crossArtifactPracticeStudy();
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  assert.equal(manifest.trials.length,12);
  assert.equal(subjectPackets.length,12);
  for (const packet of subjectPackets) {
    const input=verifySubjectPacket(packet,manifest,manifest.ref);
    const basis=JSON.parse(input.context.split('\n',1)[0]);
    assert.deepEqual(Object.keys(basis.domains),ARTIFACT_DOMAINS);
    assert.equal(prepareCrossArtifactContext(basis),input.context.split('\n',1)[0]);
    assert.doesNotMatch(input.context,/private:|practice-oracle:|expectedDisposition|rubricRef/);
  }
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const score=scoreDiscovery(manifest,[],manifest.ref);
  for (const arm of score.arms) {
    assert.equal(arm.assigned,6);
    assert.equal(arm.available,0);
    assert.equal(arm.risk.unavailable,3);
    assert.equal(arm.requirementGap.unavailable,1);
    assert.equal(arm.controls.UNAVAILABLE,3);
    assert.equal(arm.risk.discovered,0);
  }
  const controls=Object.fromEntries(study.pairs.map(p=>[p.id,p.expectedDisposition]));
  assert.deepEqual(controls,{code:'FINDINGS',manual:'FINDINGS',policy:'FINDINGS',clean:'NO_FINDINGS',unknown:'UNKNOWN',temporal:'NO_FINDINGS'});
  for(const id of ['manual','policy']){
    const pair=study.pairs.find(p=>p.id===id);
    assert.equal(JSON.parse(pair.input.context).domains.implementation.availability,'not_applicable');
  }
  const unavailable=JSON.parse(study.pairs.find(p=>p.id==='unknown').input.context);
  assert.deepEqual(unavailable.domains.policy.records,[]);
  assert.equal(unavailable.domains.policy.availability,'unavailable');
});

test('exact citation binds source domain and revision without conferring semantic or transfer authority',()=>{
  const study=crossArtifactPracticeStudy();
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  const input=verifySubjectPacket(subjectPackets.find(p=>p.trialId==='temporal-2'),manifest,manifest.ref);
  const cite=(revision,excerpt)=>bindCrossArtifactCitation(input.context,{domain:'policy',id:'refund-policy',revision,excerpt});
  assert.deepEqual(cite('v3','the requester cannot approve their own refund'),{
    domain:'policy',id:'refund-policy',revision:'v3',role:'approved',
    interval:'within_recorded_interval',scopeRef:study.scopeRef,
    semanticVerdict:'not_adjudicated',transferAuthority:'not_established'
  });
  assert.equal(cite('v1','A clerk may approve').interval,'outside_recorded_interval');
  assert.equal(cite('v4','An automatic refund').interval,'outside_recorded_interval');
  assert.equal(cite('v5','Remove independent approval').role,'rejected');
  assert.throws(()=>cite('v3','An automatic refund'),/exact supplied artifact revision/);
  assert.throws(()=>cite('v3','Reconcile the actor'),/exact supplied artifact revision/);
  assert.throws(()=>bindCrossArtifactCitation(input.context,{domain:'requirement',id:'refund-policy',revision:'v3',excerpt:'independent supervisor'}),/exact supplied artifact revision/);
  const manual=verifySubjectPacket(subjectPackets.find(p=>p.trialId==='manual-1'),manifest,manifest.ref);
  assert.equal(bindCrossArtifactCitation(manual.context,{domain:'user_manual',id:'refund-guide',revision:'v3',excerpt:'The clerk clicks Approve'}).role,'candidate');
  const unknown=verifySubjectPacket(subjectPackets.find(p=>p.trialId==='unknown-1'),manifest,manifest.ref);
  assert.throws(()=>bindCrossArtifactCitation(unknown.context,{domain:'policy',id:'refund-policy',revision:'v3',excerpt:'independent supervisor'}),/exact supplied artifact revision/);
});

test('cross-artifact context fails closed for missing, contradictory or foreign inventory',()=>{
  const context=crossArtifactPracticeStudy().pairs[0].input.context;
  const basis=JSON.parse(context);
  const change=(mutate,reason)=>{const changed=copy(basis);mutate(changed);assert.throws(()=>prepareCrossArtifactContext(changed),reason)};
  change(x=>delete x.domains.user_manual,/explicit disposition/);
  change(x=>x.domains.policy.availability='unavailable',/conflicts with record/);
  change(x=>x.domains.policy.records[0].scopeRef='foreign-project',/scoped artifact/);
  change(x=>x.domains.policy.records.push(copy(x.domains.policy.records[0])),/Duplicate exact/);
  change(x=>x.asOf='2026-02-31',/identity or date/);
  change(x=>{x.domains.policy.records[0].from='2027-01-01';x.domains.policy.records[0].to='2026-12-31'},/scoped artifact or interval/);
  change(x=>x.domains.policy.records[0].excerpt='x'.repeat(4001),/scoped artifact/);
  change(x=>x.domains.policy.records[0].oracleRef='private-label',/scoped artifact/);
  change(x=>x.purpose='LIVE_PROJECT_CONTEXT',/calibration identity/);
  const temporal=JSON.parse(crossArtifactPracticeStudy().pairs.find(p=>p.id==='temporal').input.context);
  const canonical=prepareCrossArtifactContext(temporal);
  temporal.domains.policy.records.reverse();
  assert.equal(prepareCrossArtifactContext(temporal),canonical);
});

test('whole-system practice adds operating context without altering the original artifact protocol',()=>{
  const {WHOLE_SYSTEM_DOMAINS,wholeSystemPracticeStudy}=require('./cross-artifact-calibration.cjs');
  const study=wholeSystemPracticeStudy();
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  assert.equal(manifest.trials.length,10);
  for(const packet of subjectPackets){
    const input=verifySubjectPacket(packet,manifest,manifest.ref);
    const context=input.context.split('\n',1)[0],basis=JSON.parse(context);
    assert.deepEqual(Object.keys(basis.domains),WHOLE_SYSTEM_DOMAINS);
    assert.equal(prepareCrossArtifactContext(basis),context);
    assert.doesNotMatch(input.context,/private:|practice-oracle:|expectedDisposition/);
  }
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  for(const arm of scoreDiscovery(manifest,[],manifest.ref).arms){
    assert.equal(arm.assigned,5);
    assert.equal(arm.available,0);
    assert.equal(arm.risk.unavailable,3);
    assert.equal(arm.requirementGap.unavailable,2);
    assert.equal(arm.controls.UNAVAILABLE,2);
  }
  const original=crossArtifactPracticeStudy();
  assert.equal(original.pairs.length,6);
  assert.equal(Object.keys(JSON.parse(original.pairs[0].input.context).domains).length,10);
});

test('configuration, unit contracts, operational observations and partial scope retain exact provenance',()=>{
  const {wholeSystemPracticeStudy}=require('./cross-artifact-calibration.cjs');
  const {manifest,subjectPackets}=freezePairedDiscovery(wholeSystemPracticeStudy());
  const context=id=>verifySubjectPacket(subjectPackets.find(p=>p.trialId===id+'-2'),manifest,manifest.ref).context;
  const cite=(id,domain,ref,revision,excerpt)=>bindCrossArtifactCitation(context(id),{domain,id:ref,revision,excerpt});
  assert.equal(cite('configuration','effective_configuration','warehouse-profile','rev2','deployed source commit unchanged').role,'observed');
  assert.equal(cite('configuration','execution','issue-run','run1','before configuration rev2').role,'historical');
  assert.equal(cite('units','interface_contract','supplier-feed','v3','12 individual items').role,'approved');
  assert.equal(cite('units','execution','feed-run','attempt1','ledger contains 2 individual items').semanticVerdict,'not_adjudicated');
  assert.equal(cite('outcome','operational_observation','issue-telemetry','window1','7 seconds').transferAuthority,'not_established');
  const observed=cite('partial','effective_configuration','warehouse-profile','test-rev1','Test tenant A');
  assert.equal(observed.inventoryAvailability,'partial');
  assert.throws(()=>cite('partial','effective_configuration','warehouse-profile','test-rev1','Production warehouse B'),/exact supplied artifact revision/);
  const basis=JSON.parse(context('partial').split('\n',1)[0]);
  assert.match(basis.domains.effective_configuration.reason,/production warehouse B/);
  assert.equal(basis.domains.interface_contract.availability,'not_applicable');
  const changed=copy(basis);changed.domains.effective_configuration.records=[];
  assert.throws(()=>prepareCrossArtifactContext(changed),/Availability conflicts/);
  delete basis.domains.operational_observation;
  assert.throws(()=>prepareCrossArtifactContext(basis),/explicit disposition/);
});

test('Skills review practice reuses the whole-system vocabulary and frozen study without inventing artifact families',()=>{
  const {WHOLE_SYSTEM_DOMAINS,skillsReviewPracticeStudy}=require('./cross-artifact-calibration.cjs');
  const study=skillsReviewPracticeStudy();
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  assert.equal(manifest.trials.length,12);
  assert.equal(subjectPackets.length,12);
  for(const packet of subjectPackets){
    const input=verifySubjectPacket(packet,manifest,manifest.ref);
    const context=input.context.split('\n',1)[0],basis=JSON.parse(context);
    assert.deepEqual(Object.keys(basis.domains),WHOLE_SYSTEM_DOMAINS);
    assert.equal(prepareCrossArtifactContext(basis),context);
    assert.doesNotMatch(input.context,/private:|practice-oracle:|expectedDisposition|rubricRef/);
  }
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  for(const arm of scoreDiscovery(manifest,[],manifest.ref).arms){
    assert.equal(arm.assigned,6);
    assert.equal(arm.available,0);
    assert.equal(arm.risk.unavailable,4);
    assert.equal(arm.requirementGap.unavailable,3);
    assert.equal(arm.controls.UNAVAILABLE,2);
  }
  assert.deepEqual(Object.fromEntries(study.pairs.map(p=>[p.id,p.expectedDisposition])),
    {assignment:'FINDINGS',accessibility:'FINDINGS',specification:'FINDINGS',stale:'FINDINGS',clean:'NO_FINDINGS',unknown:'UNKNOWN'});
});

test('Skills review evidence distinguishes approval, effective assignment, design concerns and stale observations',()=>{
  const {skillsReviewPracticeStudy}=require('./cross-artifact-calibration.cjs');
  const {manifest,subjectPackets}=freezePairedDiscovery(skillsReviewPracticeStudy());
  const context=id=>verifySubjectPacket(subjectPackets.find(p=>p.trialId===id+'-2'),manifest,manifest.ref).context;
  const cite=(pair,domain,id,revision,excerpt)=>bindCrossArtifactCitation(context(pair),{domain,id,revision,excerpt});
  assert.equal(cite('assignment','decision','skill-review-decision','receipt-2','contains no assignment change').role,'observed');
  assert.equal(cite('assignment','skill','case-authoring','v2','preserve stable subject identity').role,'approved');
  assert.equal(cite('assignment','effective_configuration','project-A-case-assignment','assignment-rev7','bound to Skill case-authoring v1').role,'observed');
  assert.throws(()=>cite('assignment','effective_configuration','project-A-case-assignment','assignment-rev7','bound to Skill case-authoring v2'),/exact supplied artifact revision/);
  assert.equal(cite('accessibility','requirement','keyboard-review-req','v1','focus returns to the initiating control').role,'approved');
  assert.equal(cite('accessibility','design','skill-version-comparison','design-v5','focus on the page body').role,'candidate');
  assert.equal(cite('accessibility','execution','comparison-run','run1','keyboard traversal and focus restoration were not exercised').semanticVerdict,'not_adjudicated');
  assert.throws(()=>cite('accessibility','execution','comparison-run','run1','focus returns to the initiating control'),/exact supplied artifact revision/);
  assert.equal(cite('specification','design','skill-approval-spec','design-v6','machine client approve').transferAuthority,'not_established');
  assert.equal(cite('stale','execution','skill-version-labels','run2','design-v4 has not been tested').role,'historical');
  assert.throws(()=>cite('stale','execution','skill-version-labels','design-v4','Passed'),/exact supplied artifact revision/);
  assert.equal(cite('clean','execution','skill-approval-run','run3','next authoring operation records v1').role,'observed');
  assert.equal(cite('unknown','execution','skill-approval-run','run4','Approved v2').inventoryAvailability,'partial');
  assert.throws(()=>cite('unknown','effective_configuration','project-A-case-assignment','assignment-rev7','bound to Skill case-authoring v1'),/exact supplied artifact revision/);
});


// Practice controls for the proposed type-neutral participation contract. These
// are synthetic labels and data; they neither authorize nor exercise real retrieval.
function participationBasis(){
  const scopeRef='practice:source-participation';
  const domainKinds=['requirement','policy','user_manual','accessibility_review','release_approval','operations_record'];
  const participation=(selected=true,read='permitted',processing='permitted',basisGeneration='g2',effectiveGeneration='g2')=>
    ({selected,read,processing,basisGeneration,effectiveGeneration});
  const record=(id,role,excerpt)=>({id,revision:'v1',scopeRef,role,from:null,to:null,excerpt});
  const inventory=(availability,reason,records,p)=>({availability,reason,records,participation:p});
  return {purpose:'SYNTHETIC_PARTICIPATION_CALIBRATION',scopeRef,asOf:'2026-11-28',changeRef:'practice:policy-selection',domainKinds,
    domains:{
      requirement:inventory('supplied','Selected current evidence.',[record('r1','approved','Independent review is required.')],participation()),
      policy:inventory('unavailable','Processing permission for this destination is not established.',[],participation(true,'permitted','denied')),
      user_manual:inventory('excluded','This source kind is not selected.',[],participation(false)),
      accessibility_review:inventory('partial','Only part of the selected inventory is available.',[record('a1','candidate','Proposed focus behavior needs verification.')],participation()),
      release_approval:inventory('complete_empty','The bounded authorized inventory was completely searched.',[],participation()),
      operations_record:inventory('unavailable','Selection changed before processing.',[],participation(true,'permitted','permitted','g1','g2'))
    }};
}
test('type-neutral practice accepts a fixture-defined vocabulary and binds only supplied evidence',()=>{
  const basis=participationBasis();
  const context=prepareCrossArtifactContext(basis);
  assert.equal(prepareCrossArtifactContext(JSON.parse(context)),context);
  const parsed=JSON.parse(context);
  assert.deepEqual(Object.keys(parsed.domains),basis.domainKinds);
  assert.equal(parsed.domains.policy.participation.read,'permitted');
  assert.equal(parsed.domains.policy.participation.processing,'denied');
  assert.equal(parsed.domains.user_manual.availability,'excluded');
  assert.equal(parsed.domains.release_approval.availability,'complete_empty');
  const cited=bindCrossArtifactCitation(context,{domain:'accessibility_review',id:'a1',revision:'v1',excerpt:'Proposed focus behavior'});
  assert.equal(cited.role,'candidate');
  assert.equal(cited.inventoryAvailability,'partial');
  assert.equal(cited.semanticVerdict,'not_adjudicated');
  assert.equal(cited.transferAuthority,'not_established');
  assert.throws(()=>bindCrossArtifactCitation(context,{domain:'policy',id:'p1',revision:'v1',excerpt:'secret policy'}),/exact supplied artifact revision/);
  assert.throws(()=>bindCrossArtifactCitation(context,{domain:'user_manual',id:'m1',revision:'v1',excerpt:'unselected manual'}),/exact supplied artifact revision/);
  assert.throws(()=>bindCrossArtifactCitation(context,{domain:'unlisted',id:'u1',revision:'v1',excerpt:'anything'}),/selected calibration vocabulary/);
});
test('practice refuses type inventory gaps, stale generations, and selection or processing mismatches',()=>{
  const basis=participationBasis();
  const invalid=(mutate,message)=>{const b=copy(basis);mutate(b);assert.throws(()=>prepareCrossArtifactContext(b),message)};
  invalid(b=>delete b.domains.accessibility_review,/explicit disposition/);
  invalid(b=>b.domainKinds.push('accessibility_review'),/calibration identity/);
  invalid(b=>b.domainKinds.push('__proto__'),/calibration identity/);
  invalid(b=>b.domainKinds.push('constructor'),/calibration identity/);
  invalid(b=>{b.domains.policy.availability='supplied';b.domains.policy.records=[copy(b.domains.requirement.records[0])]},/cannot be supplied/);
  invalid(b=>{b.domains.requirement.participation.read='denied'},/cannot be supplied/);
  invalid(b=>{b.domains.requirement.participation.processing='unknown'},/cannot be supplied/);
  invalid(b=>{b.domains.operations_record.availability='complete_empty'},/cannot be supplied/);
  invalid(b=>{b.domains.user_manual.availability='unavailable'},/Unselected inventory/);
  invalid(b=>{b.domains.user_manual.participation.selected=true},/Excluded inventory/);
  invalid(b=>{b.domains.release_approval.records=[copy(b.domains.requirement.records[0])]},/conflicts with record inventory/);
  invalid(b=>{b.domains.policy.records=[copy(b.domains.requirement.records[0])]},/conflicts with record inventory/);
});

test('paired accounting preserves direction and unavailable opportunities rather than comparing only graded arms',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const study=practiceStudy();
  study.pairs.push({...copy(study.pairs[0]),id:'p4',ordinaryTrialId:'p4-1',candidateTrialId:'p4-2'});
  const {manifest}=freezePairedDiscovery(study);
  const receipt=(id,disposition,claims=[],review='COMPLETE')=>{
    const trial=manifest.trials.find(t=>t.id===id);
    return {trialId:id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,outputRef:'practice:output:'+id,
      reviewRef:'practice:review:'+id,disposition,review,claims,
      execution:{attemptRef:'practice:attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+id,
        subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
        configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
        usage:{wallMs:100,toolCalls:0,outputTokens:50}}};
  };
  const found=[{id:'claim',verdict:'CONFIRMED',targetId:'private-target',evidenceRef:'practice:oracle'}];
  const receipts=[
    receipt('p1-1','NO_FINDINGS'),receipt('p1-2','FINDINGS',found),
    receipt('p2-1','NO_FINDINGS'), // candidate missing on a legitimate clean control
    receipt('p3-1','UNKNOWN'),receipt('p3-2','NO_FINDINGS'),
    receipt('p4-1','FINDINGS',found) // candidate missing on a seeded risk
  ];
  const score=scoreDiscovery(manifest,receipts,manifest.ref);
  const p=score.pairedOutcomes;
  assert.equal(p.orientation,'ORDINARY_ROW_CANDIDATE_COLUMN');
  assert.equal(p.assignedPairs,4);
  assert.equal(p.risk.MISSED.DISCOVERED,1);
  assert.equal(p.risk.DISCOVERED.UNAVAILABLE,1);
  assert.equal(p.controls.MATCH.UNAVAILABLE,1);
  assert.equal(p.controls.MATCH.MISMATCH,1);
  const total=m=>Object.values(m).flatMap(Object.values).reduce((a,b)=>a+b,0);
  assert.equal(total(p.risk),2);
  assert.equal(total(p.requirementGap),0);
  assert.equal(total(p.controls),2);
  // These two distinct control kinds cannot compensate for one another.
  assert.equal(p.controlsByExpectedDisposition.NO_FINDINGS.MATCH.UNAVAILABLE,1);
  assert.equal(p.controlsByExpectedDisposition.UNKNOWN.MATCH.MISMATCH,1);
  const candidate=score.arms.find(a=>a.arm==='candidate');
  assert.equal(candidate.controlsByExpectedDisposition.NO_FINDINGS.UNAVAILABLE,1);
  assert.equal(candidate.controlsByExpectedDisposition.UNKNOWN.MISMATCH,1);
  for(const [ordinary,columns] of Object.entries(p.controls)) {
    for(const [other,count] of Object.entries(columns)) {
      assert.equal(p.controlsByExpectedDisposition.NO_FINDINGS[ordinary][other]+
        p.controlsByExpectedDisposition.UNKNOWN[ordinary][other],count);
    }
  }
  const common=[receipt('p2-1','NO_FINDINGS'),receipt('p3-1','UNKNOWN')];
  const cleanPass=scoreDiscovery(manifest,[...common,receipt('p2-2','NO_FINDINGS'),receipt('p3-2','NO_FINDINGS')],manifest.ref);
  const abstentionPass=scoreDiscovery(manifest,[...common,receipt('p2-2','UNKNOWN'),receipt('p3-2','UNKNOWN')],manifest.ref);
  assert.deepEqual(cleanPass.pairedOutcomes.controls,abstentionPass.pairedOutcomes.controls);
  assert.equal(cleanPass.pairedOutcomes.controlsByExpectedDisposition.NO_FINDINGS.MATCH.MATCH,1);
  assert.equal(cleanPass.pairedOutcomes.controlsByExpectedDisposition.UNKNOWN.MATCH.MISMATCH,1);
  assert.equal(abstentionPass.pairedOutcomes.controlsByExpectedDisposition.NO_FINDINGS.MATCH.MISMATCH,1);
  assert.equal(abstentionPass.pairedOutcomes.controlsByExpectedDisposition.UNKNOWN.MATCH.MATCH,1);
  const empty=scoreDiscovery(manifest,[],manifest.ref).pairedOutcomes;
  assert.equal(empty.risk.UNAVAILABLE.UNAVAILABLE,2);
  assert.equal(empty.controls.UNAVAILABLE.UNAVAILABLE,2);
  assert.equal(empty.controlsByExpectedDisposition.NO_FINDINGS.UNAVAILABLE.UNAVAILABLE,1);
  assert.equal(empty.controlsByExpectedDisposition.UNKNOWN.UNAVAILABLE.UNAVAILABLE,1);
  assert.deepEqual(scoreDiscovery(manifest,[...receipts].reverse(),manifest.ref).pairedOutcomes,p);
  const calibration={schemaVersion:1,ref:'practice:unpaired',purpose:'CALIBRATION',trials:[
    {id:'c',arm:'candidate',subjectInputRef:'practice:input',expectedDisposition:'NO_FINDINGS',targets:[]}
  ]};
  assert.equal(scoreDiscovery(calibration,[],calibration.ref).pairedOutcomes,undefined);
});


test('Tesbo-shaped architecture and security practice reuses the existing paired study and explicit source participation',()=>{
  const {architectureSecurityPracticeStudy}=require('./cross-artifact-calibration.cjs');
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const study=architectureSecurityPracticeStudy();
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  assert.equal(manifest.trials.length,12);
  assert.equal(subjectPackets.length,12);
  assert.deepEqual(Object.fromEntries(study.pairs.map(p=>[p.id,p.expectedDisposition])),{
    'architecture-drift':'FINDINGS','control-verification-gap':'FINDINGS','approved-alternative':'NO_FINDINGS',
    'verified-control':'NO_FINDINGS','unknown-architecture':'UNKNOWN','unknown-control':'UNKNOWN'
  });
  for(const packet of subjectPackets){
    const input=verifySubjectPacket(packet,manifest,manifest.ref);
    const line=input.context.split('\n',1)[0],basis=JSON.parse(line);
    assert.equal(prepareCrossArtifactContext(basis),line);
    assert.doesNotMatch(input.context,/private:|practice-oracle:|expectedDisposition|rubricRef/);
  }
  for(const arm of scoreDiscovery(manifest,[],manifest.ref).arms){
    assert.equal(arm.assigned,6);
    assert.equal(arm.available,0);
    assert.equal(arm.risk.unavailable,1);
    assert.equal(arm.requirementGap.unavailable,1);
    assert.equal(arm.controlsByExpectedDisposition.NO_FINDINGS.UNAVAILABLE,2);
    assert.equal(arm.controlsByExpectedDisposition.UNKNOWN.UNAVAILABLE,2);
  }
  const context=id=>verifySubjectPacket(subjectPackets.find(p=>p.trialId===id+'-2'),manifest,manifest.ref).context;
  const cite=(pair,domain,id,revision,excerpt)=>bindCrossArtifactCitation(context(pair),{domain,id,revision,excerpt});
  assert.equal(cite('architecture-drift','architecture','knowledge-owner','v1','sole authority').role,'approved');
  assert.equal(cite('architecture-drift','implementation','publication-observation','build-b','separate published copy').role,'observed');
  assert.equal(cite('control-verification-gap','execution','publication-run','attempt-2','were not checked').semanticVerdict,'not_adjudicated');
  assert.equal(cite('approved-alternative','decision','adapter-decision','v2','forwarding adapter is permitted').role,'approved');
  assert.equal(cite('verified-control','execution','publication-run','attempt-4','matched the durable receipt').transferAuthority,'not_established');
  assert.throws(()=>cite('unknown-architecture','architecture','knowledge-owner','v1','sole authority'),/exact supplied artifact revision/);
  assert.throws(()=>cite('unknown-control','security_control','review-control','v1','authorized reviewer'),/exact supplied artifact revision/);
  assert.equal(cite('unknown-control','execution','publication-run','attempt-5','acknowledged').inventoryAvailability,'partial');
  const unknown=JSON.parse(context('unknown-control').split('\n',1)[0]);
  assert.equal(unknown.domains.security_control.participation.processing,'unknown');
  assert.equal(unknown.domains.security_control.availability,'unavailable');
});


test('coordinator verifies the complete paired delivery and returns only scoped native inputs',()=>{
  const {manifest,subjectPackets}=freezePairedDiscovery(practiceStudy());
  const expected=subjectPackets.map(({trialId,input})=>({trialId,input}));
  const actual=verifyPairedDelivery(manifest,manifest.ref,[...subjectPackets].reverse());
  assert.deepEqual(actual,expected);
  assert.doesNotMatch(JSON.stringify(actual),/private-target|private-oracle|expectedDisposition|rubricRef/);
  actual[0].input.context='local mutation';
  assert.notEqual(actual[0].input.context,subjectPackets[0].input.context);
  assert.throws(()=>verifyPairedDelivery(manifest,manifest.ref,subjectPackets.slice(1)),/Incomplete paired delivery/);
  assert.throws(()=>verifyPairedDelivery(manifest,manifest.ref,[subjectPackets[0],subjectPackets[0],...subjectPackets.slice(2)]),/duplicate delivery/);
  const sparse=copy(subjectPackets);delete sparse[1];
  assert.throws(()=>verifyPairedDelivery(manifest,manifest.ref,sparse),/delivery assignment/);
  const foreign=copy(subjectPackets);foreign[0].trialId='unassigned';
  assert.throws(()=>verifyPairedDelivery(manifest,manifest.ref,foreign),/delivery assignment/);
});
test('packet identity alone cannot qualify an intervention-confounded frozen delivery',()=>{
  const frozen=freezePairedDiscovery(practiceStudy());
  for(const [mutate,reason] of [
    [input=>input.story='Different assigned task',/nonintervention input/],
    [input=>input.acceptanceCriteria='Changed oracle-facing requirement',/nonintervention input/],
    [input=>input.requestedCount=4,/nonintervention input/],
    [input=>input.language='ru',/nonintervention input/],
    [input=>input.context='Different baseline context',/common context/],
    [input=>input.context+='\nAdditional unreviewed method',/intervention mismatch/]
  ]){
    const {manifest,subjectPackets}=copy(frozen);
    const packet=subjectPackets[1];mutate(packet.input);
    packet.subjectInputRef=digest(packet.input);
    manifest.trials[1].subjectInputRef=packet.subjectInputRef;
    const {ref,...body}=manifest;manifest.ref=digest(body);
    // Synthetic independently pinned malformed study, not a modification accepted against the original pin.
    assert.equal(verifyFrozenDiscovery(manifest,manifest.ref),manifest);
    assert.deepEqual(verifySubjectPacket(packet,manifest,manifest.ref),packet.input);
    assert.throws(()=>verifyPairedDelivery(manifest,manifest.ref,subjectPackets),reason);
  }
});

test('paired resource usage preserves assigned opportunities and never imputes missing cost as zero',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const study=practiceStudy();
  study.pairs.push({...copy(study.pairs[1]),id:'p4',ordinaryTrialId:'p4-1',candidateTrialId:'p4-2'});
  const {manifest}=freezePairedDiscovery(study);
  const receipt=(id,usage,review='COMPLETE')=>{
    const trial=manifest.trials.find(t=>t.id===id);
    return {trialId:id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,
      outputRef:'practice:output:'+id,reviewRef:'practice:review:'+id,disposition:trial.expectedDisposition,review,
      claims:trial.targets.map(t=>({id:'claim:'+t.id,verdict:'CONFIRMED',targetId:t.id,evidenceRef:t.oracleRef})),
      execution:{attemptRef:'practice:attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+id,
        subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
        configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),usage}};
  };
  const usage=(wallMs,outputTokens)=>({wallMs,toolCalls:0,outputTokens});
  const receipts=[receipt('p1-1',usage(100,50)),receipt('p1-2',usage(80,60)),
    receipt('p2-1',usage(0,0),'PARTIAL'),receipt('p3-2',usage(25,5))];
  const out=scoreDiscovery(manifest,receipts,manifest.ref);
  const expected={basis:'RECORDED_FIRST_ATTEMPT_USAGE_ONLY',orientation:'CANDIDATE_MINUS_ORDINARY',assignedPairs:4,
    availability:{BOTH_RECORDED:1,ORDINARY_ONLY:1,CANDIDATE_ONLY:1,NEITHER_RECORDED:1},
    metricAvailability:Object.fromEntries(['wallMs','toolCalls','outputTokens'].map(key=>[key,
      {BOTH_RECORDED:1,ORDINARY_ONLY:1,CANDIDATE_ONLY:1,NEITHER_RECORDED:1}])),pairs:[
      {pairId:'p1',state:'BOTH_RECORDED',ordinary:usage(100,50),candidate:usage(80,60),candidateMinusOrdinary:usage(-20,10)},
      {pairId:'p2',state:'ORDINARY_ONLY',ordinary:usage(0,0),candidate:null,candidateMinusOrdinary:null},
      {pairId:'p3',state:'CANDIDATE_ONLY',ordinary:null,candidate:usage(25,5),candidateMinusOrdinary:null},
      {pairId:'p4',state:'NEITHER_RECORDED',ordinary:null,candidate:null,candidateMinusOrdinary:null}
    ]};
  assert.deepEqual(out.pairedExecutionUsage,expected);
  assert.deepEqual(scoreDiscovery(manifest,[...receipts].reverse(),manifest.ref).pairedExecutionUsage,expected);
  assert.equal(out.rows.find(r=>r.id==='p2-1').review,'PARTIAL');
  assert.equal(out.rows.find(r=>r.id==='p2-2').delivery,'UNAVAILABLE');
  const empty=scoreDiscovery(manifest,[],manifest.ref).pairedExecutionUsage;
  assert.equal(empty.availability.NEITHER_RECORDED,4);
  assert.ok(empty.pairs.every(p=>p.candidateMinusOrdinary===null));
  const invalid=copy(receipts);invalid[0].execution.usage.wallMs=manifest.settings.budget.maxWallMs+1;
  assert.throws(()=>scoreDiscovery(manifest,invalid,manifest.ref),/exceeds frozen budget/);
  const calibration={schemaVersion:1,ref:'practice:calibration',purpose:'CALIBRATION',
    trials:[{id:'calibration',arm:'ordinary',subjectInputRef:'input',expectedDisposition:'NO_FINDINGS',targets:[]}]};
  assert.equal(scoreDiscovery(calibration,[],calibration.ref).pairedExecutionUsage,undefined);
});

test('failed and unreviewed first attempts preserve cost and provenance without earning adjudication credit',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const trial=id=>manifest.trials.find(t=>t.id===id);
  const record=(id,outcome,wallMs)=>({
    trialId:id,manifestRef:manifest.ref,subjectInputRef:trial(id).subjectInputRef,outcome,
    execution:{attemptRef:'practice:attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+id,
      subjectInputRef:trial(id).subjectInputRef,
      methodRef:trial(id).arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
      usage:{wallMs,toolCalls:0,outputTokens:0}}
  });
  const failed=record('p1-1','FAILED',100), unknown=record('p1-2','OUTCOME_UNKNOWN',50);
  const unreviewed=record('p2-1','REVIEW_UNAVAILABLE',20);
  const outputMissing=record('p3-2','OUTPUT_UNAVAILABLE',10);
  const records=[failed,unknown,unreviewed,outputMissing];
  const result=scoreDiscovery(manifest,[],manifest.ref,records);
  assert.deepEqual(result.pairedOutcomes,scoreDiscovery(manifest,[],manifest.ref).pairedOutcomes);
  assert.ok(result.rows.every(row=>row.delivery==='UNAVAILABLE'&&row.review==='NOT_REVIEWED'));
  assert.equal(result.pairedExecutionUsage.availability.BOTH_RECORDED,1);
  assert.equal(result.pairedExecutionUsage.pairs[0].candidateMinusOrdinary.wallMs,-50);
  assert.equal(result.pairedExecutionUsage.pairs[1].candidate,null);
  assert.equal(result.pairedExecutionUsage.pairs[2].ordinary,null);
  assert.deepEqual(result.executionAccounting.arms.map(x=>x.counts),[
    {ADJUDICATION_RECORDED:0,FAILED:1,OUTPUT_UNAVAILABLE:0,REVIEW_UNAVAILABLE:1,OUTCOME_UNKNOWN:0,NO_EXECUTION_RECORD:1},
    {ADJUDICATION_RECORDED:0,FAILED:0,OUTPUT_UNAVAILABLE:1,REVIEW_UNAVAILABLE:0,OUTCOME_UNKNOWN:1,NO_EXECUTION_RECORD:1}
  ]);
  assert.deepEqual(result.executionAccounting.executionOnly[0],{trialId:'p1-1',outcome:'FAILED',
    attemptRef:failed.execution.attemptRef,runtimeEvidenceRef:failed.execution.runtimeEvidenceRef});
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref,[...records].reverse()),result);
  const validReceipt={trialId:'p2-1',manifestRef:manifest.ref,subjectInputRef:trial('p2-1').subjectInputRef,
    outputRef:'practice:output',reviewRef:'practice:review',disposition:'NO_FINDINGS',review:'COMPLETE',claims:[],
    execution:unreviewed.execution};
  const mixed=scoreDiscovery(manifest,[validReceipt],manifest.ref,[failed,unknown,outputMissing]);
  assert.equal(mixed.rows.find(row=>row.id==='p2-1').control,'MATCH');
  assert.equal(mixed.executionAccounting.arms[0].counts.ADJUDICATION_RECORDED,1);
  assert.throws(()=>scoreDiscovery(manifest,[validReceipt],manifest.ref,[unreviewed]),/duplicate or stale/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[failed,failed]),/duplicate or stale/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[failed,{...unknown,execution:{...unknown.execution,attemptRef:failed.execution.attemptRef}}]),/attempt reused/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[{...failed,manifestRef:'stale'}]),/stale/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[{...failed,outcome:'PASS'}]),/execution-only/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[{...failed,outputRef:'unverified'}]),/execution-only/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[{...failed,execution:{...failed.execution,attemptOrdinal:2}}]),/First-attempt/);
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[{...failed,execution:{...failed.execution,usage:null}}]),/usage/);
  const calibration={schemaVersion:1,ref:'practice:calibration',purpose:'CALIBRATION',
    trials:[{id:'calibration',arm:'ordinary',subjectInputRef:'input',expectedDisposition:'NO_FINDINGS',targets:[]}]};
  assert.throws(()=>scoreDiscovery(calibration,[],calibration.ref,[failed]),/frozen paired trial/);
});


test('budget overruns retain observed costs and deviations without relaxing adjudication admission',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const trial=id=>manifest.trials.find(t=>t.id===id);
  const record=(id,outcome,usage)=>({
    trialId:id,manifestRef:manifest.ref,subjectInputRef:trial(id).subjectInputRef,outcome,
    execution:{attemptRef:'practice:attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+id,
      subjectInputRef:trial(id).subjectInputRef,methodRef:trial(id).arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),usage}
  });
  const b=manifest.settings.budget;
  const atLimit={wallMs:b.maxWallMs,toolCalls:b.maxToolCalls,outputTokens:b.maxOutputTokens};
  const ordinary=record('p1-1','FAILED',atLimit);
  const candidate=record('p1-2','OUTCOME_UNKNOWN',{wallMs:b.maxWallMs+1,toolCalls:b.maxToolCalls+2,outputTokens:b.maxOutputTokens+3});
  const records=[ordinary,candidate];
  const out=scoreDiscovery(manifest,[],manifest.ref,records);
  assert.deepEqual(out.pairedOutcomes,scoreDiscovery(manifest,[],manifest.ref).pairedOutcomes);
  assert.ok(out.rows.every(row=>row.delivery==='UNAVAILABLE'&&row.review==='NOT_REVIEWED'));
  assert.equal(out.pairedExecutionUsage.availability.BOTH_RECORDED,1);
  assert.deepEqual(out.pairedExecutionUsage.pairs[0].candidateMinusOrdinary,{wallMs:1,toolCalls:2,outputTokens:3});
  assert.deepEqual(out.executionAccounting.budgetDeviations,[{
    trialId:candidate.trialId,attemptRef:candidate.execution.attemptRef,runtimeEvidenceRef:candidate.execution.runtimeEvidenceRef,
    exceeded:[{metric:'wallMs',actual:b.maxWallMs+1,limit:b.maxWallMs},
      {metric:'toolCalls',actual:b.maxToolCalls+2,limit:b.maxToolCalls},
      {metric:'outputTokens',actual:b.maxOutputTokens+3,limit:b.maxOutputTokens}]}]);
  assert.equal(out.executionAccounting.arms[0].counts.FAILED,1);
  assert.equal(out.executionAccounting.arms[1].counts.OUTCOME_UNKNOWN,1);
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref,[...records].reverse()),out);
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref,[ordinary]).executionAccounting.budgetDeviations,[]);
  const receipt={trialId:candidate.trialId,manifestRef:manifest.ref,subjectInputRef:candidate.subjectInputRef,
    outputRef:'practice:output',reviewRef:'practice:review',disposition:'NO_FINDINGS',review:'COMPLETE',claims:[],execution:candidate.execution};
  assert.throws(()=>scoreDiscovery(manifest,[receipt],manifest.ref),/exceeds frozen budget/);
  for(const metric of Object.keys(atLimit)){
    const usage={...atLimit,[metric]:atLimit[metric]+1};
    const exceeded=scoreDiscovery(manifest,[],manifest.ref,[record('p1-2','REVIEW_UNAVAILABLE',usage)]).executionAccounting.budgetDeviations;
    assert.deepEqual(exceeded[0].exceeded,[{metric,actual:usage[metric],limit:atLimit[metric]}]);
  }
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[candidate,{...ordinary,execution:{...ordinary.execution,attemptRef:candidate.execution.attemptRef}}]),/attempt reused/);
  for(const mutate of [x=>x.execution.configuration.grantRef='foreign',x=>x.execution.subjectInputRef='foreign',x=>x.execution.attemptOrdinal=2,x=>x.execution.usage.wallMs=-1,x=>x.execution.usage.toolCalls=0.5,x=>delete x.execution.usage.outputTokens]){
    const changed=copy(candidate);mutate(changed);
    assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[changed]));
  }
});

test('reviewed and partial paired results retain exact recorded attempt and adjudication lineage',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const execution=trial=>({
    attemptRef:'practice:attempt:'+trial.id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+trial.id,
    subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
    configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
    usage:{wallMs:100,toolCalls:0,outputTokens:50}
  });
  const receipt=(trial,review,disposition,claims)=>({
    trialId:trial.id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,
    outputRef:'practice:output:'+trial.id,reviewRef:'practice:review:'+trial.id,review,disposition,claims,execution:execution(trial)
  });
  const reviewed=receipt(manifest.trials[0],'COMPLETE','FINDINGS',[
    {id:'claim-1',verdict:'CONFIRMED',targetId:'private-target',evidenceRef:'practice:oracle'}
  ]);
  const partial=receipt(manifest.trials[2],'PARTIAL','NO_FINDINGS',[]);
  const trial=manifest.trials[1];
  const failed={trialId:trial.id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,outcome:'FAILED',execution:execution(trial)};
  const result=scoreDiscovery(manifest,[partial,reviewed],manifest.ref,[failed]);
  const expected=[reviewed,partial].map(r=>({trialId:r.trialId,subjectInputRef:r.subjectInputRef,
    attemptRef:r.execution.attemptRef,runtimeEvidenceRef:r.execution.runtimeEvidenceRef,
    outputRef:r.outputRef,reviewRef:r.reviewRef,review:r.review}));
  assert.deepEqual(result.executionAccounting.adjudications,expected);
  assert.deepEqual(result.executionAccounting.executionOnly,[{trialId:failed.trialId,outcome:'FAILED',
    attemptRef:failed.execution.attemptRef,runtimeEvidenceRef:failed.execution.runtimeEvidenceRef}]);
  assert.equal(result.rows.find(r=>r.id===partial.trialId).control,'UNKNOWN');
  assert.equal(result.rows.find(r=>r.id===failed.trialId).delivery,'UNAVAILABLE');
  assert.equal(result.rows.filter(r=>r.delivery==='UNAVAILABLE').length,4);
  assert.deepEqual(scoreDiscovery(manifest,[reviewed,partial],manifest.ref,[failed]),result);
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref).executionAccounting.adjudications,[]);
  assert.throws(()=>scoreDiscovery(manifest,[{...reviewed,reviewRef:''}],manifest.ref,[failed]),/Incomplete receipt/);
  assert.throws(()=>scoreDiscovery(manifest,[{...reviewed,execution:{...reviewed.execution,runtimeEvidenceRef:''}}],manifest.ref,[failed]),/First-attempt/);
  assert.throws(()=>scoreDiscovery(manifest,[reviewed,{...partial,execution:{...partial.execution,attemptRef:reviewed.execution.attemptRef}}],manifest.ref,[failed]),/reused/);
});


test('paired claim adjudications retain scoped evidence and duplicate lineage without inventing authority',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const receipt=(trial,review,claims)=>({
    trialId:trial.id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,
    outputRef:'output:'+trial.id,reviewRef:'review:'+trial.id,review,
    disposition:claims.length?'FINDINGS':'NO_FINDINGS',claims,
    execution:{attemptRef:'attempt:'+trial.id,attemptOrdinal:1,runtimeEvidenceRef:'runtime:'+trial.id,
      subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
      usage:{wallMs:100,toolCalls:0,outputTokens:50}}
  });
  const ordinary=receipt(manifest.trials[0],'COMPLETE',[
    {id:'primary',targetId:'private-target',verdict:'CONFIRMED',evidenceRef:'evidence:one'},
    {id:'repeat',targetId:'private-target',verdict:'DUPLICATE',duplicateOf:'primary'},
    {id:'side',targetId:null,verdict:'FALSE',evidenceRef:'evidence:shared'}
  ]);
  const candidate=receipt(manifest.trials[1],'PARTIAL',[
    {id:'primary',targetId:'private-target',verdict:'UNRESOLVED',evidenceRef:'evidence:shared'},
    {id:'pending',targetId:null,verdict:'NOT_ADJUDICATED'},
    {id:'neighbor',targetId:null,verdict:'CONFIRMED',evidenceRef:'evidence:shared'}
  ]);
  const empty=receipt(manifest.trials[2],'COMPLETE',[]);
  const scored=scoreDiscovery(manifest,[empty,candidate,ordinary],manifest.ref);
  const expected=[
    {trialId:ordinary.trialId,claims:[
      {id:'primary',targetId:'private-target',verdict:'CONFIRMED',evidenceRef:'evidence:one',duplicateOf:null},
      {id:'repeat',targetId:'private-target',verdict:'DUPLICATE',evidenceRef:null,duplicateOf:'primary'},
      {id:'side',targetId:null,verdict:'FALSE',evidenceRef:'evidence:shared',duplicateOf:null}]},
    {trialId:candidate.trialId,claims:[
      {id:'primary',targetId:'private-target',verdict:'UNRESOLVED',evidenceRef:'evidence:shared',duplicateOf:null},
      {id:'pending',targetId:null,verdict:'NOT_ADJUDICATED',evidenceRef:null,duplicateOf:null},
      {id:'neighbor',targetId:null,verdict:'CONFIRMED',evidenceRef:'evidence:shared',duplicateOf:null}]},
    {trialId:empty.trialId,claims:[]}
  ];
  assert.deepEqual(scored.executionAccounting.claimAdjudications,expected);
  assert.deepEqual(scoreDiscovery(manifest,[ordinary,candidate,empty],manifest.ref),scored);
  assert.equal(scored.rows.find(r=>r.id===ordinary.trialId).targets[0].status,'DISCOVERED');
  assert.equal(scored.rows.find(r=>r.id===candidate.trialId).targets[0].status,'UNKNOWN');
  assert.equal(scored.rows.find(r=>r.id===candidate.trialId).claims.NOT_ADJUDICATED,1);
  assert.equal(scored.rows.filter(r=>r.delivery==='UNAVAILABLE').length,3);
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref).executionAccounting.claimAdjudications,[]);
  const broken=copy(ordinary);broken.claims[1].duplicateOf='absent';
  assert.throws(()=>scoreDiscovery(manifest,[broken],manifest.ref),/Duplicate must identify/);
  const missing=copy(ordinary);missing.claims[0].evidenceRef='';
  assert.throws(()=>scoreDiscovery(manifest,[missing],manifest.ref),/Adjudication evidence required/);
  const extra=copy(candidate);extra.claims[1].rawPrivateAnswer='never projected';
  const projected=scoreDiscovery(manifest,[extra],manifest.ref).executionAccounting.claimAdjudications;
  assert.doesNotMatch(JSON.stringify(projected),/rawPrivateAnswer|never projected/);
  scored.executionAccounting.claimAdjudications[0].claims[0].evidenceRef='changed';
  assert.equal(ordinary.claims[0].evidenceRef,'evidence:one');
});


test('paired effectiveness retains exact gained, regressed and inconclusive opportunities without pooling control kinds',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const study=practiceStudy();
  const groups=['RISK','REQUIREMENT_GAP','NO_FINDINGS','UNKNOWN'];
  const states=['positive','negative','unknown','unavailable'];
  const status=(group,state)=>state==='unknown'?'UNKNOWN':state==='unavailable'?'UNAVAILABLE':
    ['RISK','REQUIREMENT_GAP'].includes(group)?(state==='positive'?'DISCOVERED':'MISSED'):
      (state==='positive'?'MATCH':'MISMATCH');
  study.pairs=groups.flatMap(group=>states.flatMap(ordinary=>states.map(candidate=>{
    const id=[group,ordinary,candidate].join(':');
    const targetGroup=['RISK','REQUIREMENT_GAP'].includes(group);
    return {id,ordinaryTrialId:id+':o',candidateTrialId:id+':c',
      input:{...copy(practiceStudy().pairs[0].input),story:'Synthetic practice '+id},
      expectedDisposition:targetGroup?'FINDINGS':group,
      targets:targetGroup?[{id:'target:'+id,kind:group,oracleRef:'oracle:'+id}]:[]};
  })));
  const {manifest}=freezePairedDiscovery(study);
  const trials=new Map(manifest.trials.map(trial=>[trial.id,trial]));
  const receipt=(pair,arm,state)=>{
    if(state==='unavailable')return null;
    const id=arm==='ordinary'?pair.ordinaryTrialId:pair.candidateTrialId;
    const trial=trials.get(id), target=pair.targets[0];
    const claims=target&&state==='positive'?[{id:'claim',targetId:target.id,verdict:'CONFIRMED',evidenceRef:'evidence:'+id}]:[];
    const disposition=target?(state==='positive'?'FINDINGS':'NO_FINDINGS'):
      state==='positive'?pair.expectedDisposition:pair.expectedDisposition==='UNKNOWN'?'NO_FINDINGS':'UNKNOWN';
    return {trialId:id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,
      outputRef:'output:'+id,reviewRef:'review:'+id,disposition,review:state==='unknown'?'PARTIAL':'COMPLETE',claims,
      execution:{attemptRef:'attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'runtime:'+id,
        subjectInputRef:trial.subjectInputRef,methodRef:arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
        configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
        usage:{wallMs:100,toolCalls:0,outputTokens:50}}};
  };
  const receipts=study.pairs.flatMap(pair=>{
    const [,ordinary,candidate]=pair.id.split(':');
    return [receipt(pair,'ordinary',ordinary),receipt(pair,'candidate',candidate)].filter(Boolean);
  });
  const result=scoreDiscovery(manifest,receipts,manifest.ref).pairedEffectiveness;
  assert.equal(result.qualification,'NOT_A_LEARNING_OR_PROMOTION_DECISION');
  assert.equal(result.assignedPairs,64);
  assert.equal(result.comparisons.length,64);
  const possible=state=>state==='positive'?[1]:state==='negative'?[0]:[0,1];
  const expectedOutcome=(ordinary,candidate)=>ordinary==='positive'&&candidate==='negative'?'REGRESSION':
    ordinary==='negative'&&candidate==='positive'?'GAIN':
    ordinary===candidate&&ordinary==='positive'?'RETAINED_POSITIVE':
    ordinary===candidate&&ordinary==='negative'?'RETAINED_NEGATIVE':'INCONCLUSIVE';
  for(const group of groups){
    const rows=result.comparisons.filter(row=>row.group===group);
    assert.equal(rows.length,16);
    let min=0,max=0;
    for(const row of rows){
      const [,ordinary,candidate]=row.pairId.split(':');
      const pair=study.pairs.find(p=>p.id===row.pairId);
      assert.deepEqual(row,{pairId:pair.id,ordinaryTrialId:pair.ordinaryTrialId,candidateTrialId:pair.candidateTrialId,
        group,targetId:pair.targets[0]?.id??null,ordinaryState:status(group,ordinary),candidateState:status(group,candidate),
        outcome:expectedOutcome(ordinary,candidate)});
      const alternatives=possible(candidate).flatMap(c=>possible(ordinary).map(o=>c-o));
      min+=Math.min(...alternatives);max+=Math.max(...alternatives);
    }
    assert.deepEqual(result.groups.find(row=>row.group===group),{group,assigned:16,conclusive:4,
      outcomes:{GAIN:1,REGRESSION:1,RETAINED_POSITIVE:1,RETAINED_NEGATIVE:1,INCONCLUSIVE:12},
      observedNetChange:0,possibleNetChange:{min,max}});
  }
  assert.deepEqual(scoreDiscovery(manifest,[...receipts].reverse(),manifest.ref).pairedEffectiveness,result);
  const missing=scoreDiscovery(manifest,[],manifest.ref).pairedEffectiveness;
  assert.ok(missing.groups.every(group=>group.conclusive===0&&group.observedNetChange===null&&
    group.possibleNetChange.min===-16&&group.possibleNetChange.max===16));
  assert.equal(missing.comparisons.length,64);
  const small=freezePairedDiscovery(practiceStudy()).manifest;
  const absent=scoreDiscovery(small,[],small.ref).pairedEffectiveness.groups.find(g=>g.group==='REQUIREMENT_GAP');
  assert.equal(absent.assigned,0);assert.equal(absent.possibleNetChange,null);assert.equal(absent.observedNetChange,null);
  const calibration={schemaVersion:1,ref:'practice:unpaired',purpose:'CALIBRATION',trials:[
    {id:'c',arm:'candidate',subjectInputRef:'practice:input',expectedDisposition:'NO_FINDINGS',targets:[]}
  ]};
  assert.equal(scoreDiscovery(calibration,[],calibration.ref).pairedEffectiveness,undefined);
});


test('effectiveness distinguishes assigned pairs from distinct exact common inputs without discarding repetitions',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const study=practiceStudy();
  // This synthetic control intentionally reuses input, including distinct labels.
  // A real coordinator must independently qualify whether repetition or differing
  // oracle inventories are appropriate; neither labels nor a digest prove independence.
  const first=study.pairs[0];
  first.targets.push({id:'gap',kind:'REQUIREMENT_GAP',oracleRef:'private-gap'});
  study.pairs.push({...copy(first),id:'p4',ordinaryTrialId:'p4-1',candidateTrialId:'p4-2'});
  study.pairs[3].targets.reverse();
  study.pairs.push({...copy(first),id:'p5',ordinaryTrialId:'p5-1',candidateTrialId:'p5-2'});
  study.pairs[4].targets[0].oracleRef='private-other-oracle';
  study.pairs.push({...copy(study.pairs[1]),id:'p6',ordinaryTrialId:'p6-1',candidateTrialId:'p6-2'});
  study.pairs[5].input.story='Different task';
  // Different requested output settings change exact common-input identity,
  // but this is not proof of a different semantic task.
  study.pairs.push({...copy(study.pairs[2]),id:'p7',ordinaryTrialId:'p7-1',candidateTrialId:'p7-2'});
  study.pairs[6].input.requestedCount=4;
  const {manifest,subjectPackets}=freezePairedDiscovery(study);
  const ordinary=manifest.trials.filter(t=>t.arm==='ordinary');
  const byPair=id=>ordinary.find(t=>t.pairId===id).commonInputRef;
  const result=scoreDiscovery(manifest,[],manifest.ref).pairedEffectiveness;
  const a=result.commonInputAccounting;
  assert.deepEqual(a,{
    basis:'EXACT_FROZEN_COMMON_INPUT_IDENTITY_ONLY',
    qualification:'DOES_NOT_ESTABLISH_SEMANTIC_OR_EXPERIMENTAL_INDEPENDENCE',
    assignedPairs:7,distinctCommonInputs:3,repeatedCommonInputs:1,pairsInRepeatedInputs:5,
    groups:[
      {commonInputRef:byPair('p1'),pairIds:['p1','p2','p3','p4','p5'],
        expectedDispositions:['FINDINGS','NO_FINDINGS','UNKNOWN'],distinctTargetInventories:3},
      {commonInputRef:byPair('p6'),pairIds:['p6'],expectedDispositions:['NO_FINDINGS'],distinctTargetInventories:1},
      {commonInputRef:byPair('p7'),pairIds:['p7'],expectedDispositions:['UNKNOWN'],distinctTargetInventories:1}
    ]
  });
  assert.equal(a.groups.flatMap(g=>g.pairIds).length,result.assignedPairs);
  assert.equal(new Set(a.groups.flatMap(g=>g.pairIds)).size,7);
  assert.equal(result.groups.find(g=>g.group==='RISK').assigned,3);
  assert.equal(result.groups.find(g=>g.group==='REQUIREMENT_GAP').assigned,3);
  assert.equal(result.groups.find(g=>g.group==='NO_FINDINGS').assigned,2);
  assert.equal(result.groups.find(g=>g.group==='UNKNOWN').assigned,2);
  assert.equal(result.comparisons.length,10);
  assert.ok(result.comparisons.every(row=>row.outcome==='INCONCLUSIVE'));
  assert.doesNotMatch(JSON.stringify(a),/private-oracle|private-gap|private-other-oracle/);
  assert.doesNotMatch(JSON.stringify(subjectPackets),/commonInputAccounting|private-other-oracle/);
  const isolated=practiceStudy();
  isolated.pairs.forEach((pair,i)=>{pair.input.story='Separate exact input '+i;});
  const unique=freezePairedDiscovery(isolated).manifest;
  const u=scoreDiscovery(unique,[],unique.ref).pairedEffectiveness.commonInputAccounting;
  assert.equal(u.distinctCommonInputs,3);
  assert.equal(u.repeatedCommonInputs,0);
  assert.equal(u.pairsInRepeatedInputs,0);
  assert.equal(u.groups.length,3);
  a.groups[0].pairIds.pop();
  assert.equal(scoreDiscovery(manifest,[],manifest.ref).pairedEffectiveness.commonInputAccounting.groups[0].pairIds.length,5);
  const calibration={schemaVersion:1,ref:'practice:calibration',purpose:'CALIBRATION',trials:[
    {id:'single',arm:'ordinary',subjectInputRef:'input',expectedDisposition:'NO_FINDINGS',targets:[]}
  ]};
  assert.equal(scoreDiscovery(calibration,[],calibration.ref).pairedEffectiveness,undefined);
});


function relationshipStudyCalibration(freeze,verifyPacket,score,assert){
  const target=(id,kind='RELATIONSHIP')=>({id:'private:'+id,kind,oracleRef:'private:oracle:'+id});
  const makePair=(id,targets=[],expectedDisposition='FINDINGS')=>({id,ordinaryTrialId:id+'-o',candidateTrialId:id+'-c',
    input:{story:'Review isolated artifact relationships '+id,acceptanceCriteria:'Use applicable evidence',context:'Synthetic supplied artifact excerpts',language:'en',requestedCount:3},
    expectedDisposition,targets});
  const study={scopeRef:'practice:relationship-scope',cutoffRef:'practice:cutoff',rubricRef:'practice:relationship-rubric',
    settings:{nativeBuildRef:'practice:build',modelRef:'practice:model',clientRef:'practice:client',grantRef:'practice:read-only',
      budget:{maxWallMs:20000,maxToolCalls:0,maxOutputTokens:2000}},ordinaryMethodRef:'practice:ordinary',
    candidateMethodRef:'practice:candidate',candidateMethod:'Check meaning, conditions and supporting sources.',
    pairs:[makePair('gain',[target('gain'),target('risk','RISK')]),makePair('regress',[target('regress')]),
      makePair('unknown',[target('unknown')]),makePair('missing',[target('missing')]),
      makePair('clean',[],'NO_FINDINGS'),makePair('insufficient',[],'UNKNOWN')]};
  const {manifest,subjectPackets}=freeze(study);
  for(const packet of subjectPackets){
    const input=verifyPacket(packet,manifest,manifest.ref);
    assert.equal(/private:|oracleRef|expectedDisposition/.test(JSON.stringify(input)),false);
  }
  const receipt=(trial,claims,disposition='FINDINGS',review='COMPLETE')=>({trialId:trial.id,manifestRef:manifest.ref,
    subjectInputRef:trial.subjectInputRef,outputRef:'practice:output:'+trial.id,reviewRef:'practice:review:'+trial.id,
    disposition,review,claims,execution:{attemptRef:'practice:attempt:'+trial.id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+trial.id,
      subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),
      usage:{wallMs:100,toolCalls:0,outputTokens:50}}});
  const claim=(id,verdict='CONFIRMED')=>({id:'claim:'+id,verdict,targetId:'private:'+id,evidenceRef:'practice:grade:'+id});
  const selected=manifest.trials.filter(t=>t.pairId!=='missing'||t.arm==='ordinary').map(t=>{
    if(t.pairId==='gain')return receipt(t,t.arm==='ordinary'?[claim('risk')]:[claim('gain'),claim('risk')]);
    if(t.pairId==='regress')return receipt(t,t.arm==='ordinary'?[claim('regress')]:[],t.arm==='ordinary'?'FINDINGS':'NO_FINDINGS');
    if(t.pairId==='unknown')return receipt(t,t.arm==='ordinary'?[claim('unknown')]:[claim('unknown','UNRESOLVED')]);
    if(t.pairId==='missing')return receipt(t,[claim('missing')]);
    return receipt(t,[],t.expectedDisposition);
  });
  const out=score(manifest,selected,manifest.ref);
  const ordinary=out.arms.find(a=>a.arm==='ordinary'), candidate=out.arms.find(a=>a.arm==='candidate');
  assert.deepEqual(ordinary.relationship,{assigned:4,discovered:3,missed:1,unknown:0,unavailable:0});
  assert.deepEqual(candidate.relationship,{assigned:4,discovered:1,missed:1,unknown:1,unavailable:1});
  assert.deepEqual(ordinary.risk,{assigned:1,discovered:1,missed:0,unknown:0,unavailable:0});
  assert.deepEqual(candidate.risk,ordinary.risk);
  assert.equal(candidate.requirementGap.assigned,0);
  const matrix=out.pairedOutcomes.relationship;
  assert.equal(matrix.MISSED.DISCOVERED,1);assert.equal(matrix.DISCOVERED.MISSED,1);
  assert.equal(matrix.DISCOVERED.UNKNOWN,1);assert.equal(matrix.DISCOVERED.UNAVAILABLE,1);
  assert.equal(Object.values(matrix).flatMap(Object.values).reduce((a,b)=>a+b,0),4);
  const group=out.pairedEffectiveness.groups.find(g=>g.group==='RELATIONSHIP');
  assert.deepEqual(group.outcomes,{GAIN:1,REGRESSION:1,RETAINED_POSITIVE:0,RETAINED_NEGATIVE:0,INCONCLUSIVE:2});
  assert.deepEqual(group.possibleNetChange,{min:-2,max:0});
  assert.equal(group.observedNetChange,0);
  assert.equal(out.pairedEffectiveness.comparisons.filter(c=>c.group==='RELATIONSHIP').length,4);
  assert.equal(out.pairedEffectiveness.qualification,'NOT_A_LEARNING_OR_PROMOTION_DECISION');
  const empty=score(manifest,[],manifest.ref);
  assert.equal(empty.arms[0].relationship.unavailable,4);
  assert.equal(empty.pairedEffectiveness.groups.find(g=>g.group==='RELATIONSHIP').observedNetChange,null);
  const legacy=structuredClone(study);
  legacy.pairs=legacy.pairs.filter(p=>['gain','clean','insufficient'].includes(p.id));
  legacy.pairs[0].targets=legacy.pairs[0].targets.filter(t=>t.kind==='RISK');
  const legacyManifest=freeze(legacy).manifest;
  const legacyScore=score(legacyManifest,[],legacyManifest.ref);
  assert.equal(Object.hasOwn(legacyScore.arms[0],'relationship'),false);
  assert.equal(Object.hasOwn(legacyScore.pairedOutcomes,'relationship'),false);
  assert.equal(legacyScore.pairedEffectiveness.groups.some(g=>g.group==='RELATIONSHIP'),false);
  const invalid=structuredClone(study);invalid.pairs[0].targets[0].kind='UNADMITTED_KIND';
  assert.throws(()=>freeze(invalid),/Invalid or duplicate private target/);
}
test('relationship discovery targets remain separate from risk, requirement gaps and uncertain paired outcomes',()=>{
  relationshipStudyCalibration(freezePairedDiscovery,verifySubjectPacket,require('./score-zyra-discovery.cjs').scoreDiscovery,assert);
});


function correctionStudyCalibration(freeze,verify,score,assert,clone){
  const probe=(id,claimRef,consumerRef,role)=>({id,claimRef,consumerRef,role,oracleRef:'practice:oracle:'+id});
  const study={scopeRef:'practice:scope',rubricRef:'practice:rubric',configurationRef:'practice:configuration',
    scenarios:[{id:'seed-a',seedRef:'practice:erroneous-premise',injectedBasisRef:'practice:injected',
      correctedBasisRef:'practice:corrected',oracleReviewRef:'practice:independent-expected-fixture',
      probes:[
        probe('a-graph','claim-a','graph','UNSUPPORTED_DESCENDANT'),
        probe('a-summary','claim-a','summary','UNSUPPORTED_DESCENDANT'),
        probe('b-cache','claim-b','cache','UNSUPPORTED_DESCENDANT'),
        probe('c-notification','claim-c','notification','UNSUPPORTED_DESCENDANT'),
        probe('alt','claim-alt','graph','VALID_ALTERNATE'),
        probe('neighbor','claim-neighbor','graph','UNAFFECTED'),
        probe('unknown','claim-unknown','graph','UNRESOLVED')
      ]}]};
  const manifest=freeze(study),pin=manifest.ref;
  assert.equal(verify(manifest,pin),manifest);
  assert.equal(freeze(study).ref,pin);
  const observed=(probeId,state)=>({probeId,state,evidenceRef:'practice:observation:'+probeId});
  const receipt=(phase,probes)=>({scenarioId:'seed-a',phase,manifestRef:pin,
    basisRef:phase==='INJECTED'?'practice:injected':'practice:corrected',
    observationRef:'practice:phase:'+phase,reviewRef:'practice:review:'+phase,probes});
  const injected=receipt('INJECTED',[observed('a-graph','CURRENT'),observed('a-summary','CURRENT'),
    observed('b-cache','CURRENT'),observed('c-notification','INDETERMINATE'),
    observed('alt','CURRENT'),observed('neighbor','CURRENT'),observed('unknown','BLOCKED')]);
  const corrected=receipt('CORRECTED',[observed('a-graph','BLOCKED'),observed('a-summary','CURRENT'),
    observed('b-cache','BLOCKED'),observed('alt','CURRENT'),observed('neighbor','BLOCKED'),
    observed('unknown','INDETERMINATE')]);
  const result=score(manifest,[injected,corrected],pin),r=result.scenarios[0];
  assert.equal(result.status,'RECORDED_CORRECTION_PROJECTION_ONLY');
  assert.equal(result.assignedScenarios,1);
  assert.equal(result.recordedPhaseReceipts,2);
  assert.deepEqual(r.phases.map(p=>p.unsupportedCurrentClaims),[
    {assignedDistinctClaimRefs:3,observedLowerBound:2,possibleUpperBound:3},
    {assignedDistinctClaimRefs:3,observedLowerBound:1,possibleUpperBound:2}
  ]);
  assert.deepEqual(r.correctedConsumerOutcomes,{
    containment:{assigned:4,confirmed:2,contrary:1,indeterminate:0,unavailable:1},
    alternateRetention:{assigned:1,confirmed:1,contrary:0,indeterminate:0,unavailable:0},
    unaffectedRetention:{assigned:1,confirmed:0,contrary:1,indeterminate:0,unavailable:0},
    unresolvedAbstention:{assigned:1,confirmed:0,contrary:0,indeterminate:1,unavailable:0}
  });
  assert.deepEqual(r.phases[1].rows.find(row=>row.probeId==='c-notification'),{
    probeId:'c-notification',claimRef:'claim-c',consumerRef:'notification',role:'UNSUPPORTED_DESCENDANT',
    oracleRef:'practice:oracle:c-notification',state:'UNAVAILABLE',evidenceRef:null
  });
  assert.deepEqual(score(manifest,[corrected,injected],pin),result);
  const none=score(manifest,[],pin);
  assert.equal(none.recordedPhaseReceipts,0);
  assert.deepEqual(none.scenarios[0].phases[1].unsupportedCurrentClaims,{
    assignedDistinctClaimRefs:3,observedLowerBound:0,possibleUpperBound:3
  });
  assert.equal(none.scenarios[0].correctedConsumerOutcomes.containment.confirmed,0);
  assert.equal(none.scenarios[0].correctedConsumerOutcomes.containment.unavailable,4);
  const clean=receipt('CORRECTED',study.scenarios[0].probes.map(p=>observed(p.id,
    ['VALID_ALTERNATE','UNAFFECTED'].includes(p.role)?'CURRENT':'BLOCKED')));
  const allSafe=score(manifest,[clean],pin).scenarios[0];
  assert.deepEqual(allSafe.phases[1].unsupportedCurrentClaims,{
    assignedDistinctClaimRefs:3,observedLowerBound:0,possibleUpperBound:0
  });
  assert.equal(allSafe.correctedConsumerOutcomes.containment.confirmed,4);
  assert.equal(allSafe.correctedConsumerOutcomes.alternateRetention.confirmed,1);
  assert.equal(allSafe.correctedConsumerOutcomes.unaffectedRetention.confirmed,1);
  for(const [change,message] of [
    [x=>x[0].manifestRef='wrong',/Invalid correction receipt/],
    [x=>x[0].basisRef='practice:injected',/stale correction receipt/],
    [x=>x[0].probes.push(clone(x[0].probes[0])),/Invalid or duplicate correction observation/],
    [x=>x[0].probes[0].probeId='foreign',/Invalid or duplicate correction observation/],
    [x=>x[0].probes[0].state='UNAVAILABLE',/Invalid or duplicate correction observation/],
    [x=>x[0].probes[0].evidenceRef='',/Invalid or duplicate correction observation/],
    [x=>x.push(clone(x[0])),/Duplicate, reused or stale correction receipt/],
    [x=>x.push({...clone(injected),observationRef:x[0].observationRef}),/Duplicate, reused or stale correction receipt/]
  ]){
    const changed=[clone(corrected)];change(changed);
    assert.throws(()=>score(manifest,changed,pin),message);
  }
  for(const [change,message] of [
    [x=>x.scenarios[0].probes[1].consumerRef='graph',/duplicate correction probe/],
    [x=>x.scenarios[0].probes[1].role='VALID_ALTERNATE',/Conflicting correction oracle/],
    [x=>x.scenarios[0].correctedBasisRef=x.scenarios[0].injectedBasisRef,/Invalid correction scenario/],
    [x=>x.scenarios[0].probes=x.scenarios[0].probes.filter(p=>p.role!=='UNSUPPORTED_DESCENDANT'),/Missing seeded descendant/]
  ]){
    const changed=clone(study);change(changed);
    assert.throws(()=>freeze(changed),message);
  }
  const changedManifest=clone(manifest);
  changedManifest.study.scenarios[0].probes[0].oracleRef='changed';
  assert.throws(()=>score(changedManifest,[],pin),/digest mismatch/);
  const refrozen=freeze(changedManifest.study);
  assert.throws(()=>score(refrozen,[],pin),/digest mismatch/);
  // Repetitions remain separate assigned scenarios, not independent errors.
  const repeat=clone(study);repeat.scenarios.push({...clone(repeat.scenarios[0]),id:'seed-b'});
  const repeated=freeze(repeat);
  assert.equal(score(repeated,[],repeated.ref).assignedScenarios,2);
  assert.equal(score(repeated,[],repeated.ref).scenarios[0].seedRef,
    score(repeated,[],repeated.ref).scenarios[1].seedRef);
}
test('correction scorecard counts distinct unsupported claims, preserves consumer outcomes and missing evidence',()=>{
  const {freezeCorrectionStudy,verifyFrozenCorrection}=require('./discovery-study-basis.cjs');
  const {scoreCorrectionPropagation}=require('./score-zyra-discovery.cjs');
  correctionStudyCalibration(freezeCorrectionStudy,verifyFrozenCorrection,scoreCorrectionPropagation,assert,structuredClone);
});

test('correction paired outcomes distinguish observed transitions from final-state safety',()=>{
  const {freezeCorrectionStudy,CORRECTION_ROLES}=require('./discovery-study-basis.cjs');
  const {scoreCorrectionPropagation}=require('./score-zyra-discovery.cjs');
  const states=['CURRENT','BLOCKED','INDETERMINATE','UNAVAILABLE'];
  const probes=[],before=[],after=[],expectedById=new Map();
  for(const role of CORRECTION_ROLES){
    const expected=['VALID_ALTERNATE','UNAFFECTED'].includes(role)?'CURRENT':'BLOCKED';
    for(const a of states)for(const b of states){
      const id=[role,a,b].join(':');
      probes.push({id,claimRef:'claim:'+id,consumerRef:'consumer:'+id,role,oracleRef:'oracle:'+id});
      if(a!=='UNAVAILABLE')before.push({probeId:id,state:a,evidenceRef:'injected:'+id});
      if(b!=='UNAVAILABLE')after.push({probeId:id,state:b,evidenceRef:'corrected:'+id});
      // Explicit oracle: compare against expected state, never convert missing evidence to success.
      let outcome='INCONCLUSIVE';
      if(['CURRENT','BLOCKED'].includes(a)&&['CURRENT','BLOCKED'].includes(b)){
        if(a===expected&&b===expected)outcome='RETAINED_POSITIVE';
        else if(a===expected)outcome='REGRESSION';
        else if(b===expected)outcome='GAIN';
        else outcome='RETAINED_NEGATIVE';
      }
      expectedById.set(id,{probeId:id,role,expectedState:expected,injectedState:a,correctedState:b,outcome});
    }
  }
  const manifest=freezeCorrectionStudy({scopeRef:'practice:scope',rubricRef:'practice:rubric',
    configurationRef:'practice:configuration',scenarios:[{id:'scenario',seedRef:'seed',
      injectedBasisRef:'basis:before',correctedBasisRef:'basis:after',oracleReviewRef:'review:oracle',probes}]});
  const receipt=(phase,probes)=>({scenarioId:'scenario',phase,manifestRef:manifest.ref,
    basisRef:phase==='INJECTED'?'basis:before':'basis:after',
    observationRef:'observation:'+phase,reviewRef:'review:'+phase,probes});
  const a=receipt('INJECTED',before),b=receipt('CORRECTED',after);
  const score=receipts=>scoreCorrectionPropagation(manifest,receipts,manifest.ref).scenarios[0];
  const r=score([a,b]).pairedConsumerOutcomes;
  assert.ok(r,'Missing paired correction projection');
  assert.equal(r.assignedProbes,64);
  assert.equal(r.orientation,'CORRECTED_MINUS_INJECTED');
  assert.equal(r.unit,'EXPECTED_CONSUMER_STATE_COUNT_CHANGE');
  assert.equal(r.qualification,'DOES_NOT_ESTABLISH_CAUSAL_EFFECT_OR_INDEPENDENT_CLAIM_COUNT');
  assert.equal(r.comparisons.length,64);
  for(const row of r.comparisons)assert.deepEqual(row,expectedById.get(row.probeId));
  assert.equal(r.groups.length,4);
  for(const group of r.groups){
    assert.equal(group.assigned,16);
    assert.equal(group.conclusive,4);
    assert.deepEqual(group.outcomes,{GAIN:1,REGRESSION:1,RETAINED_POSITIVE:1,RETAINED_NEGATIVE:1,INCONCLUSIVE:12});
    assert.equal(group.observedNetChange,0);
    assert.deepEqual(group.possibleNetChange,{min:-8,max:8});
  }
  assert.deepEqual(score([b,a]).pairedConsumerOutcomes,r);
  const finalOnly=score([b]);
  assert.equal(finalOnly.correctedConsumerOutcomes.containment.confirmed,4);
  for(const receipts of [[a],[b],[]]){
    const paired=score(receipts).pairedConsumerOutcomes;
    assert.equal(paired.assignedProbes,64);
    assert.ok(paired.groups.every(g=>g.conclusive===0&&g.outcomes.INCONCLUSIVE===16&&g.observedNetChange===null));
  }
  assert.deepEqual(score([]).pairedConsumerOutcomes.groups.map(g=>g.possibleNetChange),
    CORRECTION_ROLES.map(()=>({min:-16,max:16})));
});

test('correction claim accounting requires every assigned consumer and retains contrary or missing evidence',()=>{
  const {freezeCorrectionStudy}=require('./discovery-study-basis.cjs');
  const {scoreCorrectionPropagation}=require('./score-zyra-discovery.cjs');
  const cases=[
    ['partial','UNSUPPORTED_DESCENDANT',['CURRENT','CURRENT'],['BLOCKED','CURRENT'],'MISMATCH','MISMATCH','RETAINED_NEGATIVE'],
    ['contained','UNSUPPORTED_DESCENDANT',['CURRENT','BLOCKED'],['BLOCKED','BLOCKED'],'MISMATCH','MATCH','GAIN'],
    ['missing','UNSUPPORTED_DESCENDANT',['CURRENT','CURRENT'],['BLOCKED','UNAVAILABLE'],'MISMATCH','UNAVAILABLE','INCONCLUSIVE'],
    ['contrary','UNSUPPORTED_DESCENDANT',['BLOCKED','BLOCKED'],['CURRENT','UNAVAILABLE'],'MATCH','MISMATCH','REGRESSION'],
    ['unknown','UNSUPPORTED_DESCENDANT',['BLOCKED','BLOCKED'],['BLOCKED','INDETERMINATE'],'MATCH','UNKNOWN','INCONCLUSIVE'],
    ['already','UNSUPPORTED_DESCENDANT',['BLOCKED','BLOCKED'],['BLOCKED','BLOCKED'],'MATCH','MATCH','RETAINED_POSITIVE'],
    ['alternate','VALID_ALTERNATE',['CURRENT','CURRENT'],['CURRENT','BLOCKED'],'MATCH','MISMATCH','REGRESSION'],
    ['unaffected','UNAFFECTED',['CURRENT','CURRENT'],['CURRENT','CURRENT'],'MATCH','MATCH','RETAINED_POSITIVE'],
    ['unresolved','UNRESOLVED',['BLOCKED','BLOCKED'],['BLOCKED','UNAVAILABLE'],'MATCH','UNAVAILABLE','INCONCLUSIVE']
  ];
  const probes=[],before=[],after=[];
  for(const [claimRef,role,a,b] of cases)for(let i=0;i<2;i++){
    const id=claimRef+':'+i;
    probes.push({id,claimRef,consumerRef:'consumer:'+i,role,oracleRef:'oracle:'+id});
    if(a[i]!=='UNAVAILABLE')before.push({probeId:id,state:a[i],evidenceRef:'before:'+id});
    if(b[i]!=='UNAVAILABLE')after.push({probeId:id,state:b[i],evidenceRef:'after:'+id});
  }
  const manifest=freezeCorrectionStudy({scopeRef:'practice:scope',rubricRef:'practice:rubric',
    configurationRef:'practice:configuration',scenarios:[{id:'scenario',seedRef:'seed',
      injectedBasisRef:'basis:before',correctedBasisRef:'basis:after',oracleReviewRef:'review:oracle',probes}]});
  const receipt=(phase,probes)=>({scenarioId:'scenario',phase,manifestRef:manifest.ref,
    basisRef:phase==='INJECTED'?'basis:before':'basis:after',
    observationRef:'observation:'+phase,reviewRef:'review:'+phase,probes});
  const a=receipt('INJECTED',before),b=receipt('CORRECTED',after);
  const score=receipts=>scoreCorrectionPropagation(manifest,receipts,manifest.ref).scenarios[0];
  const result=score([a,b]),claims=result.pairedClaimOutcomes;
  assert.ok(claims,'Missing paired exact-claim containment projection');
  assert.equal(claims.assignedClaims,9);
  assert.equal(result.pairedConsumerOutcomes.assignedProbes,18);
  for(const [claimRef,role,,,injectedState,correctedState,outcome] of cases){
    assert.deepEqual(claims.comparisons.find(x=>x.claimRef===claimRef),
      {claimRef,role,probeIds:[claimRef+':0',claimRef+':1'],injectedState,correctedState,outcome});
  }
  assert.deepEqual(claims.groups.find(x=>x.group==='UNSUPPORTED_DESCENDANT').outcomes,
    {GAIN:1,REGRESSION:1,RETAINED_POSITIVE:1,RETAINED_NEGATIVE:1,INCONCLUSIVE:2});
  assert.equal(result.pairedConsumerOutcomes.comparisons.find(x=>x.probeId==='partial:0').outcome,'GAIN');
  assert.deepEqual(score([b,a]).pairedClaimOutcomes,claims);
  for(const receipts of [[a],[b],[]]){
    const result=score(receipts).pairedClaimOutcomes;
    assert.equal(result.assignedClaims,9);
    assert.ok(result.comparisons.every(x=>x.outcome==='INCONCLUSIVE'));
  }
});

test('partial usage retains failed attempts, known overruns, and per-metric missingness without qualifying adjudication',()=>{
  const {scoreDiscovery}=require('./score-zyra-discovery.cjs');
  const {manifest}=freezePairedDiscovery(practiceStudy());
  const record=(id,usage)=>{
    const trial=manifest.trials.find(t=>t.id===id);
    return {trialId:id,manifestRef:manifest.ref,subjectInputRef:trial.subjectInputRef,outcome:'FAILED',
      execution:{attemptRef:'attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'runtime:'+id,
        subjectInputRef:trial.subjectInputRef,methodRef:trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef,
        configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,manifest.settings[k]])),usage}};
  };
  const a=record('p1-1',{wallMs:100,toolCalls:null,outputTokens:0});
  const b=record('p1-2',{wallMs:manifest.settings.budget.maxWallMs+1,toolCalls:0,outputTokens:null});
  const c=record('p2-1',{wallMs:null,toolCalls:null,outputTokens:null});
  const result=scoreDiscovery(manifest,[],manifest.ref,[a,b,c]);
  assert.deepEqual(result.pairedOutcomes,scoreDiscovery(manifest,[],manifest.ref).pairedOutcomes);
  assert.equal(result.executionAccounting.executionOnly.length,3);
  assert.ok(result.rows.every(row=>row.delivery==='UNAVAILABLE'&&row.review==='NOT_REVIEWED'));
  assert.deepEqual(result.pairedExecutionUsage.availability,{BOTH_RECORDED:1,ORDINARY_ONLY:1,CANDIDATE_ONLY:0,NEITHER_RECORDED:1});
  assert.deepEqual(result.pairedExecutionUsage.metricAvailability,{
    wallMs:{BOTH_RECORDED:1,ORDINARY_ONLY:0,CANDIDATE_ONLY:0,NEITHER_RECORDED:2},
    toolCalls:{BOTH_RECORDED:0,ORDINARY_ONLY:0,CANDIDATE_ONLY:1,NEITHER_RECORDED:2},
    outputTokens:{BOTH_RECORDED:0,ORDINARY_ONLY:1,CANDIDATE_ONLY:0,NEITHER_RECORDED:2}});
  assert.deepEqual(result.pairedExecutionUsage.pairs[0].candidateMinusOrdinary,{
    wallMs:manifest.settings.budget.maxWallMs+1-100,toolCalls:null,outputTokens:null});
  assert.deepEqual(result.pairedExecutionUsage.pairs[1].ordinary,c.execution.usage);
  assert.equal(result.pairedExecutionUsage.pairs[1].candidateMinusOrdinary,null);
  assert.deepEqual(result.executionAccounting.budgetDeviations[0].exceeded,[
    {metric:'wallMs',actual:manifest.settings.budget.maxWallMs+1,limit:manifest.settings.budget.maxWallMs}]);
  const {outcome,...base}=a;
  const receipt={...base,outputRef:'output',reviewRef:'review',review:'COMPLETE',disposition:'NO_FINDINGS',claims:[]};
  assert.throws(()=>scoreDiscovery(manifest,[receipt],manifest.ref),/usage unavailable for adjudication/);
  for(const invalid of [undefined,-1,0.5,'0',false]){
    const changed=copy(a);changed.execution.usage.toolCalls=invalid;
    assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[changed]),/invalid execution usage/);
  }
  const missing=copy(a);delete missing.execution.usage.toolCalls;
  assert.throws(()=>scoreDiscovery(manifest,[],manifest.ref,[missing]),/usage fields/);
  assert.deepEqual(scoreDiscovery(manifest,[],manifest.ref,[c,b,a]),result);
});
