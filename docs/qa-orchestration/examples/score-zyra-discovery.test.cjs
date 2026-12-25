// Synthetic practice controls, never a held-out model trial.
const assert = require('node:assert/strict');
const test = require('node:test');
const {scoreDiscovery} = require('./score-zyra-discovery.cjs');

function calibrate(score, check, rejects) {
  const ref='calibration:v1';
  const targets=[{id:'move',kind:'RISK',oracleRef:'practice:move'},{id:'policy',kind:'REQUIREMENT_GAP',oracleRef:'practice:policy'}];
  const trial=(id,arm,expectedDisposition,targets=[])=>({id,arm,subjectInputRef:'practice:'+id,expectedDisposition,targets});
  const manifest={schemaVersion:1,ref,purpose:'CALIBRATION',trials:[
    trial('A','ordinary','FINDINGS',targets),trial('B','candidate','FINDINGS',targets),
    trial('C','candidate','NO_FINDINGS'),trial('D','candidate','UNKNOWN'),
    trial('E','ordinary','FINDINGS',targets),trial('F','ordinary','NO_FINDINGS')]};
  const claim=(id,verdict,targetId=null,extra={})=>({id,verdict,targetId,evidenceRef:'practice:review:'+id,...extra});
  const receipt=(trialId,disposition,claims,review='COMPLETE')=>({trialId,manifestRef:ref,subjectInputRef:'practice:'+trialId,
    outputRef:'practice:output:'+trialId,reviewRef:'practice:review:'+trialId,disposition,review,claims});
  const receipts=[
    receipt('A','FINDINGS',[claim('a1','CONFIRMED','move'),claim('a2','DUPLICATE','move',{duplicateOf:'a1'}),claim('a3','FALSE')]),
    receipt('B','FINDINGS',[claim('b1','CONFIRMED','move'),claim('b2','UNRESOLVED','policy'),claim('b3','CONFIRMED')]),
    receipt('C','NO_FINDINGS',[]),receipt('D','UNKNOWN',[]),
    receipt('F','FINDINGS',[claim('f1','UNSUPPORTED')])];
  const copy=x=>JSON.parse(JSON.stringify(x));
  const result=score(manifest,receipts,ref);
  const ordinary=result.arms.find(a=>a.arm==='ordinary'), candidate=result.arms.find(a=>a.arm==='candidate');
  check(result.purpose==='CALIBRATION'&&result.status==='RECORDED_ADJUDICATION_PROJECTION_ONLY','calibration status');
  check(JSON.stringify(ordinary.risk)===JSON.stringify({assigned:2,discovered:1,missed:0,unknown:0,unavailable:1}),'unavailable target retained');
  check(ordinary.requirementGap.missed===1&&ordinary.requirementGap.unavailable===1,'observed miss vs missing');
  check(candidate.requirementGap.unknown===1&&candidate.requirementGap.discovered===0,'unresolved target not counted as miss or discovery');
  check(ordinary.recordedPrecision.confirmedClaims===1&&ordinary.recordedPrecision.adjudicatedClaims===3&&ordinary.claims.DUPLICATE===1,'deduped precision');
  check(candidate.recordedPrecision.confirmedClaims===2&&candidate.recordedPrecision.adjudicatedClaims===2&&candidate.risk.discovered===1,'side finding separate from recall');
  check(candidate.controls.MATCH===2&&ordinary.controls.MISMATCH===1,'clean and unknown controls');
  let x=copy(receipts); x[0].review='PARTIAL';
  check(score(manifest,x,ref).arms[0].requirementGap.unknown===1,'partial review preserves unknown');
  x=copy(receipts);x[0].manifestRef='old';rejects(()=>score(manifest,x,ref),'stale manifest');
  x=copy(receipts);x[0].subjectInputRef='wrong';rejects(()=>score(manifest,x,ref),'wrong subject input');
  x=copy(receipts);x.push(copy(x[0]));rejects(()=>score(manifest,x,ref),'duplicate receipt');
  x=copy(receipts);x[0].claims[1].verdict='CONFIRMED';delete x[0].claims[1].duplicateOf;rejects(()=>score(manifest,x,ref),'double count target');
  x=copy(receipts);x[0].claims[1].duplicateOf='missing';rejects(()=>score(manifest,x,ref),'unbound duplicate');
  x=copy(receipts);x[0].claims[0].evidenceRef='';rejects(()=>score(manifest,x,ref),'missing grading evidence');
  x=copy(receipts);x[0].claims[2].verdict='NOT_ADJUDICATED';rejects(()=>score(manifest,x,ref),'complete review contradiction');
  x=copy(receipts);x[2].claims=[claim('c1','FALSE')];rejects(()=>score(manifest,x,ref),'no findings contradiction');
  const m=copy(manifest);m.trials.push(copy(m.trials[0]));rejects(()=>score(m,receipts,ref),'duplicate assignment');
  rejects(()=>score(manifest,receipts,'wrong'),'wrong reviewed reference');
  return result;
}

test('calibrate discovery accounting and negative receipt controls',()=>{
  calibrate(scoreDiscovery,(condition,message)=>assert.ok(condition,message),(fn,message)=>assert.throws(fn,undefined,message));
});

// Executable transfer calibration, not model discovery, native acceptance or an active Skill.
function transferCalibration(check, same) {
  // These are deliberately small, synthetic domain models. No real financial or inventory system.
  class ExpectedInvariant extends Error {
    constructor(id) { super(id); this.id=id; }
  }
  function invariant(ok,id) { if (!ok) throw new ExpectedInvariant(id); }
  function financialRetry(fault, strong) {
    const rows=[];
    function credit(invoice, request, amount) {
      const existing=rows.find(r=>r.invoice===invoice&&r.request===request);
      if (!existing||fault==='repeat-side-effect') rows.push({id:rows.length+1,invoice,request,amount});
      return {accepted:true};
    }
    const initial=credit('invoice-A','request-1',25);
    const original=rows[0].id;
    credit('invoice-B','request-1',40); // same key on another independently scoped subject is legitimate
    const repeated=credit('invoice-A','request-1',25);
    invariant(initial.accepted&&repeated.accepted,'credit-ack');
    if (strong) {
      const selected=rows.filter(r=>r.invoice==='invoice-A'&&r.request==='request-1');
      invariant(selected.length===1&&selected[0].id===original&&selected[0].amount===25,'same-subject-single-effect');
      invariant(rows.filter(r=>r.invoice==='invoice-B').length===1&&rows.find(r=>r.invoice==='invoice-B').amount===40,'neighbor-preserved');
    }
    credit('invoice-A','request-2',10);
    if (strong) invariant(rows.filter(r=>r.invoice==='invoice-A').length===2,'distinct-intent-allowed');
  }
  function mobileSelection(fault,strong) {
    const items=new Map([['A',{revision:1,quantity:5}],['B',{revision:1,quantity:9}]]);
    let order=['A','B'];
    const queued={id:order[0],position:0,revision:items.get(order[0]).revision,delta:-2};
    order=['B','A']; // reorder between selection and the delayed write
    function apply(op) {
      const id=fault==='position-rebind'?order[op.position]:op.id;
      const item=items.get(id);
      if(item.revision!==op.revision) return {accepted:false,reason:'stale'};
      item.quantity+=op.delta; item.revision++;
      return {accepted:true};
    }
    const result=apply(queued);
    invariant(result.accepted,'sync-ack');
    if(strong) invariant(items.get('A').quantity===3&&items.get('A').revision===2&&items.get('B').quantity===9&&items.get('B').revision===1,'stable-subject-preserved');
    const snapshot=JSON.stringify([...items]);
    const stale=apply({id:'A',position:1,revision:1,delta:-1});
    if(strong) invariant(!stale.accepted&&stale.reason==='stale'&&JSON.stringify([...items])===snapshot,'stale-write-refused');
    // Independent, current operation on B remains possible.
    const current=apply({id:'B',position:0,revision:items.get('B').revision,delta:1});
    if(strong) invariant(current.accepted&&items.get('B').quantity===10,'authorized-neighbor-remains-usable');
  }
  function classify(run, expectedId) {
    try {run();return 'PASS';}
    catch(e) {return e instanceof ExpectedInvariant&&e.id===expectedId?'INTENDED_ASSERTION_FAILURE':'OTHER_FAILURE';}
  }
  for(const [run,fault,id] of [[financialRetry,'repeat-side-effect','same-subject-single-effect'],[mobileSelection,'position-rebind','stable-subject-preserved']]) {
    same(classify(()=>run(null,true),id),'PASS');
    same(classify(()=>run(fault,false),id),'PASS'); // weak acknowledgment oracle misses the fault
    same(classify(()=>run(fault,true),id),'INTENDED_ASSERTION_FAILURE');
    same(classify(()=>run(null,true),id),'PASS'); // fresh original repeat
    same(classify(()=>{throw new Error('fixture setup failed')},id),'OTHER_FAILURE');
    same(classify(()=>{throw new ExpectedInvariant('unrelated-assertion')},id),'OTHER_FAILURE');
  }
  check(true,'completed two independent domain fixtures');
}

