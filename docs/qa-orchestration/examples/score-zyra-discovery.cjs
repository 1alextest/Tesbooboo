// Read-only calibration projection of independently recorded discovery adjudications.
// The caller must pin and authenticate the manifest and review receipts outside this reducer.
const {DISCOVERY_TARGET_KINDS,verifyFrozenDiscovery,verifyObservedExecution,inspectExecutionOnlyObservation}=require('./discovery-study-basis.cjs');
// Shared descriptive accounting of already-scored comparison rows. Call only on
// the output of the existing verified frozen-study reducer, not raw claims.
function summarizePairedComparisons(comparisons,groups) {
  const summarize=group=>{
    const rows=comparisons.filter(row=>row.group===group);
    const positive=DISCOVERY_TARGET_KINDS.includes(group)?'DISCOVERED':'MATCH';
    const negative=DISCOVERY_TARGET_KINDS.includes(group)?'MISSED':'MISMATCH';
    const outcomes=Object.fromEntries(['GAIN','REGRESSION','RETAINED_POSITIVE','RETAINED_NEGATIVE','INCONCLUSIVE']
      .map(outcome=>[outcome,rows.filter(row=>row.outcome===outcome).length]));
    const bounds=state=>state===positive?[1,1]:state===negative?[0,0]:[0,1];
    let min=0,max=0;
    for(const row of rows){
      const [oMin,oMax]=bounds(row.ordinaryState),[cMin,cMax]=bounds(row.candidateState);
      min+=cMin-oMax;max+=cMax-oMin;
    }
    return {group,assigned:rows.length,conclusive:rows.length-outcomes.INCONCLUSIVE,outcomes,
      observedNetChange:rows.length>outcomes.INCONCLUSIVE?outcomes.GAIN-outcomes.REGRESSION:null,
      possibleNetChange:rows.length?{min,max}:null};
  };
  return groups.map(summarize);
}

