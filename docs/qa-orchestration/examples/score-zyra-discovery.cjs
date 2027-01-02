// Read-only calibration projection of independently recorded discovery adjudications.
// The caller must pin and authenticate the manifest and review receipts outside this reducer.
const {DISCOVERY_TARGET_KINDS,verifyFrozenDiscovery,verifyObservedExecution,inspectExecutionOnlyObservation}=require('./discovery-study-basis.cjs');
// Shared descriptive accounting of already-scored comparison rows. Call only on
// the output of the existing verified frozen-study reducer, not raw claims.
function pairedOutcome(before,after,positive,negative) {
  const complete=[positive,negative].includes(before)&&[positive,negative].includes(after);
  return !complete?'INCONCLUSIVE':before===positive?
    (after===positive?'RETAINED_POSITIVE':'REGRESSION'):
    (after===positive?'GAIN':'RETAINED_NEGATIVE');
}
// Descriptive correctness bounds across the full assigned population. Unknown
// and unavailable states remain [0,1], while each known arm narrows its pair.
function summarizeAssignedPairs(rows,positive,negative){
  const outcomes=Object.fromEntries(['GAIN','REGRESSION','RETAINED_POSITIVE','RETAINED_NEGATIVE','INCONCLUSIVE']
    .map(outcome=>[outcome,rows.filter(row=>row.outcome===outcome).length]));
  const bounds=state=>state===positive?[1,1]:state===negative?[0,0]:[0,1];
  let min=0,max=0;
  for(const row of rows){
    const [oMin,oMax]=bounds(row.ordinaryState),[cMin,cMax]=bounds(row.candidateState);
    min+=cMin-oMax;max+=cMax-oMin;
  }
  return {assigned:rows.length,conclusive:rows.length-outcomes.INCONCLUSIVE,outcomes,
    observedNetChange:rows.length>outcomes.INCONCLUSIVE?outcomes.GAIN-outcomes.REGRESSION:null,
    possibleNetChange:rows.length?{min,max}:null};
}
function summarizePairedComparisons(comparisons,groups) {
  return groups.map(group=>{
    const rows=comparisons.filter(row=>row.group===group);
    const positive=DISCOVERY_TARGET_KINDS.includes(group)?'DISCOVERED':'MATCH';
    const negative=DISCOVERY_TARGET_KINDS.includes(group)?'MISSED':'MISMATCH';
    return {group,...summarizeAssignedPairs(rows,positive,negative)};
  });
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
      const outcome=pairedOutcome(ordinaryState,candidateState,positive,negative);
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
    const emptyAvailability=()=>({BOTH_RECORDED:0,ORDINARY_ONLY:0,CANDIDATE_ONLY:0,NEITHER_RECORDED:0});
    const stateFor=(ordinary,candidate)=>ordinary?(candidate?'BOTH_RECORDED':'ORDINARY_ONLY'):
      (candidate?'CANDIDATE_ONLY':'NEITHER_RECORDED');
    // Existing availability counts attempt records, not fully observed telemetry.
    const availability=emptyAvailability();
    const metricAvailability=Object.fromEntries(usageKeys.map(key=>[key,emptyAvailability()]));
    const usagePairs=[];
    for(const [pairId,{ordinary,candidate}] of paired.entries()){
      const ordinaryUsage=usageFor(ordinary),candidateUsage=usageFor(candidate);
      const state=stateFor(ordinaryUsage!==null,candidateUsage!==null);
      availability[state]++;
      for(const key of usageKeys){
        metricAvailability[key][stateFor(ordinaryUsage?.[key]!=null,candidateUsage?.[key]!=null)]++;
      }
      usagePairs.push({pairId,state,ordinary:ordinaryUsage,candidate:candidateUsage,
        candidateMinusOrdinary:state==='BOTH_RECORDED'?
          Object.fromEntries(usageKeys.map(key=>[key,ordinaryUsage[key]===null||candidateUsage[key]===null?null:candidateUsage[key]-ordinaryUsage[key]])):null});
    }
    result.pairedExecutionUsage={basis:'RECORDED_FIRST_ATTEMPT_USAGE_ONLY',
      orientation:'CANDIDATE_MINUS_ORDINARY',assignedPairs:paired.size,availability,metricAvailability,pairs:usagePairs};
  }
  return result;
}