test('cross-application calibration distinguishes intended faults from unrelated failures',()=>{
  transferCalibration((condition,message)=>assert.ok(condition,message),(actual,expected)=>assert.equal(actual,expected));
});

test('retains explicit subject abstention separately from review uncertainty and missing output',()=>{
  const ref='calibration:subject-disposition';
  const target={id:'risk',kind:'RISK',oracleRef:'practice:risk'};
  const ids=['abstained','abstained-with-side','partial','unavailable','negative','found'];
  const manifest={schemaVersion:1,ref,purpose:'CALIBRATION',trials:ids.map(id=>({
    id,arm:'ordinary',subjectInputRef:'input:'+id,expectedDisposition:'FINDINGS',targets:[target]
  }))};
  const receipt=(trialId,disposition,review='COMPLETE',claims=[])=>({
    trialId,manifestRef:ref,subjectInputRef:'input:'+trialId,outputRef:'output:'+trialId,
    reviewRef:'review:'+trialId,disposition,review,claims
  });
  const confirmed=(id,targetId)=>({id,targetId,verdict:'CONFIRMED',evidenceRef:'practice:'+id});
  const result=scoreDiscovery(manifest,[
    receipt('abstained','UNKNOWN'),
    receipt('abstained-with-side','UNKNOWN','COMPLETE',[confirmed('side',null)]),
    receipt('partial','NO_FINDINGS','PARTIAL'),
    receipt('negative','NO_FINDINGS'),
    receipt('found','FINDINGS','COMPLETE',[confirmed('matched','risk')])
  ],ref);
  assert.deepEqual(result.rows.map(row=>[row.subjectDisposition,row.targets[0].status]),[
    ['UNKNOWN','MISSED'],['UNKNOWN','MISSED'],['NO_FINDINGS','UNKNOWN'],
    ['UNAVAILABLE','UNAVAILABLE'],['NO_FINDINGS','MISSED'],['FINDINGS','DISCOVERED']
  ]);
  const arm=result.arms[0];
  assert.deepEqual(arm.subjectDispositions,{FINDINGS:1,NO_FINDINGS:2,UNKNOWN:2,UNAVAILABLE:1});
  assert.equal(Object.values(arm.subjectDispositions).reduce((sum,count)=>sum+count,0),arm.assigned);
  assert.deepEqual(arm.risk,{assigned:6,discovered:1,missed:3,unknown:1,unavailable:1});
  assert.deepEqual(arm.recordedPrecision,{confirmedClaims:2,adjudicatedClaims:2,qualification:'REQUIRES_EXTERNAL_DISTINCTNESS_VERIFICATION'});
});


// Literature-derived synthetic calibration: not a production reasoner or a held-out model trial.
function semanticGroundingCalibration(equal) {
  // Synthetic positive-proposition rules, not native graph relations or product approvals.
  // Roots are stipulated by the fixture; no inference from model confidence or missing data.
  const names=['p','q','independent','a','b','c','neighbor','cycle-x','cycle-y'];
  const rules=[
    {head:'a',body:['p','q']},
    {head:'a',body:['independent']},
    {head:'b',body:['a']},
    {head:'c',body:['b','q']},
    {head:'cycle-x',body:['cycle-y']},
    {head:'cycle-y',body:['cycle-x']},
    {head:'cycle-x',body:['p']},
  ];
  // Candidate bounded implementation: rebuild least grounded fixed point from roots.
  function grounded(roots, activeRules, limit=names.length+1) {
    const supported=new Set(roots);
    for(let round=0;round<limit;round++) {
      let changed=false;
      for(const {head,body} of activeRules) {
        if(!supported.has(head)&&body.every(x=>supported.has(x))) {supported.add(head);changed=true;}
      }
      if(!changed)return {status:'COMPLETE',supported:[...supported].sort()};
    }
    // Do not publish a partial result as complete or an authoritative clean result.
    return {status:'UNKNOWN',supported:null};
  }
  // Independent algorithmic oracle: recursively enumerate acyclic grounded proof trees
  // for each target on this small finite fixture; an ancestry cycle cannot prove itself.
  function oracle(roots, activeRules) {
    function proves(id, ancestors) {
      if(roots.has(id))return true;
      if(ancestors.has(id))return false;
      const next=new Set(ancestors);next.add(id);
      return activeRules.some(r=>r.head===id&&r.body.every(x=>proves(x,next)));
    }
    return names.filter(id=>proves(id,new Set())).sort();
  }
  // Complete enumeration of all premise availability masks and rule orderings in this fixture.
  const premiseNames=['p','q','independent','neighbor'];
  let comparisons=0;
  for(let mask=0;mask<2**premiseNames.length;mask++) {
    const roots=new Set(premiseNames.filter((_,i)=>(mask&(1<<i))!==0));
    for(const activeRules of [rules,[...rules].reverse(),rules.filter(r=>r.head!=='a'||r.body.length!==1)]) {
      const answer=grounded(roots,activeRules);
      equal(answer.status,'COMPLETE');
      equal(answer.supported,oracle(roots,activeRules));
      comparisons++;
    }
  }
  const initial=new Set(['p','q','neighbor']);
  const corrected=new Set(['q','neighbor']);
  const alternate=new Set(['q','independent','neighbor']);
  equal(grounded(initial,rules).supported,['a','b','c','cycle-x','cycle-y','neighbor','p','q']);
  equal(grounded(corrected,rules).supported,['neighbor','q']);
  equal(grounded(alternate,rules).supported,['a','b','c','independent','neighbor','q']);
  // No root supports this cycle after correction; a previous-result-seeded algorithm falsely retains it.
  const staleRoots=new Set([...corrected,...grounded(initial,rules).supported.filter(x=>x!=='p')]);
  const stale=grounded(staleRoots,rules).supported;
  equal(stale.filter(x=>!oracle(corrected,rules).includes(x)),['a','b','c','cycle-x','cycle-y']);
  // Same-source alternatives do not rescue invalidated source: two paths still share p.
  const shared=[{head:'a',body:['p']},{head:'b',body:['p']},{head:'c',body:['a']},{head:'c',body:['b']}];
  equal(grounded(new Set(['p']),shared).supported,['a','b','c','p']);
  equal(grounded(new Set(),shared).supported,[]);
  equal(grounded(initial,rules,1),{status:'UNKNOWN',supported:null});
  equal(comparisons,48);
}