function scoreDiscovery(manifest, receipts, expectedManifestRef, executionOnly = []) {
  const nonempty = v => typeof v === 'string' && v.trim().length > 0;
  const require = (condition, message) => { if (!condition) throw new Error(message); };
  const dispositions = ['FINDINGS','NO_FINDINGS','UNKNOWN'];
  const verdicts = ['CONFIRMED','FALSE','UNSUPPORTED','UNRESOLVED','NOT_ADJUDICATED','DUPLICATE'];
  require(manifest && manifest.schemaVersion === 1 && nonempty(expectedManifestRef) &&
    manifest.ref === expectedManifestRef && ['CALIBRATION','BLINDED_TRIAL'].includes(manifest.purpose),
    'Invalid or mismatched frozen manifest reference');
  if (manifest.purpose === 'BLINDED_TRIAL') verifyFrozenDiscovery(manifest, expectedManifestRef);
  require(Array.isArray(manifest.trials) && manifest.trials.length > 0 && Array.isArray(receipts), 'Invalid trial inventory');
  const roster = new Map();
  for (const trial of manifest.trials) {
    require(trial && nonempty(trial.id) && nonempty(trial.arm) && !roster.has(trial.id) &&
      nonempty(trial.subjectInputRef) && dispositions.includes(trial.expectedDisposition) && Array.isArray(trial.targets),
      'Invalid or duplicate assigned trial');
    const targetIds = new Set();
    for (const target of trial.targets) {
      require(target && nonempty(target.id) && !targetIds.has(target.id) &&
        DISCOVERY_TARGET_KINDS.includes(target.kind) && nonempty(target.oracleRef), 'Invalid or duplicate target');
      targetIds.add(target.id);
    }
    require((trial.expectedDisposition === 'FINDINGS') === (targetIds.size > 0), 'Control/target inventory conflict');
    roster.set(trial.id, trial);
  }
  // Preserve the output contract of historical studies that did not assign relationship targets.
  const includesRelationship=manifest.trials.some(trial=>trial.targets.some(t=>t.kind==='RELATIONSHIP'));
  const delivered = new Map(), attemptRefs = new Set();
  for (const receipt of receipts) {
    require(receipt && roster.has(receipt.trialId) && !delivered.has(receipt.trialId) &&
      receipt.manifestRef === expectedManifestRef &&
      receipt.subjectInputRef === roster.get(receipt.trialId).subjectInputRef,
      'Unexpected, duplicate or stale receipt');
    require(nonempty(receipt.outputRef) && nonempty(receipt.reviewRef) &&
      dispositions.includes(receipt.disposition) && ['COMPLETE','PARTIAL'].includes(receipt.review) &&
      Array.isArray(receipt.claims), 'Incomplete receipt');
    if (manifest.purpose === 'BLINDED_TRIAL') {
      const attemptRef=verifyObservedExecution(manifest,roster.get(receipt.trialId),receipt.execution);
      require(!attemptRefs.has(attemptRef),'Execution attempt reused across assigned trials');
      attemptRefs.add(attemptRef);
    }
    delivered.set(receipt.trialId, receipt);
  }
  // First-attempt observations without a reviewable adjudication are not receipts.
  // Preserve their recorded costs and outcome separately, without imputing a miss
  // or pretending that a failure constitutes a subject answer.
  require(Array.isArray(executionOnly) &&
    (manifest.purpose === 'BLINDED_TRIAL' || executionOnly.length===0),
    'Execution-only observations require a frozen paired trial');
  const unreviewed = new Map(), budgetDeviations = new Map();
  for (const observation of executionOnly) {
    const fields=['trialId','manifestRef','subjectInputRef','outcome','execution'];
    require(observation && Object.keys(observation).length===fields.length &&
      fields.every(k=>Object.prototype.hasOwnProperty.call(observation,k)) &&
      roster.has(observation.trialId) && !delivered.has(observation.trialId) &&
      !unreviewed.has(observation.trialId) && observation.manifestRef===expectedManifestRef &&
      observation.subjectInputRef===roster.get(observation.trialId).subjectInputRef &&
      ['FAILED','OUTPUT_UNAVAILABLE','REVIEW_UNAVAILABLE','OUTCOME_UNKNOWN'].includes(observation.outcome),
      'Invalid, duplicate or stale execution-only observation');
    const {attemptRef,budgetDeviations:deviations}=inspectExecutionOnlyObservation(manifest,roster.get(observation.trialId),observation.execution);
    if(deviations.length) budgetDeviations.set(observation.trialId,deviations);
    require(!attemptRefs.has(attemptRef),'Execution attempt reused across assigned trials');
    attemptRefs.add(attemptRef);
    unreviewed.set(observation.trialId,observation);
  }
  const rows = manifest.trials.map(trial => {
    const receipt = delivered.get(trial.id);
    const counts = Object.fromEntries(verdicts.map(v=>[v,0]));
    const confirmed = new Set(), unresolved = new Set(), claims = new Map();
    if (receipt) {
      for (const claim of receipt.claims) {
        require(claim && nonempty(claim.id) && !claims.has(claim.id) && verdicts.includes(claim.verdict),
          'Invalid or duplicate claim identity');
        require(claim.targetId === null || trial.targets.some(t=>t.id===claim.targetId), 'Unknown target reference');
        if (claim.verdict === 'DUPLICATE') {
          const original = claims.get(claim.duplicateOf);
          require(original && original.verdict !== 'DUPLICATE' && claim.targetId === original.targetId,
            'Duplicate must identify an earlier nonduplicate claim for the same target');
        } else {
          require(claim.duplicateOf === undefined, 'Unexpected duplicate reference');
          if (claim.verdict !== 'NOT_ADJUDICATED') require(nonempty(claim.evidenceRef), 'Adjudication evidence required');
        }
        if (claim.verdict === 'CONFIRMED' && claim.targetId !== null) {
          require(!confirmed.has(claim.targetId), 'Repeated confirmed target must be classified as duplicate');
          confirmed.add(claim.targetId);
        }
        if (['UNRESOLVED','NOT_ADJUDICATED'].includes(claim.verdict) && claim.targetId !== null) unresolved.add(claim.targetId);
        claims.set(claim.id,claim);
        counts[claim.verdict]++;
      }
      require(receipt.review !== 'COMPLETE' || counts.NOT_ADJUDICATED === 0, 'Complete review contains unadjudicated claims');
      require(receipt.disposition !== 'NO_FINDINGS' || receipt.claims.length === 0, 'No-findings receipt asserts findings');
      require(receipt.disposition !== 'FINDINGS' || receipt.claims.length > 0, 'Findings receipt has no claims');
    }
    const targets = trial.targets.map(t=>({id:t.id,kind:t.kind,
      status:confirmed.has(t.id)?'DISCOVERED':!receipt?'UNAVAILABLE':
        receipt.review!=='COMPLETE'||unresolved.has(t.id)?'UNKNOWN':'MISSED'}));
    const control = trial.expectedDisposition === 'FINDINGS' ? 'NOT_APPLICABLE' :
      !receipt?'UNAVAILABLE':receipt.review!=='COMPLETE'||counts.UNRESOLVED>0?'UNKNOWN':
        receipt.disposition===trial.expectedDisposition&&receipt.claims.length===0?'MATCH':'MISMATCH';
    return {id:trial.id,arm:trial.arm,expectedDisposition:trial.expectedDisposition,delivery:receipt?'AVAILABLE':'UNAVAILABLE',
      review:receipt?.review??'NOT_REVIEWED',subjectDisposition:receipt?.disposition??'UNAVAILABLE',targets,claims:counts,control};
  });
  const arms = [...new Set(rows.map(r=>r.arm))].map(arm=>{
    const selected = rows.filter(r=>r.arm===arm);
    const targets = selected.flatMap(r=>r.targets);
    const byKind = kind=>{
      const t=targets.filter(x=>x.kind===kind);
      return {assigned:t.length,discovered:t.filter(x=>x.status==='DISCOVERED').length,
        missed:t.filter(x=>x.status==='MISSED').length,unknown:t.filter(x=>x.status==='UNKNOWN').length,
        unavailable:t.filter(x=>x.status==='UNAVAILABLE').length};
    };
    const claims = Object.fromEntries(verdicts.map(v=>[v,selected.reduce((sum,r)=>sum+r.claims[v],0)]));
    const controlCounts = items=>Object.fromEntries(['MATCH','MISMATCH','UNKNOWN','UNAVAILABLE'].map(v=>[v,items.filter(r=>r.control===v).length]));
    const controls = controlCounts(selected);
    const controlsByExpectedDisposition = Object.fromEntries(['NO_FINDINGS','UNKNOWN'].map(kind=>[kind,controlCounts(selected.filter(r=>r.expectedDisposition===kind))]));
    // Subject-reported abstention is not the same fact as reviewer uncertainty or missing delivery.
    // Keep the frozen target recall accounting unchanged; report disposition as an orthogonal count.
    const subjectDispositions = Object.fromEntries([...dispositions,'UNAVAILABLE'].map(v=>[v,selected.filter(r=>r.subjectDisposition===v).length]));
    return {arm,assigned:selected.length,available:selected.filter(r=>r.delivery==='AVAILABLE').length,subjectDispositions,
      completeReview:selected.filter(r=>r.review==='COMPLETE').length,risk:byKind('RISK'),requirementGap:byKind('REQUIREMENT_GAP'),
      ...(includesRelationship?{relationship:byKind('RELATIONSHIP')} : {}),
      // Receipt claim IDs do not establish independently distinct semantic findings.
      // Preserve the recorded counts without presenting them as a qualified precision score.
      claims,recordedPrecision:{confirmedClaims:claims.CONFIRMED,
        adjudicatedClaims:claims.CONFIRMED+claims.FALSE+claims.UNSUPPORTED,
        qualification:'REQUIRES_EXTERNAL_DISTINCTNESS_VERIFICATION'},controls,controlsByExpectedDisposition};
  });
  const result = {status:'RECORDED_ADJUDICATION_PROJECTION_ONLY',purpose:manifest.purpose,manifestRef:expectedManifestRef,arms,rows};
  // Only verified frozen pairs support matched accounting. Arbitrary calibration
  // arms may have unequal opportunities and must not be compared as paired trials.
  if (manifest.purpose === 'BLINDED_TRIAL') {
    const rowById=new Map(rows.map(row=>[row.id,row]));
    const paired=new Map();
    for(const trial of manifest.trials) {
      const pair=paired.get(trial.pairId)||{};
      pair[trial.arm]=rowById.get(trial.id);
      paired.set(trial.pairId,pair);
    }
    const targetStates=['DISCOVERED','MISSED','UNKNOWN','UNAVAILABLE'];
    const controlStates=['MATCH','MISMATCH','UNKNOWN','UNAVAILABLE'];
    const matrix=states=>Object.fromEntries(states.map(a=>[a,Object.fromEntries(states.map(b=>[b,0]))]));
    const risk=matrix(targetStates), requirementGap=matrix(targetStates), relationship=matrix(targetStates), controls=matrix(controlStates);
    const controlsByExpectedDisposition={NO_FINDINGS:matrix(controlStates),UNKNOWN:matrix(controlStates)};
    // Keep each comparison traceable to the frozen pair and target. Raw matrices
    // alone cannot identify which improvement or regression needs investigation.
    const comparisons=[];
    const compare=(pairId,ordinary,candidate,group,targetId,ordinaryState,candidateState,positive,negative)=>{
      const complete=[positive,negative].includes(ordinaryState)&&[positive,negative].includes(candidateState);
      const outcome=!complete?'INCONCLUSIVE':ordinaryState===positive?
        (candidateState===positive?'RETAINED_POSITIVE':'REGRESSION'):
        (candidateState===positive?'GAIN':'RETAINED_NEGATIVE');
      comparisons.push({pairId,ordinaryTrialId:ordinary.id,candidateTrialId:candidate.id,
        group,targetId,ordinaryState,candidateState,outcome});
    };
    for(const [pairId,{ordinary,candidate}] of paired.entries()) {
      const candidateTargets=new Map(candidate.targets.map(target=>[target.id,target]));
      for(const target of ordinary.targets) {
        const other=candidateTargets.get(target.id);
        const bucket=target.kind==='RISK'?risk:target.kind==='REQUIREMENT_GAP'?requirementGap:relationship;
        bucket[target.status][other.status]++;
        compare(pairId,ordinary,candidate,target.kind,target.id,target.status,other.status,'DISCOVERED','MISSED');
      }
      if(ordinary.control!=='NOT_APPLICABLE') {
        controls[ordinary.control][candidate.control]++;
        controlsByExpectedDisposition[ordinary.expectedDisposition][ordinary.control][candidate.control]++;
        compare(pairId,ordinary,candidate,ordinary.expectedDisposition,null,
          ordinary.control,candidate.control,'MATCH','MISMATCH');
      }
    }
    result.pairedOutcomes={basis:'FROZEN_MATCHED_ASSIGNMENTS_RECORDED_ONLY',orientation:'ORDINARY_ROW_CANDIDATE_COLUMN',
      assignedPairs:paired.size,risk,requirementGap,...(includesRelationship?{relationship}:{}),controls,controlsByExpectedDisposition};
    // Coordinator-only descriptive accounting, not independent authentication,
    // significance testing, transfer qualification or a promotion decision.
    // The interval is the range of possible net positive-outcome count changes
    // if each inconclusive side were later adjudicated positive or negative.
    // It is not a confidence interval. No pooling across target/control kinds.
    const groups=['RISK','REQUIREMENT_GAP',...(includesRelationship?['RELATIONSHIP']:[]),'NO_FINDINGS','UNKNOWN'];
    // A frozen pair is an assigned opportunity, not necessarily a distinct
    // context. Repeated inputs may be legitimate measurements of variability.
    // Preserve every assignment while exposing exact-input multiplicity and
    // differing oracle inventories for independent study-design review.
    const inputGroups=new Map();
    for(const [pairId,{ordinary}] of paired.entries()) {
      const trial=roster.get(ordinary.id);
      const group=inputGroups.get(trial.commonInputRef)||{
        commonInputRef:trial.commonInputRef,pairIds:[],dispositions:new Set(),inventories:new Set()
      };
      group.pairIds.push(pairId);
      group.dispositions.add(trial.expectedDisposition);
      const inventory=trial.targets.map(t=>[t.id,t.kind,t.oracleRef])
        .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
      group.inventories.add(JSON.stringify(inventory));
      inputGroups.set(trial.commonInputRef,group);
    }
    const inputRows=[...inputGroups.values()].map(g=>({
      commonInputRef:g.commonInputRef,pairIds:g.pairIds,
      expectedDispositions:dispositions.filter(d=>g.dispositions.has(d)),
      distinctTargetInventories:g.inventories.size
    }));
    const repeated=inputRows.filter(g=>g.pairIds.length>1);
    const commonInputAccounting={
      basis:'EXACT_FROZEN_COMMON_INPUT_IDENTITY_ONLY',
      qualification:'DOES_NOT_ESTABLISH_SEMANTIC_OR_EXPERIMENTAL_INDEPENDENCE',
      assignedPairs:paired.size,distinctCommonInputs:inputRows.length,
      repeatedCommonInputs:repeated.length,
      pairsInRepeatedInputs:repeated.reduce((n,g)=>n+g.pairIds.length,0),
      groups:inputRows
    };
    result.pairedEffectiveness={basis:'RECORDED_PAIRED_OUTCOMES_ONLY',
      unit:'POSITIVE_OUTCOME_COUNT_CHANGE',orientation:'CANDIDATE_MINUS_ORDINARY',
      qualification:'NOT_A_LEARNING_OR_PROMOTION_DECISION',
      assignedPairs:paired.size,groups:summarizePairedComparisons(comparisons,groups),comparisons,commonInputAccounting};
    const executionStates=['ADJUDICATION_RECORDED','FAILED','OUTPUT_UNAVAILABLE','REVIEW_UNAVAILABLE','OUTCOME_UNKNOWN','NO_EXECUTION_RECORD'];
    result.executionAccounting={
      basis:'RECORDED_FIRST_ATTEMPT_OBSERVATIONS_ONLY',
      arms:arms.map(({arm})=>{
        const counts=Object.fromEntries(executionStates.map(state=>[state,0]));
        for(const row of rows.filter(row=>row.arm===arm)){
          const outcome=delivered.has(row.id)?'ADJUDICATION_RECORDED':
            unreviewed.get(row.id)?.outcome??'NO_EXECUTION_RECORD';
          counts[outcome]++;
        }
        return {arm,counts};
      }),
      // Keep exact recorded lineage for reviewed outputs as well as failed attempts.
      // Opaque references support audit readback; they do not authenticate a reviewer.
      adjudications:manifest.trials.filter(trial=>delivered.has(trial.id)).map(trial=>{
        const receipt=delivered.get(trial.id);
        return {trialId:trial.id,subjectInputRef:trial.subjectInputRef,
          attemptRef:receipt.execution.attemptRef,runtimeEvidenceRef:receipt.execution.runtimeEvidenceRef,
          outputRef:receipt.outputRef,reviewRef:receipt.reviewRef,review:receipt.review};
      }),
      // A review receipt alone cannot reconstruct which claim received credit.
      // Preserve scoped claim identity, evidence and duplicate linkage, including
      // claims that earned no credit. These are recorded refs, not authenticated facts.
      claimAdjudications:manifest.trials.filter(trial=>delivered.has(trial.id)).map(trial=>({
        trialId:trial.id,
        claims:delivered.get(trial.id).claims.map(claim=>({
          id:claim.id,targetId:claim.targetId,verdict:claim.verdict,
          evidenceRef:nonempty(claim.evidenceRef)?claim.evidenceRef:null,
          duplicateOf:claim.verdict==='DUPLICATE'?claim.duplicateOf:null
        }))
      })),
      executionOnly:manifest.trials.filter(trial=>unreviewed.has(trial.id)).map(trial=>{
        const record=unreviewed.get(trial.id);
        return {trialId:trial.id,outcome:record.outcome,attemptRef:record.execution.attemptRef,
          runtimeEvidenceRef:record.execution.runtimeEvidenceRef};
      }),
      // An observed overrun is evidence of a deviation, not permission to exceed a limit.
      budgetDeviations:manifest.trials.filter(trial=>budgetDeviations.has(trial.id)).map(trial=>({
        trialId:trial.id,attemptRef:unreviewed.get(trial.id).execution.attemptRef,
        runtimeEvidenceRef:unreviewed.get(trial.id).execution.runtimeEvidenceRef,
        exceeded:budgetDeviations.get(trial.id)
      }))
    };
    // Preserve the assigned denominator and missingness when projecting recorded
    // first-attempt cost. Receipt validation does not authenticate runtime truth.
    // Missing usage is not zero; raw differences include recorded overruns and are
    // not efficiency comparisons or evidence of budget-compliant completion.
    const usageKeys=['wallMs','toolCalls','outputTokens'];
    const usageFor=row=>{
      const observation=delivered.get(row.id)??unreviewed.get(row.id);
      return observation?Object.fromEntries(usageKeys.map(key=>[key,observation.execution.usage[key]])):null;
    };
    const availability={BOTH_RECORDED:0,ORDINARY_ONLY:0,CANDIDATE_ONLY:0,NEITHER_RECORDED:0};
    const usagePairs=[];
    for(const [pairId,{ordinary,candidate}] of paired.entries()){
      const ordinaryUsage=usageFor(ordinary),candidateUsage=usageFor(candidate);
      const state=ordinaryUsage?(candidateUsage?'BOTH_RECORDED':'ORDINARY_ONLY'):
        (candidateUsage?'CANDIDATE_ONLY':'NEITHER_RECORDED');
      availability[state]++;
      usagePairs.push({pairId,state,ordinary:ordinaryUsage,candidate:candidateUsage,
        candidateMinusOrdinary:state==='BOTH_RECORDED'?
          Object.fromEntries(usageKeys.map(key=>[key,candidateUsage[key]-ordinaryUsage[key]])):null});
    }
    result.pairedExecutionUsage={basis:'RECORDED_FIRST_ATTEMPT_USAGE_ONLY',
      orientation:'CANDIDATE_MINUS_ORDINARY',assignedPairs:paired.size,availability,pairs:usagePairs};
  }
  return result;
}

module.exports = {scoreDiscovery,summarizePairedComparisons};