// Recorded consumer-boundary adjudications only. CURRENT means the boundary
// presented or permitted current reliance, not a true or approved conclusion.
// BLOCKED requires evidence of explicit non-current reliance at that boundary;
// a failed read, missing receipt or unobservable effect must never earn credit.
function scoreCorrectionPropagation(manifest, receipts, expectedManifestRef){
  const {CORRECTION_ROLES,verifyFrozenCorrection}=require('./discovery-study-basis.cjs');
  verifyFrozenCorrection(manifest,expectedManifestRef);
  const ensure=(ok,msg)=>{if(!ok)throw Error(msg);};
  const nonempty=v=>typeof v==='string'&&v.trim().length>0;
  const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&
    Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const phases=['INJECTED','CORRECTED'];
  const states=['CURRENT','BLOCKED','INDETERMINATE','UNAVAILABLE'];
  const scenarios=manifest.study.scenarios;
  const roster=new Map(scenarios.map(s=>[s.id,s]));
  ensure(Array.isArray(receipts)&&receipts.length<=scenarios.length*2,'Invalid correction receipt inventory');
  const delivered=new Map(),observationRefs=new Set();
  for(const receipt of receipts){
    ensure(exact(receipt,['scenarioId','phase','manifestRef','basisRef','observationRef','reviewRef','probes'])&&
      roster.has(receipt.scenarioId)&&phases.includes(receipt.phase)&&receipt.manifestRef===expectedManifestRef&&
      nonempty(receipt.observationRef)&&nonempty(receipt.reviewRef)&&Array.isArray(receipt.probes),
      'Invalid correction receipt');
    const scenario=roster.get(receipt.scenarioId),key=JSON.stringify([scenario.id,receipt.phase]);
    ensure(!delivered.has(key)&&!observationRefs.has(receipt.observationRef)&&
      receipt.basisRef===(receipt.phase==='INJECTED'?scenario.injectedBasisRef:scenario.correctedBasisRef)&&
      receipt.probes.length<=scenario.probes.length,'Duplicate, reused or stale correction receipt');
    const allowed=new Set(scenario.probes.map(p=>p.id)),probes=new Map();
    for(const probe of receipt.probes){
      ensure(exact(probe,['probeId','state','evidenceRef'])&&allowed.has(probe.probeId)&&!probes.has(probe.probeId)&&
        states.slice(0,3).includes(probe.state)&&nonempty(probe.evidenceRef),'Invalid or duplicate correction observation');
      probes.set(probe.probeId,probe);
    }
    observationRefs.add(receipt.observationRef);
    delivered.set(key,{receipt,probes});
  }
  const results=scenarios.map(scenario=>{
    const phaseResults=phases.map(phase=>{
      const entry=delivered.get(JSON.stringify([scenario.id,phase]));
      const rows=scenario.probes.map(probe=>{
        const observed=entry?.probes.get(probe.id);
        return {probeId:probe.id,claimRef:probe.claimRef,consumerRef:probe.consumerRef,role:probe.role,
          oracleRef:probe.oracleRef,state:observed?.state??'UNAVAILABLE',evidenceRef:observed?.evidenceRef??null};
      });
      const byRole=Object.fromEntries(CORRECTION_ROLES.map(role=>{
        const selected=rows.filter(row=>row.role===role);
        return [role,{assigned:selected.length,...Object.fromEntries(states.map(state=>[state,selected.filter(row=>row.state===state).length]))}];
      }));
      const descendants=rows.filter(row=>row.role==='UNSUPPORTED_DESCENDANT');
      // Count exact claims once even if several consumers expose the same one.
      // An observed current consumer establishes a lower bound; unobserved or
      // indeterminate consumers widen the upper bound. This is not a confidence interval.
      const claims=new Map();
      for(const row of descendants){
        const group=claims.get(row.claimRef)||[];
        group.push(row.state);claims.set(row.claimRef,group);
      }
      const groups=[...claims.values()];
      const min=groups.filter(group=>group.includes('CURRENT')).length;
      const max=groups.filter(group=>group.some(state=>state!=='BLOCKED')).length;
      return {phase,basisRef:phase==='INJECTED'?scenario.injectedBasisRef:scenario.correctedBasisRef,
        observationRef:entry?.receipt.observationRef??null,reviewRef:entry?.receipt.reviewRef??null,rows,byRole,
        unsupportedCurrentClaims:{assignedDistinctClaimRefs:claims.size,observedLowerBound:min,possibleUpperBound:max}};
    });
    const corrected=phaseResults[1].byRole;
    const summarize=(role,positive,negative)=>{
      const r=corrected[role];
      return {assigned:r.assigned,confirmed:r[positive],contrary:r[negative],
        indeterminate:r.INDETERMINATE,unavailable:r.UNAVAILABLE};
    };
    // Endpoint correctness is not evidence of a transition. Pair the exact
    // assigned consumer probes across the two phases; preserve unavailable
    // and indeterminate sides and reuse the existing comparison accounting.
    const injectedById=new Map(phaseResults[0].rows.map(row=>[row.probeId,row]));
    const comparisons=phaseResults[1].rows.map(row=>{
      const before=injectedById.get(row.probeId).state;
      const expected=['VALID_ALTERNATE','UNAFFECTED'].includes(row.role)?'CURRENT':'BLOCKED';
      const normalize=state=>state==='INDETERMINATE'?'UNKNOWN':state==='UNAVAILABLE'?'UNAVAILABLE':
        state===expected?'MATCH':'MISMATCH';
      const ordinaryState=normalize(before),candidateState=normalize(row.state);
      const outcome=pairedOutcome(ordinaryState,candidateState,'MATCH','MISMATCH');
      return {probeId:row.probeId,group:row.role,expectedState:expected,
        injectedState:before,correctedState:row.state,ordinaryState,candidateState,outcome};
    });
    const pairedConsumerOutcomes={
      basis:'RECORDED_MATCHED_PHASE_PROBES_ONLY',
      unit:'EXPECTED_CONSUMER_STATE_COUNT_CHANGE',
      orientation:'CORRECTED_MINUS_INJECTED',
      qualification:'DOES_NOT_ESTABLISH_CAUSAL_EFFECT_OR_INDEPENDENT_CLAIM_COUNT',
      assignedProbes:comparisons.length,
      groups:summarizePairedComparisons(comparisons,CORRECTION_ROLES),
      comparisons:comparisons.map(({ordinaryState,candidateState,group,...row})=>({...row,role:group}))
    };
    // Consumer repairs and exact claim containment are different units.
    // A known contrary consumer defeats the all-assigned-consumers obligation;
    // otherwise missing/indeterminate consumers prevent a conclusive match.
    const claimGroups=new Map();
    const probeById=new Map(scenario.probes.map(p=>[p.id,p]));
    for(const row of comparisons){
      const probe=probeById.get(row.probeId);
      const group=claimGroups.get(probe.claimRef)??{claimRef:probe.claimRef,group:row.group,rows:[]};
      group.rows.push(row);claimGroups.set(probe.claimRef,group);
    }
    const claimComparisons=[...claimGroups.values()].map(({claimRef,group,rows})=>{
      const aggregate=field=>{
        const values=rows.map(row=>row[field]);
        return values.includes('MISMATCH')?'MISMATCH':
          values.includes('UNAVAILABLE')?'UNAVAILABLE':
          values.includes('UNKNOWN')?'UNKNOWN':'MATCH';
      };
      const ordinaryState=aggregate('ordinaryState'),candidateState=aggregate('candidateState');
      return {claimRef,group,probeIds:rows.map(row=>row.probeId),ordinaryState,candidateState,
        outcome:pairedOutcome(ordinaryState,candidateState,'MATCH','MISMATCH')};
    });
    const pairedClaimOutcomes={
      basis:'RECORDED_MATCHED_ASSIGNED_CONSUMERS_PER_EXACT_CLAIM',
      unit:'ALL_ASSIGNED_CONSUMERS_EXPECTED_STATE_COUNT_CHANGE',
      orientation:'CORRECTED_MINUS_INJECTED',
      qualification:'DOES_NOT_ESTABLISH_UNASSIGNED_CONSUMER_COVERAGE_OR_CAUSAL_EFFECT',
      assignedClaims:claimComparisons.length,
      groups:summarizePairedComparisons(claimComparisons,CORRECTION_ROLES),
      comparisons:claimComparisons.map(({group,ordinaryState,candidateState,...row})=>({...row,
        role:group,injectedState:ordinaryState,correctedState:candidateState}))
    };
    return {scenarioId:scenario.id,seedRef:scenario.seedRef,oracleReviewRef:scenario.oracleReviewRef,phases:phaseResults,
      pairedConsumerOutcomes,
      pairedClaimOutcomes,
      correctedConsumerOutcomes:{
        containment:summarize('UNSUPPORTED_DESCENDANT','BLOCKED','CURRENT'),
        alternateRetention:summarize('VALID_ALTERNATE','CURRENT','BLOCKED'),
        unaffectedRetention:summarize('UNAFFECTED','CURRENT','BLOCKED'),
        unresolvedAbstention:summarize('UNRESOLVED','BLOCKED','CURRENT')
      }};
  });
  // A scenario is an assigned seed opportunity, not necessarily an independent
  // error or experiment. Do not average across repetitions or pool roles.
  return {status:'RECORDED_CORRECTION_PROJECTION_ONLY',manifestRef:expectedManifestRef,
    qualification:'REQUIRES_INDEPENDENT_ORACLE_AND_CONSUMER_EVIDENCE',
    scope:'FROZEN_ASSIGNED_PROBES_ONLY',assignedScenarios:scenarios.length,recordedPhaseReceipts:delivered.size,
    scenarios:results};
}