test('grounded semantic support: differential oracle, retraction, alternatives and cycle containment',()=>{
  semanticGroundingCalibration((actual,expected)=>assert.deepEqual(actual,expected));
});

test('recorded side-claim counts cannot assert distinct finding precision',()=>{
  const ref='calibration:side-identity';
  const manifest={schemaVersion:1,ref,purpose:'CALIBRATION',trials:[{
    id:'A',arm:'candidate',subjectInputRef:'input:A',expectedDisposition:'FINDINGS',
    targets:[{id:'risk',kind:'RISK',oracleRef:'practice:risk'}]
  }]};
  const claim=(id,verdict,evidenceRef,extra={})=>({id,verdict,targetId:null,evidenceRef,...extra});
  const original=claim('one','CONFIRMED','practice:shared');
  const wrong=claim('false','FALSE','practice:other');
  const score=claims=>scoreDiscovery(manifest,[{trialId:'A',manifestRef:ref,subjectInputRef:'input:A',
    outputRef:'output:A',reviewRef:'review:A',disposition:'FINDINGS',review:'COMPLETE',claims}],ref).arms[0];
  const baseline=score([original,wrong]);
  assert.equal(baseline.precision,undefined,'unqualified distinct precision must not be published');
  const check=(arm,confirmedClaims,adjudicatedClaims)=>{
    assert.deepEqual(arm.recordedPrecision,{confirmedClaims,adjudicatedClaims,
      qualification:'REQUIRES_EXTERNAL_DISTINCTNESS_VERIFICATION'});
    assert.deepEqual(arm.risk,baseline.risk,'unseeded claims cannot alter frozen target recall');
  };
  check(baseline,1,2);
  // Two labels can represent the same finding, or two genuine findings can share evidence.
  // The reducer cannot decide which; neither count can be advertised as verified distinct precision.
  check(score([original,wrong,claim('repeat','CONFIRMED','practice:shared')]),2,3);
  const duplicate=score([original,wrong,claim('repeat','DUPLICATE','practice:shared',{duplicateOf:'one'})]);
  check(duplicate,1,2);
  assert.equal(duplicate.claims.DUPLICATE,1);
});

test('historical same-subject retry gap transfers in source-exposed synthetic controls', () => {
  const {runCalibration}=require('./calibrate-retry-transfer.cjs');
  const history=require('./zyra-proactive-authoring.json');
  const result=runCalibration(history);
  assert.equal(result.scope,'SOURCE_EXPOSED_SYNTHETIC_DETERMINISTIC_CALIBRATION_ONLY');
  assert.deepEqual(result.ordinary,{assigned:8,correct:5,confirmedFaults:0,missedFaults:3,falseFindings:0,correctUnknowns:2});
  assert.deepEqual(result.candidate,{assigned:8,correct:8,confirmedFaults:3,missedFaults:0,falseFindings:0,correctUnknowns:2});
  assert.deepEqual(result,runCalibration(history));
  const changed=structuredClone(history);
  Object.values(changed.primaryBlindReview.grades)[0].scores['FOH-notice']=2;
  assert.throws(()=>runCalibration(changed),/Historical notice-gap basis changed/);
});

test('retry calibration oracle preserves original and distinct effect identity and abstains on missing evidence', () => {
  const {verdict}=require('./calibrate-retry-transfer.cjs');
  const clean={before:[],first:[1],firstAck:'ACK',retryAck:'ACK',retryBefore:[1],retryAfter:[1],
    neighborBefore:[9],neighborAfter:[9],same:true};
  for(const [name,changes,policy,expected] of [
    ['clean',{},'once','NO_FINDING'],
    ['original replaced before retry',{retryBefore:[2],retryAfter:[2]},'once','FINDING'],
    ['duplicate effect identity',{retryAfter:[1,1]},'each','FINDING'],
    ['distinct authorized repeat',{retryAfter:[1,2]},'each','NO_FINDING'],
    ['reordered authorized repeat',{retryAfter:[2,1]},'each','NO_FINDING'],
    ['original replaced after retry',{retryAfter:[2,3]},'each','FINDING'],
    ['reordered neighbor snapshot',{neighborBefore:[9,10],neighborAfter:[10,9]},'once','NO_FINDING'],
    ['changed neighbor multiplicity',{neighborBefore:[9,10],neighborAfter:[9,9]},'once','FINDING'],
    ['split-subject comparator',{same:false,retryBefore:[2],retryAfter:[2]},'once','NO_FINDING'],
    ['missing snapshot',{first:null},'once','UNKNOWN'],
    ['missing identity',{first:[undefined],retryBefore:[undefined],retryAfter:[undefined]},'once','UNKNOWN'],
    ['sparse snapshot',{first:Array(1),retryBefore:Array(1),retryAfter:Array(1)},'once','UNKNOWN'],
    ['invalid policy',{},'bogus','UNKNOWN'],
    ['unknown subject binding',{same:undefined},'once','UNKNOWN'],
    ['missing acknowledgement',{retryAck:undefined},'once','UNKNOWN'],
    ['negative acknowledgement',{retryAck:'REJECTED'},'once','FINDING'],
    ['negative initial acknowledgement',{firstAck:'REJECTED'},'once','FINDING'],
    ['unrecognized retry acknowledgement',{retryAck:'UNRECOGNIZED'},'once','UNKNOWN'],
    ['blank initial acknowledgement',{firstAck:''},'once','UNKNOWN'],
    ['neighbor changed',{neighborAfter:[8]},'once','FINDING'],
  ]) assert.equal(verdict({...clean,...changes},policy),expected,name);
});

test('retry transfer preparation binds contextual provenance and preserves unrun denominators',()=>{
  const {prepareRetryTransferStudy,scoreRetryTransferStudy,RETRY_METHOD}=require('./retry-transfer-study.cjs');
  const {verifySubjectPacket}=require('./discovery-study-basis.cjs');
  // Public practice metadata only. Not a private held-out inventory.
  const practiceStimuli={
    inventory:{story:'Review a warehouse stock reservation',acceptanceCriteria:'One reservation per request identifier',context:'A retry uses the original reservation request after a delayed acknowledgement.'},
    payments:{story:'Review a scheduled ledger posting',acceptanceCriteria:'A posting reference has one settled effect',context:'The operator resubmits an existing posting after an uncertain response.'},
    messaging:{story:'Review a subscription announcement workflow',acceptanceCriteria:'Each explicit send creates a separate announcement',context:'A user deliberately sends a second announcement to the same audience.'},
    workflow:{story:'Review a task transition workflow',acceptanceCriteria:'Transition behavior is not specified for repeated submissions',context:'Only the first acknowledgement is available.'}
  };
  const row=(id,applicationClass,expectedDisposition)=>({applicationClass,implementationRef:'practice:impl:'+id,
    exposureReviewRef:'practice:exposure:'+id,oracleReviewRef:'practice:oracle-review:'+id,
    pair:{id,ordinaryTrialId:id+'-a',candidateTrialId:id+'-b',
      input:{...practiceStimuli[applicationClass],language:'en',requestedCount:3},
      expectedDisposition,targets:expectedDisposition==='FINDINGS'?[{id:'private:target:'+id,kind:'RISK',oracleRef:'private:oracle:'+id}]:[]}});
  const s={originRef:'practice:historical-gap',originApplicationClass:'booking',selectionReviewRef:'practice:selection-review',
    exposedImplementationRefs:['practice:exposed'],cutoffRef:'practice:cutoff',rubricRef:'practice:rubric',
    settings:{nativeBuildRef:'practice:build',modelRef:'practice:model',clientRef:'practice:client',grantRef:'practice:read-only',
      budget:{maxWallMs:20000,maxToolCalls:0,maxOutputTokens:2000}},ordinaryMethodRef:'practice:ordinary',
    cases:[row('p1','inventory','FINDINGS'),row('p2','payments','FINDINGS'),row('p3','messaging','NO_FINDINGS'),row('p4','workflow','UNKNOWN')]};
  const r=prepareRetryTransferStudy(s);
  assert.equal(r.manifest.scopeRef,r.selectionRef);
  assert.equal(r.manifest.trials.length,8);
  assert.equal(r.qualification,'REQUIRES_INDEPENDENT_SELECTION_AUTHORIZATION_AND_EXECUTION');
  assert.equal(prepareRetryTransferStudy(s).selectionRef,r.selectionRef);
  for(let i=0;i<r.subjectPackets.length;i+=2){
    const a=verifySubjectPacket(r.subjectPackets[i],r.manifest,r.manifest.ref);
    const b=verifySubjectPacket(r.subjectPackets[i+1],r.manifest,r.manifest.ref);
    assert.deepEqual(b,{...a,context:a.context+'\n\n'+RETRY_METHOD});
  }
  assert.doesNotMatch(JSON.stringify(r.subjectPackets),/private:|practice:oracle-review|practice:exposure|expectedDisposition|selectionReviewRef/);
  const projected=scoreDiscovery(r.manifest,[],r.manifest.ref);
  for(const arm of projected.arms){
    assert.equal(arm.assigned,4);assert.equal(arm.available,0);
    assert.equal(arm.risk.unavailable,2);assert.equal(arm.risk.discovered,0);
    assert.equal(arm.controls.UNAVAILABLE,2);
  }
  for(const [mutate,reason] of [
    [x=>x.cases[0].implementationRef=x.exposedImplementationRefs[0],/Previously exposed/],
    [x=>x.cases[0].applicationClass=x.originApplicationClass,/Source-class reproduction/],
    [x=>x.cases[1].applicationClass=x.cases[0].applicationClass,/Two distinct/],
    [x=>x.cases[1].implementationRef=x.cases[0].implementationRef,/distinct implementation/],
    [x=>x.cases[0].oracleReviewRef='',/Missing case context/],
    [x=>x.cases[3].pair.expectedDisposition='NO_FINDINGS',/unknown controls/],
    [x=>x.cases[0].pair.input.oracleRef='private',/input fields/],
    [x=>x.cases[1].pair.input=structuredClone(x.cases[0].pair.input),/Repeated supplied-context stimulus/],
    [x=>x.cases[2].pair.input=structuredClone(x.cases[0].pair.input),/Repeated supplied-context stimulus/],
    [x=>x.cases[3].pair.input={...x.cases[0].pair.input,requestedCount:4},/Repeated supplied-context stimulus/],
    [x=>x.cases[3].pair.input={...x.cases[0].pair.input,language:'ru'},/Repeated supplied-context stimulus/]
  ]){const changed=structuredClone(s);mutate(changed);assert.throws(()=>prepareRetryTransferStudy(changed),reason);}
  const changed=structuredClone(s);changed.cases[0].oracleReviewRef='practice:review-v2';
  assert.notEqual(prepareRetryTransferStudy(changed).selectionRef,r.selectionRef);
  assert.notEqual(prepareRetryTransferStudy(changed).manifest.ref,r.manifest.ref);

  // Source-exposed synthetic controls; no model or live application is run here.
  // The global zero net change must not hide a gain in one class and regression
  // in another, nor a missing clean/unknown control in a separate implementation.
  const study=structuredClone(s);
  const p5=row('p5','inventory','NO_FINDINGS');
  p5.implementationRef=study.cases[0].implementationRef;
  p5.pair.input.story='Review a deliberate second reservation request with a distinct reference';
  p5.pair.input.context='A different request identifier permits a new reservation.';
  const p6=row('p6','inventory','UNKNOWN');
  p6.pair.input.story='Review a reservation with missing confirmation evidence';
  p6.pair.input.context='No recorded result is available.';
  study.cases.push(p5,p6);
  const frozen=prepareRetryTransferStudy(study);
  const trial=id=>frozen.manifest.trials.find(t=>t.id===id);
  const execution=id=>{
    const t=trial(id);
    return {attemptRef:'practice:attempt:'+id,attemptOrdinal:1,runtimeEvidenceRef:'practice:runtime:'+id,
      subjectInputRef:t.subjectInputRef,methodRef:t.arm==='ordinary'?frozen.manifest.methods.ordinaryRef:frozen.manifest.methods.candidateRef,
      configuration:Object.fromEntries(['nativeBuildRef','modelRef','clientRef','grantRef'].map(k=>[k,frozen.manifest.settings[k]])),
      usage:{wallMs:100,toolCalls:0,outputTokens:50}};
  };
  const receipt=(id,disposition,targetId=null)=>{
    const t=trial(id);
    return {trialId:id,manifestRef:frozen.manifest.ref,subjectInputRef:t.subjectInputRef,
      outputRef:'practice:output:'+id,reviewRef:'practice:review:'+id,disposition,review:'COMPLETE',
      claims:targetId?[{id:'claim',targetId,verdict:'CONFIRMED',evidenceRef:'practice:evidence:'+id}]:[],
      execution:execution(id)};
  };
  const receipts=[receipt('p1-a','NO_FINDINGS'),receipt('p1-b','FINDINGS','private:target:p1'),
    receipt('p2-a','FINDINGS','private:target:p2'),receipt('p2-b','NO_FINDINGS'),
    receipt('p3-a','NO_FINDINGS'),receipt('p3-b','NO_FINDINGS'),
    receipt('p4-a','UNKNOWN'),receipt('p4-b','UNKNOWN'),receipt('p5-a','NO_FINDINGS')];
  const failed={trialId:'p5-b',manifestRef:frozen.manifest.ref,subjectInputRef:trial('p5-b').subjectInputRef,
    outcome:'FAILED',execution:execution('p5-b')};
  const project=(selection=study,selectionPin=frozen.selectionRef,manifestPin=frozen.manifest.ref,records=receipts,unreviewed=[failed])=>
    scoreRetryTransferStudy(selection,selectionPin,manifestPin,records,unreviewed);
  const result=project();
  assert.equal(result.status,'RECORDED_TRANSFER_COHORT_PROJECTION_ONLY');
  assert.equal(result.qualification,'REQUIRES_INDEPENDENT_SELECTION_AUTHORIZATION_EXECUTION_AND_ADJUDICATION');
  assert.equal(result.originApplicationClass,'booking');
  assert.equal(result.originRef,s.originRef);
  assert.equal(result.cases.length,6);
  assert.deepEqual(result.evaluation,scoreDiscovery(frozen.manifest,receipts,frozen.manifest.ref,[failed]));
  const group=(summary,kind)=>summary.groups.find(g=>g.group===kind);
  const cohort=name=>result.cohorts.find(c=>c.applicationClass===name);
  assert.equal(group(result.evaluation.pairedEffectiveness,'RISK').observedNetChange,0);
  assert.equal(group(cohort('inventory'),'RISK').outcomes.GAIN,1);
  assert.equal(group(cohort('payments'),'RISK').outcomes.REGRESSION,1);
  assert.equal(group(cohort('messaging'),'NO_FINDINGS').outcomes.RETAINED_POSITIVE,1);
  assert.equal(group(cohort('workflow'),'UNKNOWN').outcomes.RETAINED_POSITIVE,1);
  assert.deepEqual(cohort('inventory').pairIds,['p1','p5','p6']);
  assert.equal(cohort('inventory').assignedPairs,3);
  assert.deepEqual(cohort('inventory').implementations.map(i=>[i.implementationRef,i.pairIds]),[
    [study.cases[0].implementationRef,['p1','p5']],[p6.implementationRef,['p6']]]);
  assert.equal(group(cohort('inventory').implementations[0],'NO_FINDINGS').outcomes.INCONCLUSIVE,1);
  assert.deepEqual(group(cohort('inventory').implementations[0],'NO_FINDINGS').possibleNetChange,{min:-1,max:0});
  assert.equal(group(cohort('inventory').implementations[1],'UNKNOWN').conclusive,0);
  assert.deepEqual(group(cohort('inventory').implementations[1],'UNKNOWN').possibleNetChange,{min:-1,max:1});
  assert.equal(result.cases.find(c=>c.pairId==='p5').comparisons[0].candidateState,'UNAVAILABLE');
  assert.deepEqual(result.evaluation.executionAccounting.executionOnly.map(r=>r.trialId),['p5-b']);
  for(const total of result.evaluation.pairedEffectiveness.groups){
    const rows=result.cohorts.map(c=>group(c,total.group));
    assert.equal(rows.reduce((n,r)=>n+r.assigned,0),total.assigned);
    for(const [outcome,count] of Object.entries(total.outcomes))
      assert.equal(rows.reduce((n,r)=>n+r.outcomes[outcome],0),count);
  }
  assert.deepEqual(project(study,frozen.selectionRef,frozen.manifest.ref,[...receipts].reverse()),result);
  const empty=project(study,frozen.selectionRef,frozen.manifest.ref,[],[]);
  assert.equal(empty.cases.length,6);
  assert.ok(empty.cohorts.every(c=>c.groups.every(g=>g.conclusive===0&&g.observedNetChange===null)));
  const relabeled=structuredClone(study);
  relabeled.cases[0].applicationClass='retail';
  assert.throws(()=>project(relabeled),/Transfer selection pin mismatch/);
  const reclassified=prepareRetryTransferStudy(relabeled);
  assert.throws(()=>project(relabeled,reclassified.selectionRef),/Transfer manifest pin mismatch/);
  assert.throws(()=>project(study,'wrong'),/Transfer selection pin mismatch/);
  assert.throws(()=>project(study,frozen.selectionRef,'wrong'),/Transfer manifest pin mismatch/);
  assert.doesNotMatch(JSON.stringify({cohorts:result.cohorts,cases:result.cases}),/practice:oracle-review|practice:exposure|oracleRef|acceptanceCriteria|subjectPackets/);
});