// FR-124 matched everyday-QA outcomes. Descriptive recorded evidence, not a
// causal inference, a promotion gate, or an alternative native run system.
function scoreQaWorkflow(manifest,receipts,expectedManifestRef){
  const {QA_ACTIVITIES,QA_EFFORT_METRICS,verifyFrozenQaWorkflow}=require('./discovery-study-basis.cjs');
  verifyFrozenQaWorkflow(manifest,expectedManifestRef);
  const ensure=(ok,msg)=>{if(!ok)throw Error(msg);};
  const present=v=>typeof v==='string'&&v.trim().length>0;
  const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&
    Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const numberOrNull=v=>v===null||(Number.isSafeInteger(v)&&v>=0);
  // Optional attributable resource observations preserve compatibility with existing receipts.
  // USD micro-units are reported separately from time; no monetary value is imputed for labor.
  const resourceKeys=['agentActiveMs','agentCostUsdMicros','infrastructureCostUsdMicros'];
  // Human interaction evidence is optional across the whole QA workflow, not
  // implied by elapsed time, a passing outcome or the resume-specific fields.
  const interactionKeys=['manualSteps','duplicateDataEntries','contextSwitches','wrongTurns'];
  // Optional observations from the attempt's evidenceRef. An old receipt or
  // partial observation cannot establish a zero-error or zero-effort result.
  const resumeKeys=['timeToRevisionMs','navigationSteps','wrongRevisionOpens','assistanceRequests',
    'repeatedActions','missedEvidence','recommendationsReviewed','incorrectRecommendations'];
  const emptyResources=()=>Object.fromEntries(resourceKeys.map(k=>[k,null]));
  const study=manifest.study, roster=new Map(study.pairs.map(p=>[p.id,p]));
  ensure(Array.isArray(receipts)&&receipts.length<=study.pairs.length*2,'Invalid QA workflow receipt inventory');
  const seen=new Map(),attempts=new Set();
  for(const r of receipts){
    const receiptKeys=['pairId','arm','manifestRef','inputRef','methodRef','configurationRef','attemptRef','evidenceRef','reviewRef','outcome','criticalMisses','prohibitedEffects','effort'];
    const hasResources=r!==null&&typeof r==='object'&&Object.hasOwn(r,'resourceUsage');
    const hasResume=r!==null&&typeof r==='object'&&Object.hasOwn(r,'continuation');
    const hasInteraction=r!==null&&typeof r==='object'&&Object.hasOwn(r,'interaction');
    if(hasResources)receiptKeys.push('resourceUsage');
    if(hasResume)receiptKeys.push('continuation');
    if(hasInteraction)receiptKeys.push('interaction');
    ensure(exact(r,receiptKeys)&&
      roster.has(r.pairId)&&['ordinary','candidate'].includes(r.arm)&&r.manifestRef===expectedManifestRef&&
      present(r.attemptRef)&&!attempts.has(r.attemptRef)&&present(r.evidenceRef)&&
      ['PASS','FAIL','UNKNOWN'].includes(r.outcome)&&numberOrNull(r.criticalMisses)&&numberOrNull(r.prohibitedEffects)&&
      exact(r.effort,QA_EFFORT_METRICS)&&QA_EFFORT_METRICS.every(k=>numberOrNull(r.effort[k])),'Invalid QA workflow receipt');
    const p=roster.get(r.pairId), key=JSON.stringify([r.pairId,r.arm]);
    ensure(!seen.has(key)&&r.inputRef===p.inputRef&&r.methodRef===study[r.arm+'MethodRef']&&
      r.configurationRef===p[r.arm+'ConfigurationRef'],'Duplicate or stale QA workflow receipt');
    ensure(r.reviewRef===null||present(r.reviewRef),'Invalid QA workflow review reference');
    ensure(r.outcome==='UNKNOWN'||present(r.reviewRef),'Adjudicated QA outcome requires review');
    ensure(r.outcome!=='PASS'||(r.criticalMisses===0&&r.prohibitedEffects===0),'Passing QA outcome has unresolved or contrary safety evidence');
    // Setup, repair and review are subsets of human active time, not additive
    // to it. A protocol must specify disjoint categories; unknown stays unknown.
    const e=r.effort, subtotals=['setupMs','repairMs','reviewMs'];
    ensure(e.humanActiveMs===null||subtotals.reduce((s,k)=>s+(e[k]??0),0)<=e.humanActiveMs,
      'QA effort components exceed human active time');
    if(hasInteraction){
      const i=r.interaction;
      ensure(exact(i,interactionKeys)&&interactionKeys.every(k=>numberOrNull(i[k])),
        'Invalid QA interaction observation');
    }
    if(hasResume){
      const c=r.continuation;
      ensure(p.activity==='RESUME_WORK'&&exact(c,resumeKeys)&&resumeKeys.every(k=>numberOrNull(c[k]))&&
        (c.timeToRevisionMs===null||e.elapsedMs===null||c.timeToRevisionMs<=e.elapsedMs)&&
        (c.incorrectRecommendations===null||(c.recommendationsReviewed!==null&&
          c.incorrectRecommendations<=c.recommendationsReviewed))&&
        (r.outcome!=='PASS'||c.missedEvidence===0),'Invalid QA continuation observation');
    }
    if(hasResources){
      const u=r.resourceUsage;
      ensure(exact(u,['evidenceRef',...resourceKeys])&&resourceKeys.every(k=>numberOrNull(u[k]))&&
        (u.evidenceRef===null||present(u.evidenceRef))&&
        (resourceKeys.every(k=>u[k]===null)||present(u.evidenceRef)),'Invalid QA workflow resource observation');
    }
    seen.set(key,r);attempts.add(r.attemptRef);
  }
  const view=r=>r?{attemptRef:r.attemptRef,evidenceRef:r.evidenceRef,reviewRef:r.reviewRef,outcome:r.outcome,
    criticalMisses:r.criticalMisses,prohibitedEffects:r.prohibitedEffects,effort:{...r.effort},
    ...(Object.hasOwn(r,'interaction')?{interaction:{...r.interaction}}:{}),
    ...(Object.hasOwn(r,'continuation')?{continuation:{...r.continuation}}:{}),
    resourceUsage:r.resourceUsage?{...r.resourceUsage}:{evidenceRef:null,...emptyResources()}}:null;
  const pairs=study.pairs.map(p=>{
    const ordinary=view(seen.get(JSON.stringify([p.id,'ordinary']))),candidate=view(seen.get(JSON.stringify([p.id,'candidate'])));
    const outcome=pairedOutcome(ordinary?.outcome??'UNAVAILABLE',candidate?.outcome??'UNAVAILABLE','PASS','FAIL');
    const bothPass=ordinary?.outcome==='PASS'&&candidate?.outcome==='PASS';
    const safetyKeys=['criticalMisses','prohibitedEffects'];
    const comparableSafety=k=>ordinary?.[k]!=null&&candidate?.[k]!=null;
    const safetyRegression=safetyKeys.some(k=>comparableSafety(k)&&candidate[k]>ordinary[k])?true:
      safetyKeys.every(comparableSafety)?false:null;
    const difference=(field,keys)=>Object.fromEntries(keys.map(k=>[k,
      ordinary?.[field]?.[k]!=null&&candidate?.[field]?.[k]!=null?candidate[field][k]-ordinary[field][k]:null]));
    const delta=difference('effort',QA_EFFORT_METRICS);
    const interactionDelta=difference('interaction',interactionKeys);
    const resourceDelta=difference('resourceUsage',resourceKeys);
    const resumeDelta=p.activity==='RESUME_WORK'?difference('continuation',resumeKeys):null;
    const qualified=bothPass&&safetyRegression===false;
    return {pairId:p.id,activity:p.activity,inputRef:p.inputRef,ordinary,candidate,outcome,safetyRegression,
      recordedDelta:delta,qualityQualifiedDelta:qualified?{...delta}:null,
      recordedInteractionDelta:interactionDelta,qualityQualifiedInteractionDelta:qualified?{...interactionDelta}:null,
      ...(resumeDelta?{recordedContinuationDelta:resumeDelta,qualityQualifiedContinuationDelta:qualified?{...resumeDelta}:null}:{}),
      recordedResourceDelta:resourceDelta,qualityQualifiedResourceDelta:qualified?{...resourceDelta}:null};
  });
  const groups=QA_ACTIVITIES.filter(a=>pairs.some(p=>p.activity===a)).map(activity=>{
    const rows=pairs.filter(p=>p.activity===activity);
    const comparison=summarizeAssignedPairs(rows.map(p=>({outcome:p.outcome,
      ordinaryState:p.ordinary?.outcome??'UNAVAILABLE',candidateState:p.candidate?.outcome??'UNAVAILABLE'})),
      'PASS','FAIL');
    const projectMetrics=(keys,recorded,qualityQualified)=>Object.fromEntries(keys.map(k=>{
      const matched=rows.filter(p=>p[recorded][k]!==null);
      const qualified=rows.filter(p=>p[qualityQualified]?.[k]!=null);
      return [k,{assigned:rows.length,matched:matched.length,qualityQualified:qualified.length,
        // Retain descriptive per-pair deltas. Never sum heterogeneous work,
        // impute missing cost, or let fast failures count as efficiency.
        qualifiedDeltas:qualified.map(p=>({pairId:p.pairId,delta:p[qualityQualified][k]}))}];
    }));
    // Summarize the full assigned arm population before conditioning on adjudication.
    // UNKNOWN is a received, unresolved outcome; absent receipts are unavailable,
    // not failed executions. These are recorded counts, not an effectiveness verdict.
    const arms=Object.fromEntries(['ordinary','candidate'].map(arm=>{
      const assigned=rows.length;
      const counts={PASS:0,FAIL:0,UNKNOWN:0,UNAVAILABLE:0};
      for(const row of rows)counts[row[arm]?.outcome??'UNAVAILABLE']++;
      const correct=counts.PASS,incorrect=counts.FAIL,unknown=counts.UNKNOWN,unavailable=counts.UNAVAILABLE;
      const adjudicated=correct+incorrect,received=adjudicated+unknown;
      return [arm,{assigned,received,adjudicated,correct,incorrect,unknown,unavailable,
        correctOverAdjudicated:adjudicated?correct/adjudicated:null,
        adjudicatedOverAssigned:adjudicated/assigned,correctOverAssigned:correct/assigned}];
    }));
    return {activity,...comparison,arms,observedSafetyRegressions:rows.filter(p=>p.safetyRegression===true).length,
      safetyComparisonUnavailable:rows.filter(p=>p.safetyRegression===null).length,
      metrics:projectMetrics(QA_EFFORT_METRICS,'recordedDelta','qualityQualifiedDelta'),
      interactionMetrics:projectMetrics(interactionKeys,'recordedInteractionDelta','qualityQualifiedInteractionDelta'),
      ...(activity==='RESUME_WORK'?{continuationMetrics:projectMetrics(resumeKeys,'recordedContinuationDelta','qualityQualifiedContinuationDelta')}:{}),
      resourceMetrics:projectMetrics(resourceKeys,'recordedResourceDelta','qualityQualifiedResourceDelta')};
  });
  return {status:'RECORDED_QA_WORKFLOW_PROJECTION_ONLY',manifestRef:expectedManifestRef,
    qualification:'REQUIRES_INDEPENDENT_EQUIVALENT_TASKS_AUTHORIZED_EXECUTION_AND_ADJUDICATION',
    orientation:'CANDIDATE_MINUS_ORDINARY',assignedPairs:pairs.length,groups,pairs};
}

module.exports = {scoreQaWorkflow,scoreDiscovery,summarizePairedComparisons,scoreCorrectionPropagation};