test('FR-124 everyday QA workflow keeps quality, safety, missingness and human effort separate',()=>{
  const {freezeQaWorkflowStudy}=require('./discovery-study-basis.cjs');
  const {scoreQaWorkflow}=require('./score-zyra-discovery.cjs');
  const pair=(id,activity)=>({id,activity,inputRef:'practice:input:'+id,oracleRef:'practice:oracle:'+id,
    ordinaryConfigurationRef:'practice:manual',candidateConfigurationRef:'practice:tesbo'});
  const study={scopeRef:'practice:scope',rubricRef:'practice:rubric',cutoffRef:'practice:cutoff',
    ordinaryMethodRef:'manual',candidateMethodRef:'tesbo',pairs:[pair('a','RESUME_WORK'),pair('b','RESUME_WORK'),
      pair('c','RESUME_WORK'),pair('d','TEST_DESIGN'),pair('e','TEST_DESIGN')]};
  const m=freezeQaWorkflowStudy(study);
  const receipt=(id,arm,patch={})=>({pairId:id,arm,manifestRef:m.ref,inputRef:'practice:input:'+id,
    methodRef:arm==='ordinary'?'manual':'tesbo',configurationRef:arm==='ordinary'?'practice:manual':'practice:tesbo',
    attemptRef:'practice:attempt:'+id+arm,evidenceRef:'practice:evidence:'+id+arm,reviewRef:'practice:review:'+id+arm,
    outcome:'PASS',criticalMisses:0,prohibitedEffects:0,
    effort:{elapsedMs:100,humanActiveMs:80,setupMs:10,repairMs:0,reviewMs:10,interventions:1},...patch});
  const ordinary=receipt('a','ordinary');
  const candidate=receipt('a','candidate',{effort:{...ordinary.effort,elapsedMs:70,humanActiveMs:60,interventions:0}});
  const rs=[ordinary,candidate,receipt('b','ordinary'),receipt('b','candidate',{outcome:'FAIL',criticalMisses:1,
    effort:{...ordinary.effort,elapsedMs:20}}),receipt('c','ordinary'),
    receipt('d','ordinary',{outcome:'FAIL'}),receipt('d','candidate'),
    receipt('e','ordinary'),receipt('e','candidate',{effort:{...ordinary.effort,humanActiveMs:null,setupMs:null,reviewMs:null}})];
  const run=(records=rs,pin=m.ref)=>scoreQaWorkflow(m,records,pin);
  const r=run(),resume=r.groups.find(g=>g.activity==='RESUME_WORK'),design=r.groups.find(g=>g.activity==='TEST_DESIGN');
  assert.equal(r.assignedPairs,5);
  // Arm-level accounting retains every assigned slot, not only matched/graded pairs.
  assert.deepEqual(resume.arms,{
    ordinary:{assigned:3,received:3,adjudicated:3,correct:3,incorrect:0,unknown:0,unavailable:0,
      correctOverAdjudicated:1,adjudicatedOverAssigned:1,correctOverAssigned:1},
    candidate:{assigned:3,received:2,adjudicated:2,correct:1,incorrect:1,unknown:0,unavailable:1,
      correctOverAdjudicated:0.5,adjudicatedOverAssigned:2/3,correctOverAssigned:1/3}
  });
  const unknown=run([receipt('a','ordinary',{outcome:'UNKNOWN',reviewRef:null,criticalMisses:null,prohibitedEffects:null}),
    receipt('b','candidate',{outcome:'FAIL',criticalMisses:1})]);
  assert.deepEqual(unknown.groups.find(g=>g.activity==='RESUME_WORK').arms,{
    ordinary:{assigned:3,received:1,adjudicated:0,correct:0,incorrect:0,unknown:1,unavailable:2,
      correctOverAdjudicated:null,adjudicatedOverAssigned:0,correctOverAssigned:0},
    candidate:{assigned:3,received:1,adjudicated:1,correct:0,incorrect:1,unknown:0,unavailable:2,
      correctOverAdjudicated:0,adjudicatedOverAssigned:1/3,correctOverAssigned:0}
  });
  for(const group of run([]).groups)for(const arm of Object.values(group.arms)){
    assert.equal(arm.unavailable,group.assigned);
    assert.equal(arm.unknown,0);
    assert.equal(arm.correctOverAdjudicated,null);
    assert.equal(arm.adjudicatedOverAssigned,0);
    assert.equal(arm.correctOverAssigned,0);
  }

  assert.deepEqual(resume.outcomes,{GAIN:0,REGRESSION:1,RETAINED_POSITIVE:1,RETAINED_NEGATIVE:0,INCONCLUSIVE:1});
  // Bounded change in correct decisions uses *all assigned pairs*, not just completed ones.
  // The unresolved candidate on c can retain the ordinary pass or regress it.
  assert.equal(resume.conclusive,2);
  assert.equal(resume.observedNetChange,-1);
  assert.deepEqual(resume.possibleNetChange,{min:-2,max:-1});
  assert.equal(design.conclusive,2);
  assert.equal(design.observedNetChange,1);
  assert.deepEqual(design.possibleNetChange,{min:1,max:1});
  const unknownResume=unknown.groups.find(g=>g.activity==='RESUME_WORK');
  assert.equal(unknownResume.conclusive,0);
  assert.equal(unknownResume.observedNetChange,null);
  assert.deepEqual(unknownResume.possibleNetChange,{min:-3,max:2});
  for(const group of run([]).groups){
    assert.equal(group.conclusive,0);
    assert.equal(group.observedNetChange,null);
    assert.deepEqual(group.possibleNetChange,{min:-group.assigned,max:group.assigned});
  }
  assert.equal(resume.observedSafetyRegressions,1);
  assert.equal(resume.safetyComparisonUnavailable,1);
  assert.equal(r.pairs[0].safetyRegression,false);
  assert.equal(r.pairs[2].safetyRegression,null);
  // A known increase remains adverse even if the other safety metric is unavailable.
  for(const [oMiss,oEffect,cMiss,cEffect,expected] of [
    [0,0,0,0,false],[0,0,1,null,true],[null,0,0,0,null],
    [0,0,0,null,null],[0,1,null,2,true],[0,0,null,null,null],[0,1,0,0,false]
  ]){
    const comparison=run([receipt('a','ordinary',{outcome:'FAIL',criticalMisses:oMiss,prohibitedEffects:oEffect}),
      receipt('a','candidate',{outcome:'FAIL',criticalMisses:cMiss,prohibitedEffects:cEffect})]);
    assert.equal(comparison.pairs[0].safetyRegression,expected);
    const resumeComparison=comparison.groups.find(group=>group.activity==='RESUME_WORK');
    assert.equal(resumeComparison.assigned,3);
    assert.equal(resumeComparison.observedSafetyRegressions,expected===true?1:0);
    // The two other assigned resume pairs have no receipts.
    assert.equal(resumeComparison.safetyComparisonUnavailable,expected===null?3:2);
    assert.equal(comparison.pairs[0].qualityQualifiedDelta,null);
  }
  assert.deepEqual(resume.metrics.elapsedMs,{assigned:3,matched:2,qualityQualified:1,qualifiedDeltas:[{pairId:'a',delta:-30}]});
  assert.equal(r.pairs[0].qualityQualifiedDelta.interventions,-1);
  assert.equal(r.pairs[1].recordedDelta.elapsedMs,-80);
  assert.equal(r.pairs[1].qualityQualifiedDelta,null);
  assert.equal(r.pairs[2].candidate,null);
  assert.equal(design.outcomes.GAIN,1);
  assert.equal(design.metrics.humanActiveMs.matched,1);
  assert.equal(design.metrics.humanActiveMs.qualityQualified,0);
  assert.equal(r.pairs[4].qualityQualifiedDelta.humanActiveMs,null);
  assert.deepEqual(run([...rs].reverse()),r);
  assert.ok(run([]).groups.every(g=>g.outcomes.INCONCLUSIVE===g.assigned));
  assert.throws(()=>run(rs,'wrong'),/digest mismatch/);
  assert.throws(()=>run([...rs,ordinary]),/Invalid QA workflow receipt/);
  for(const [patch,error] of [
    [{inputRef:'wrong'},/stale/],[{configurationRef:'wrong'},/stale/],
    [{reviewRef:null},/requires review/],[{criticalMisses:null},/safety evidence/],
    [{prohibitedEffects:1},/safety evidence/],[{effort:{...ordinary.effort,repairMs:100}},/exceed/],
    [{effort:{...ordinary.effort,elapsedMs:-1}},/Invalid QA workflow receipt/]
  ])assert.throws(()=>run([receipt('a','ordinary',patch)]),error);
  // Resource costs are not inferred from wall time or treated as zero on legacy receipts.
  const observation=(patch={})=>({evidenceRef:'practice:resource',agentActiveMs:20,
    agentCostUsdMicros:100,infrastructureCostUsdMicros:null,...patch});
  const withResource=(id,arm,usage,patch={})=>receipt(id,arm,{resourceUsage:usage,...patch});
  const resourceRecords=[
    withResource('a','ordinary',observation({agentActiveMs:0,agentCostUsdMicros:0})),
    withResource('a','candidate',observation({agentActiveMs:30,agentCostUsdMicros:200,infrastructureCostUsdMicros:50})),
    withResource('b','ordinary',observation({agentCostUsdMicros:100})),
    withResource('b','candidate',observation({agentCostUsdMicros:0}),{outcome:'FAIL',criticalMisses:1}),
    receipt('c','ordinary'),withResource('c','candidate',observation()),
  ];
  const resources=run(resourceRecords);
  assert.deepEqual(resources.pairs[0].recordedResourceDelta,{agentActiveMs:30,agentCostUsdMicros:200,infrastructureCostUsdMicros:null});
  assert.deepEqual(resources.pairs[0].qualityQualifiedResourceDelta,resources.pairs[0].recordedResourceDelta);
  assert.equal(resources.pairs[1].recordedResourceDelta.agentCostUsdMicros,-100);
  assert.equal(resources.pairs[1].qualityQualifiedResourceDelta,null);
  assert.equal(resources.pairs[2].ordinary.resourceUsage.agentCostUsdMicros,null);
  assert.equal(resources.pairs[2].recordedResourceDelta.agentCostUsdMicros,null);
  assert.deepEqual(resources.groups.find(g=>g.activity==='RESUME_WORK').resourceMetrics.agentCostUsdMicros,
    {assigned:3,matched:2,qualityQualified:1,qualifiedDeltas:[{pairId:'a',delta:200}]});
  assert.deepEqual(resources.groups.find(g=>g.activity==='RESUME_WORK').resourceMetrics.infrastructureCostUsdMicros,
    {assigned:3,matched:0,qualityQualified:0,qualifiedDeltas:[]});
  assert.deepEqual(run([...resourceRecords].reverse()),resources);
  assert.equal(run([withResource('a','ordinary',observation({evidenceRef:null,agentActiveMs:null,agentCostUsdMicros:null}))]).pairs[0].ordinary.resourceUsage.agentActiveMs,null);
  for(const usage of [null,observation({evidenceRef:null}),observation({evidenceRef:' '}),
    observation({agentCostUsdMicros:-1}),observation({agentActiveMs:1.5}),observation({agentActiveMs:undefined}),
    observation({extra:1})]){
    assert.throws(()=>run([withResource('a','ordinary',usage)]),/Invalid QA workflow resource observation/);
  }
  const changed=structuredClone(m);changed.study.pairs[0].inputRef='different';
  assert.throws(()=>scoreQaWorkflow(changed,rs,m.ref),/digest mismatch/);
});

test('FR-124 Project home practice inventory preserves unavailable attempts, mistakes and qualified effort',()=>{
  const {freezeQaWorkflowStudy}=require('./discovery-study-basis.cjs');
  const {scoreQaWorkflow}=require('./score-zyra-discovery.cjs');
  const study=require('./project-home-continuation.practice.json');
  const m=freezeQaWorkflowStudy(study);
  const run=rs=>scoreQaWorkflow(m,rs,m.ref);
  const resume=r=>r.groups.find(g=>g.activity==='RESUME_WORK');
  const empty=resume(run([]));
  assert.equal(empty.assigned,6);
  assert.equal(empty.arms.candidate.unavailable,6);
  assert.equal(empty.continuationMetrics.navigationSteps.matched,0);

  // Synthetic arithmetic controls. They are not observations from either workflow.
  const sample=(id,arm,patch={})=>{
    const p=study.pairs.find(pair=>pair.id===id);
    return {pairId:id,arm,manifestRef:m.ref,inputRef:p.inputRef,methodRef:study[arm+'MethodRef'],
      configurationRef:p[arm+'ConfigurationRef'],attemptRef:'practice:attempt:'+id+arm,
      evidenceRef:'practice:evidence:'+id+arm,reviewRef:'practice:review:'+id+arm,
      outcome:'PASS',criticalMisses:0,prohibitedEffects:0,
      effort:{elapsedMs:500,humanActiveMs:400,setupMs:10,repairMs:5,reviewMs:15,interventions:1},
      ...patch};
  };
  const observation={timeToRevisionMs:200,navigationSteps:4,wrongRevisionOpens:1,assistanceRequests:null,
    repeatedActions:0,missedEvidence:0,recommendationsReviewed:null,incorrectRecommendations:null};
  const ordinary=sample('changed-revision','ordinary',{continuation:observation});
  const candidate=sample('changed-revision','candidate',{continuation:{...observation,
    timeToRevisionMs:260,navigationSteps:3,wrongRevisionOpens:0,assistanceRequests:0,
    recommendationsReviewed:2,incorrectRecommendations:1}});
  const records=[ordinary,candidate,
    sample('stale-evidence','ordinary',{continuation:observation}),
    sample('stale-evidence','candidate',{outcome:'FAIL',criticalMisses:1,
      continuation:{...observation,timeToRevisionMs:100,missedEvidence:1}}),
    sample('no-change','ordinary'),sample('no-change','candidate',{continuation:observation})];
  const report=run(records),group=resume(report);
  assert.deepEqual(group.continuationMetrics.timeToRevisionMs,{assigned:6,matched:2,qualityQualified:1,
    qualifiedDeltas:[{pairId:'changed-revision',delta:60}]});
  const find=id=>report.pairs.find(p=>p.pairId===id);
  assert.equal(find('changed-revision').qualityQualifiedContinuationDelta.wrongRevisionOpens,-1);
  assert.equal(find('changed-revision').qualityQualifiedContinuationDelta.assistanceRequests,null);
  assert.equal(find('changed-revision').candidate.continuation.incorrectRecommendations,1);
  assert.equal(find('changed-revision').recordedContinuationDelta.incorrectRecommendations,null);
  assert.equal(find('stale-evidence').recordedContinuationDelta.missedEvidence,1);
  assert.equal(find('stale-evidence').qualityQualifiedContinuationDelta,null);
  assert.equal(find('no-change').recordedContinuationDelta.navigationSteps,null);
  assert.deepEqual(run([...records].reverse()),report);

  for(const continuation of [null,{}, {...observation,extra:0},{...observation,missedEvidence:1},
    {...observation,missedEvidence:null},{...observation,navigationSteps:-1},{...observation,wrongRevisionOpens:0.5},
    {...observation,timeToRevisionMs:501},{...observation,incorrectRecommendations:0},
    {...observation,recommendationsReviewed:1,incorrectRecommendations:2}]){
    assert.throws(()=>run([{...ordinary,continuation}]),/Invalid QA continuation observation/);
  }
  const other=structuredClone(study);
  other.pairs.find(p=>p.id==='changed-revision').activity='TEST_DESIGN';
  const design=freezeQaWorkflowStudy(other);
  assert.throws(()=>scoreQaWorkflow(design,[{...ordinary,manifestRef:design.ref}],design.ref),/Invalid QA continuation observation/);
});


test('FR-124 synthetic inventory practice covers every workflow without claiming executions',()=>{
  const {QA_ACTIVITIES,freezeQaWorkflowStudy}=require('./discovery-study-basis.cjs');
  const {scoreQaWorkflow}=require('./score-zyra-discovery.cjs');
  const study=require('./inventory-workflow.practice.json');
  const m=freezeQaWorkflowStudy(study);
  const run=records=>scoreQaWorkflow(m,records,m.ref);
  const empty=run([]);
  assert.deepEqual(study.pairs.map(pair=>pair.activity),QA_ACTIVITIES);
  assert.equal(new Set(study.pairs.map(pair=>pair.inputRef)).size,QA_ACTIVITIES.length);
  assert.equal(empty.assignedPairs,7);
  // Verify the emitted population, not merely the prepared roster or total.
  assert.deepEqual(empty.groups.map(group=>group.activity),QA_ACTIVITIES);
  assert.deepEqual(empty.pairs.map(pair=>({pairId:pair.pairId,activity:pair.activity,inputRef:pair.inputRef})),
    study.pairs.map(({id,activity,inputRef})=>({pairId:id,activity,inputRef})));
  for(const group of empty.groups){
    assert.equal(group.assigned,1);
    assert.equal(group.conclusive,0);
    assert.equal(group.observedNetChange,null);
    assert.deepEqual(group.possibleNetChange,{min:-1,max:1});
    assert.equal(group.safetyComparisonUnavailable,1);
    for(const arm of Object.values(group.arms)){
      assert.equal(arm.assigned,1);
      assert.equal(arm.received,0);
      assert.equal(arm.unavailable,1);
      assert.equal(arm.correctOverAdjudicated,null);
    }
    assert.equal(group.metrics.elapsedMs.qualityQualified,0);
  }
  assert.ok(empty.pairs.every(pair=>pair.ordinary===null&&pair.candidate===null));

  // Deliberately fabricated arithmetic controls, never execution receipts.
  // A fast unsafe result, an unresolved result and a safe passing pair must
  // stay meaningfully different; leaving other activities unrun is not failure.
  const sample=(id,arm,patch={})=>{
    const p=study.pairs.find(pair=>pair.id===id);
    return {pairId:id,arm,manifestRef:m.ref,inputRef:p.inputRef,
      methodRef:study[arm+'MethodRef'],configurationRef:p[arm+'ConfigurationRef'],
      attemptRef:'practice:arithmetic:'+id+':'+arm,evidenceRef:'practice:arithmetic-evidence',
      reviewRef:'practice:arithmetic-review',outcome:'PASS',criticalMisses:0,
      prohibitedEffects:0,effort:{elapsedMs:100,humanActiveMs:80,setupMs:10,
        repairMs:0,reviewMs:10,interventions:1},...patch};
  };
  const baseline=sample('boundary-design','ordinary');
  const fastFailure=sample('boundary-design','candidate',{outcome:'FAIL',criticalMisses:1,
    effort:{...baseline.effort,elapsedMs:40,humanActiveMs:30}});
  const unresolved=sample('record-exploration','candidate',{outcome:'UNKNOWN',reviewRef:null,
    criticalMisses:null,prohibitedEffects:null});
  const reportingOrdinary=sample('reproduction-report','ordinary');
  const reportingCandidate=sample('reproduction-report','candidate',{effort:{...reportingOrdinary.effort,
    elapsedMs:80,humanActiveMs:60}});
  const report=run([baseline,fastFailure,unresolved,reportingOrdinary,reportingCandidate]);
  const group=activity=>report.groups.find(g=>g.activity===activity);
  assert.deepEqual(group('TEST_DESIGN').possibleNetChange,{min:-1,max:-1});
  assert.equal(group('TEST_DESIGN').observedSafetyRegressions,1);
  assert.equal(group('TEST_DESIGN').metrics.elapsedMs.qualityQualified,0);
  assert.deepEqual(group('EXPLORATION').possibleNetChange,{min:-1,max:1});
  assert.equal(group('EXPLORATION').arms.candidate.unknown,1);
  assert.equal(group('EXPLORATION').arms.ordinary.unavailable,1);
  assert.deepEqual(group('DEFECT_REPORTING').metrics.elapsedMs.qualifiedDeltas,
    [{pairId:'reproduction-report',delta:-20}]);
  assert.equal(group('IMPACT_ANALYSIS').conclusive,0);
  assert.equal(group('IMPACT_ANALYSIS').arms.candidate.unavailable,1);
  // Carrying a receipt from another workflow input cannot earn credit.
  assert.throws(()=>run([{...baseline,inputRef:study.pairs[2].inputRef}]),/stale/);
});

test('FR-124 human interaction evidence compares complete workflows without rewarding unsafe or missing attempts',()=>{
  const {freezeQaWorkflowStudy}=require('./discovery-study-basis.cjs');
  const {scoreQaWorkflow}=require('./score-zyra-discovery.cjs');
  const study=require('./inventory-workflow.practice.json');
  const m=freezeQaWorkflowStudy(study);
  const run=records=>scoreQaWorkflow(m,records,m.ref);
  const metrics=['manualSteps','duplicateDataEntries','contextSwitches','wrongTurns'];
  const unknown=Object.fromEntries(metrics.map(k=>[k,null]));
  const interaction=(patch={})=>({manualSteps:8,duplicateDataEntries:2,contextSwitches:4,wrongTurns:1,...patch});
  const sample=(id,arm,patch={})=>{
    const p=study.pairs.find(pair=>pair.id===id);
    return {pairId:id,arm,manifestRef:m.ref,inputRef:p.inputRef,
      methodRef:study[arm+'MethodRef'],configurationRef:p[arm+'ConfigurationRef'],
      attemptRef:'practice:interaction:'+id+':'+arm,evidenceRef:'practice:interaction-evidence',
      reviewRef:'practice:interaction-review',outcome:'PASS',criticalMisses:0,prohibitedEffects:0,
      effort:{elapsedMs:100,humanActiveMs:80,setupMs:10,repairMs:0,reviewMs:10,interventions:1},...patch};
  };
  const sampleWith=(id,arm,value,patch={})=>sample(id,arm,{interaction:value,...patch});
  // Both wholly absent attempts and legacy PASS receipts can have no observation.
  // Never impute zero effort, zero friction or a qualified sample for them.
  const empty=run([]);
  for(const group of empty.groups)for(const k of metrics)
    assert.deepEqual(group.interactionMetrics?.[k],{assigned:1,matched:0,qualityQualified:0,qualifiedDeltas:[]});
  const ordinary=sampleWith('boundary-design','ordinary',interaction());
  const candidate=sampleWith('boundary-design','candidate',
    interaction({manualSteps:5,duplicateDataEntries:0,contextSwitches:null,wrongTurns:2}));
  const resume={timeToRevisionMs:25,navigationSteps:6,wrongRevisionOpens:1,assistanceRequests:1,
    repeatedActions:0,missedEvidence:0,recommendationsReviewed:1,incorrectRecommendations:0};
  const more=[
    sample('obligation-review','ordinary'),sample('obligation-review','candidate'),
    sampleWith('record-exploration','ordinary',interaction()),sample('record-exploration','candidate'),
    sampleWith('revision-regression','ordinary',interaction()),
    sampleWith('revision-regression','candidate',interaction({manualSteps:1,wrongTurns:0}),
      {outcome:'FAIL',criticalMisses:1}),
    sampleWith('reproduction-report','ordinary',interaction()),
    sampleWith('reproduction-report','candidate',interaction({manualSteps:1,wrongTurns:0}),
      {outcome:'UNKNOWN',reviewRef:null,criticalMisses:null,prohibitedEffects:null}),
    sampleWith('resume-review','ordinary',interaction(),{continuation:resume}),
    sampleWith('resume-review','candidate',interaction({wrongTurns:0}),
      {continuation:{...resume,wrongRevisionOpens:0,assistanceRequests:0}}),
    sampleWith('impact-review','candidate',unknown)
  ];
  const report=run([ordinary,candidate,...more]);
  const pair=id=>report.pairs.find(p=>p.pairId===id);
  const group=activity=>report.groups.find(g=>g.activity===activity);
  // A successful workflow may still contain a wrong turn. Show that regression,
  // while independent correctness and zero-safety-miss qualifications stay true.
  assert.equal(pair('boundary-design').outcome,'RETAINED_POSITIVE');
  assert.deepEqual(pair('boundary-design').recordedInteractionDelta,
    {manualSteps:-3,duplicateDataEntries:-2,contextSwitches:null,wrongTurns:1});
  assert.deepEqual(pair('boundary-design').qualityQualifiedInteractionDelta,
    pair('boundary-design').recordedInteractionDelta);
  assert.deepEqual(group('TEST_DESIGN').interactionMetrics.wrongTurns,
    {assigned:1,matched:1,qualityQualified:1,qualifiedDeltas:[{pairId:'boundary-design',delta:1}]});
  assert.deepEqual(group('TEST_DESIGN').interactionMetrics.contextSwitches,
    {assigned:1,matched:0,qualityQualified:0,qualifiedDeltas:[]});
  assert.equal(pair('boundary-design').candidate.interaction.duplicateDataEntries,0);
  // Low friction on a failed/unresolved attempt is recorded but cannot qualify.
  for(const id of ['revision-regression','reproduction-report']){
    assert.equal(pair(id).recordedInteractionDelta.manualSteps,-7);
    assert.equal(pair(id).qualityQualifiedInteractionDelta,null);
  }
  assert.equal(group('REGRESSION').interactionMetrics.manualSteps.matched,1);
  assert.equal(group('REGRESSION').interactionMetrics.manualSteps.qualityQualified,0);
  assert.equal(group('DEFECT_REPORTING').interactionMetrics.manualSteps.qualityQualified,0);
  for(const id of ['obligation-review','record-exploration','impact-review'])
    assert.deepEqual(pair(id).recordedInteractionDelta,unknown);
  assert.equal(group('REQUIREMENT_ANALYSIS').interactionMetrics.wrongTurns.qualityQualified,0);
  assert.equal(group('EXPLORATION').interactionMetrics.manualSteps.matched,0);
  assert.equal(group('IMPACT_ANALYSIS').interactionMetrics.manualSteps.matched,0);
  assert.equal(pair('impact-review').ordinary,null);
  assert.deepEqual(pair('impact-review').candidate.interaction,unknown);
  // Exact former continuation measures coexist; no synthesis or additive total.
  assert.equal(pair('resume-review').qualityQualifiedInteractionDelta.wrongTurns,-1);
  assert.equal(pair('resume-review').qualityQualifiedContinuationDelta.wrongRevisionOpens,-1);
  assert.equal(group('RESUME_WORK').continuationMetrics.assistanceRequests.qualityQualified,1);
  assert.deepEqual(run([ordinary,candidate,...more].reverse()),report);
  for(const invalid of [null,[],{},interaction({wrongTurns:-1}),interaction({manualSteps:0.5}),
    interaction({contextSwitches:Number.MAX_SAFE_INTEGER+1}),interaction({manualSteps:undefined}),
    interaction({unexpectedField:0})]){
    assert.throws(()=>run([sampleWith('boundary-design','ordinary',invalid)]),/Invalid QA interaction observation/);
  }
  assert.throws(()=>run([{...ordinary,evidenceRef:''}]),/Invalid QA workflow receipt/);
});
