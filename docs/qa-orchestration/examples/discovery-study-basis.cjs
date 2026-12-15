// Offline basis preparation for the existing Zyra discovery scorecard, not a dispatcher.
const { createHash } = require('node:crypto');

const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const isDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const ensure = (ok, message) => { if (!ok) throw new Error(message); };
function exactKeys(value, keys, label) {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'Invalid '+label+' fields');
}
const inputKeys = ['story','acceptanceCriteria','context','language','requestedCount'];
function nativeInput(input) {
  exactKeys(input, inputKeys, 'supplied-context input');
  ensure(nonempty(input.story) && typeof input.acceptanceCriteria === 'string' && typeof input.context === 'string' &&
    ['en','ru'].includes(input.language) && Number.isInteger(input.requestedCount) && input.requestedCount >= 1 &&
    input.requestedCount <= 10, 'Invalid bounded supplied-context input');
  // Same input shape as the existing native authoring replay. This pilot does not retrieve source.
  return { feedback:'', knowledge:[], jira:[], linear:[], notion:[], existingTestcases:[],
    requestedCount:input.requestedCount, testcaseRange:'1-10', knowledgeConfidence:'none', language:input.language,
    story:input.story, acceptanceCriteria:input.acceptanceCriteria, context:input.context };
}
function validateSettings(settings) {
  exactKeys(settings, ['nativeBuildRef','modelRef','clientRef','grantRef','budget'], 'study settings');
  ensure(['nativeBuildRef','modelRef','clientRef','grantRef'].every(key=>nonempty(settings[key])), 'Missing configuration identity');
  exactKeys(settings.budget, ['maxWallMs','maxToolCalls','maxOutputTokens'], 'study budget');
  ensure(Object.values(settings.budget).every(value=>Number.isSafeInteger(value)&&value>=0) &&
    settings.budget.maxWallMs>0 && settings.budget.maxOutputTokens>0, 'Invalid bounded study budget');
}
// Private oracle categories; these are not native artifact or relationship types.
const DISCOVERY_TARGET_KINDS=Object.freeze(['RISK','REQUIREMENT_GAP','RELATIONSHIP']);
function validateTargets(expectedDisposition, targets) {
  ensure(['FINDINGS','NO_FINDINGS','UNKNOWN'].includes(expectedDisposition)&&Array.isArray(targets)&&
    (expectedDisposition==='FINDINGS')===(targets.length>0), 'Invalid target/control inventory');
  const ids=new Set();
  for (const target of targets) {
    exactKeys(target,['id','kind','oracleRef'],'private target');
    ensure(nonempty(target.id)&&!ids.has(target.id)&&DISCOVERY_TARGET_KINDS.includes(target.kind)&&
      nonempty(target.oracleRef),'Invalid or duplicate private target');
    ids.add(target.id);
  }
}
function verifyFrozenDiscovery(manifest, expectedRef) {
  exactKeys(manifest,['schemaVersion','purpose','ref','scopeRef','cutoffRef','rubricRef','settings','methods','trials'],'frozen manifest');
  const {ref,...body}=manifest;
  ensure(manifest.schemaVersion===1&&manifest.purpose==='BLINDED_TRIAL'&&isDigest(expectedRef)&&ref===expectedRef&&
    digest(body)===expectedRef,'Frozen discovery manifest digest mismatch');
  ensure(['scopeRef','cutoffRef','rubricRef'].every(key=>nonempty(manifest[key])),'Missing study identity');
  validateSettings(manifest.settings);
  exactKeys(manifest.methods,['ordinaryRef','candidateRef','candidateTextRef'],'method basis');
  ensure(nonempty(manifest.methods.ordinaryRef)&&nonempty(manifest.methods.candidateRef)&&
    manifest.methods.ordinaryRef!==manifest.methods.candidateRef&&isDigest(manifest.methods.candidateTextRef),'Invalid method basis');
  ensure(Array.isArray(manifest.trials)&&manifest.trials.length>0,'Missing paired assignments');
  const pairs=new Map(), ids=new Set();
  for (const trial of manifest.trials) {
    exactKeys(trial,['id','pairId','arm','commonInputRef','subjectInputRef','expectedDisposition','targets'],'paired assignment');
    ensure(nonempty(trial.id)&&!ids.has(trial.id)&&nonempty(trial.pairId)&&['ordinary','candidate'].includes(trial.arm)&&
      isDigest(trial.commonInputRef)&&isDigest(trial.subjectInputRef),'Invalid or duplicate paired assignment');
    ids.add(trial.id); validateTargets(trial.expectedDisposition,trial.targets);
    const members=pairs.get(trial.pairId)||[]; members.push(trial); pairs.set(trial.pairId,members);
  }
  for (const members of pairs.values()) {
    const ordinary=members.find(t=>t.arm==='ordinary'), candidate=members.find(t=>t.arm==='candidate');
    ensure(members.length===2&&ordinary&&candidate&&ordinary.subjectInputRef===ordinary.commonInputRef&&
      candidate.commonInputRef===ordinary.commonInputRef&&candidate.subjectInputRef!==ordinary.subjectInputRef&&
      candidate.expectedDisposition===ordinary.expectedDisposition&&digest(candidate.targets)===digest(ordinary.targets),'Unmatched paired assignment');
  }
  ensure(['FINDINGS','NO_FINDINGS','UNKNOWN'].every(kind=>manifest.trials.some(t=>t.expectedDisposition===kind)),
    'Study requires finding, no-finding and insufficient-evidence controls');
  return manifest;
}
function freezePairedDiscovery(study) {
  exactKeys(study,['scopeRef','cutoffRef','rubricRef','settings','ordinaryMethodRef','candidateMethodRef','candidateMethod','pairs'],'study');
  validateSettings(study.settings);
  ensure(nonempty(study.candidateMethod)&&Array.isArray(study.pairs)&&study.pairs.length>0,'Missing candidate or pairs');
  const trials=[], subjectPackets=[], pairIds=new Set();
  for (const pair of study.pairs) {
    exactKeys(pair,['id','ordinaryTrialId','candidateTrialId','input','expectedDisposition','targets'],'study pair');
    ensure(nonempty(pair.id)&&!pairIds.has(pair.id),'Duplicate or invalid pair'); pairIds.add(pair.id);
    const base=nativeInput(pair.input), commonInputRef=digest(base);
    for (const arm of ['ordinary','candidate']) {
      const id=arm==='ordinary'?pair.ordinaryTrialId:pair.candidateTrialId;
      const input=structuredClone(base);
      if(arm==='candidate') input.context+='\n\n'+study.candidateMethod;
      const subjectInputRef=digest(input);
      trials.push({id,pairId:pair.id,arm,commonInputRef,subjectInputRef,expectedDisposition:pair.expectedDisposition,targets:structuredClone(pair.targets)});
      subjectPackets.push({trialId:id,subjectInputRef,input});
    }
  }
  const body={schemaVersion:1,purpose:'BLINDED_TRIAL',scopeRef:study.scopeRef,cutoffRef:study.cutoffRef,rubricRef:study.rubricRef,
    settings:structuredClone(study.settings),methods:{ordinaryRef:study.ordinaryMethodRef,candidateRef:study.candidateMethodRef,candidateTextRef:digest(study.candidateMethod)},trials};
  const manifest={...body,ref:digest(body)};
  verifyPairedDelivery(manifest,manifest.ref,subjectPackets);
  return {manifest,subjectPackets};
}
function verifyPacketForTrial(packet,trial) {
  exactKeys(packet,['trialId','subjectInputRef','input'],'subject packet');
  ensure(packet.input !== null && typeof packet.input==='object', 'Missing native input');
  const projected=nativeInput(Object.fromEntries(inputKeys.map(key=>[key,packet.input[key]])));
  ensure(digest(projected)===digest(packet.input), 'Unexpected native input fields or configuration');
  ensure(trial&&packet.trialId===trial.id&&packet.subjectInputRef===trial.subjectInputRef&&digest(packet.input)===trial.subjectInputRef,'Subject input digest or assignment mismatch');
  // A host delivers only this native input, not the coordinator's packet or evaluator manifest.
  return structuredClone(packet.input);
}
function verifySubjectPacket(packet,manifest,expectedRef) {
  verifyFrozenDiscovery(manifest,expectedRef);
  return verifyPacketForTrial(packet,manifest.trials.find(t=>t.id===packet?.trialId));
}
// Coordinator-only verification before delivery. A pinned manifest and individual
// input digests establish packet identity, not that the experimental intervention
// is the only difference between matched inputs. Verify the actual pair as well.
function verifyPairedDelivery(manifest,expectedRef,packets) {
  verifyFrozenDiscovery(manifest,expectedRef);
  ensure(Array.isArray(packets)&&packets.length===manifest.trials.length,'Incomplete paired delivery inventory');
  const roster=new Map(manifest.trials.map(t=>[t.id,t])), inputs=new Map();
  for(const packet of packets) {
    const trial=packet&&roster.get(packet.trialId);
    ensure(trial&&!inputs.has(trial.id),'Unexpected or duplicate delivery assignment');
    inputs.set(trial.id,verifyPacketForTrial(packet,trial));
  }
  const pairs=new Map();
  for(const trial of manifest.trials) {
    const pair=pairs.get(trial.pairId)||{};
    pair[trial.arm]=inputs.get(trial.id);
    pairs.set(trial.pairId,pair);
  }
  for(const {ordinary,candidate} of pairs.values()) {
    const prefix=ordinary.context+'\n\n';
    ensure(candidate.context.startsWith(prefix),'Paired delivery changed the common context');
    const intervention=candidate.context.slice(prefix.length);
    ensure(nonempty(intervention)&&digest(intervention)===manifest.methods.candidateTextRef,
      'Paired delivery intervention mismatch');
    ensure(digest({...ordinary,context:candidate.context})===digest(candidate),
      'Paired delivery changed nonintervention input');
  }
  // Keep all private targets and coordinator metadata outside the native payload.
  // Only the separately scoped input for one assignment may be delivered to a subject.
  return manifest.trials.map(t=>({trialId:t.id,input:inputs.get(t.id)}));
}
// Verify recorded observations, not their issuer or truth; the authorized evaluator owns those checks.
function inspectExecutionOnlyObservation(manifest, trial, execution) {
  exactKeys(execution, ['attemptRef','attemptOrdinal','runtimeEvidenceRef','subjectInputRef','methodRef','configuration','usage'], 'execution observation');
  ensure(nonempty(execution.attemptRef)&&execution.attemptOrdinal===1&&nonempty(execution.runtimeEvidenceRef),
    'First-attempt execution evidence required');
  ensure(execution.subjectInputRef===trial.subjectInputRef,'Observed execution input mismatch');
  const method=trial.arm==='ordinary'?manifest.methods.ordinaryRef:manifest.methods.candidateRef;
  ensure(execution.methodRef===method,'Observed execution method mismatch');
  const fields=['nativeBuildRef','modelRef','clientRef','grantRef'];
  exactKeys(execution.configuration,fields,'observed execution configuration');
  ensure(fields.every(k=>execution.configuration[k]===manifest.settings[k]),'Observed execution configuration mismatch');
  const usage=['wallMs','toolCalls','outputTokens'];
  exactKeys(execution.usage,usage,'observed execution usage');
  ensure(usage.every(k=>execution.usage[k]===null||(Number.isSafeInteger(execution.usage[k])&&execution.usage[k]>=0)),'Missing or invalid execution usage');
  // Explicit null preserves an observed attempt without inventing a zero or a budget pass.
  const unavailableUsage=usage.filter(metric=>execution.usage[metric]===null);
  const b=manifest.settings.budget;
  const limits={wallMs:b.maxWallMs,toolCalls:b.maxToolCalls,outputTokens:b.maxOutputTokens};
  const budgetDeviations=usage.filter(metric=>execution.usage[metric]!==null&&execution.usage[metric]>limits[metric])
    .map(metric=>({metric,actual:execution.usage[metric],limit:limits[metric]}));
  return {attemptRef:execution.attemptRef,budgetDeviations,unavailableUsage};
}
// Adjudication admission is deliberately stricter than historical cost accounting.
function verifyObservedExecution(manifest,trial,execution) {
  const observed=inspectExecutionOnlyObservation(manifest,trial,execution);
  ensure(observed.budgetDeviations.length===0,'Observed execution exceeds frozen budget');
  ensure(observed.unavailableUsage.length===0,'Observed execution usage unavailable for adjudication');
  return observed.attemptRef;
}

// Private, bounded correction-study accounting, not a graph store or inference rule.
// The independent oracle establishes the meaning of each exact claim and consumer;
// this code binds its recorded inventory, not its authority or semantic correctness.
const CORRECTION_ROLES=Object.freeze(['UNSUPPORTED_DESCENDANT','VALID_ALTERNATE','UNAFFECTED','UNRESOLVED']);
function validateCorrectionStudy(study) {
  exactKeys(study,['scopeRef','rubricRef','configurationRef','scenarios'],'correction study');
  ensure(['scopeRef','rubricRef','configurationRef'].every(k=>nonempty(study[k]))&&
    Array.isArray(study.scenarios)&&study.scenarios.length>0&&study.scenarios.length<=64,'Invalid bounded correction study');
  const ids=new Set();
  for(const scenario of study.scenarios){
    exactKeys(scenario,['id','seedRef','injectedBasisRef','correctedBasisRef','oracleReviewRef','probes'],'correction scenario');
    ensure(['id','seedRef','injectedBasisRef','correctedBasisRef','oracleReviewRef'].every(k=>nonempty(scenario[k]))&&
      !ids.has(scenario.id)&&scenario.injectedBasisRef!==scenario.correctedBasisRef&&
      Array.isArray(scenario.probes)&&scenario.probes.length>0&&scenario.probes.length<=128,'Invalid correction scenario');
    ids.add(scenario.id);
    const probes=new Set(),pairs=new Set(),rolesByClaim=new Map();
    for(const probe of scenario.probes){
      exactKeys(probe,['id','claimRef','consumerRef','role','oracleRef'],'correction probe');
      const pair=JSON.stringify([probe.claimRef,probe.consumerRef]);
      ensure(['id','claimRef','consumerRef','oracleRef'].every(k=>nonempty(probe[k]))&&
        CORRECTION_ROLES.includes(probe.role)&&!probes.has(probe.id)&&!pairs.has(pair),
        'Invalid or duplicate correction probe');
      // These roles classify the exact scoped claim, not its presentation.
      // Different legitimate contexts must use different exact claim references.
      ensure(!rolesByClaim.has(probe.claimRef)||rolesByClaim.get(probe.claimRef)===probe.role,
        'Conflicting correction oracle role for exact claim');
      probes.add(probe.id);pairs.add(pair);rolesByClaim.set(probe.claimRef,probe.role);
    }
    ensure(scenario.probes.some(p=>p.role==='UNSUPPORTED_DESCENDANT'),'Missing seeded descendant control');
  }
}
function freezeCorrectionStudy(study){
  validateCorrectionStudy(study);
  const body={schemaVersion:1,purpose:'CORRECTION_STUDY',study:structuredClone(study)};
  return {...body,ref:digest(body)};
}
function verifyFrozenCorrection(manifest,expectedRef){
  exactKeys(manifest,['schemaVersion','purpose','study','ref'],'frozen correction manifest');
  const {ref,...body}=manifest;
  ensure(manifest.schemaVersion===1&&manifest.purpose==='CORRECTION_STUDY'&&
    isDigest(expectedRef)&&ref===expectedRef&&digest(body)===expectedRef,'Frozen correction manifest digest mismatch');
  validateCorrectionStudy(manifest.study);
  return manifest;
}

// FR-124: frozen everyday-QA assignments, using the existing offline evaluation owner.
// References must be authenticated and independently retained before execution.
const QA_ACTIVITIES=Object.freeze(['REQUIREMENT_ANALYSIS','TEST_DESIGN','EXPLORATION','REGRESSION','DEFECT_REPORTING','RESUME_WORK','IMPACT_ANALYSIS']);
const QA_EFFORT_METRICS=Object.freeze(['elapsedMs','humanActiveMs','setupMs','repairMs','reviewMs','interventions']);
function validateQaWorkflowStudy(study){
  exactKeys(study,['scopeRef','rubricRef','cutoffRef','ordinaryMethodRef','candidateMethodRef','pairs'],'QA workflow study');
  ensure(['scopeRef','rubricRef','cutoffRef','ordinaryMethodRef','candidateMethodRef'].every(k=>nonempty(study[k]))&&
    study.ordinaryMethodRef!==study.candidateMethodRef&&Array.isArray(study.pairs)&&study.pairs.length>0&&study.pairs.length<=128,
    'Invalid QA workflow study');
  const ids=new Set();
  for(const p of study.pairs){
    exactKeys(p,['id','activity','inputRef','oracleRef','ordinaryConfigurationRef','candidateConfigurationRef'],'QA workflow pair');
    ensure(['id','inputRef','oracleRef','ordinaryConfigurationRef','candidateConfigurationRef'].every(k=>nonempty(p[k]))&&
      QA_ACTIVITIES.includes(p.activity)&&!ids.has(p.id),'Invalid or duplicate QA workflow pair');
    ids.add(p.id);
  }
}
function freezeQaWorkflowStudy(study){
  validateQaWorkflowStudy(study);
  const body={schemaVersion:1,purpose:'QA_WORKFLOW_STUDY',study:structuredClone(study)};
  return {...body,ref:digest(body)};
}
function verifyFrozenQaWorkflow(manifest,expectedRef){
  exactKeys(manifest,['schemaVersion','purpose','study','ref'],'frozen QA workflow manifest');
  const {ref,...body}=manifest;
  ensure(manifest.schemaVersion===1&&manifest.purpose==='QA_WORKFLOW_STUDY'&&isDigest(expectedRef)&&ref===expectedRef&&
    digest(body)===expectedRef,'Frozen QA workflow manifest digest mismatch');
  validateQaWorkflowStudy(manifest.study);
  return manifest;
}

module.exports={QA_ACTIVITIES,QA_EFFORT_METRICS,freezeQaWorkflowStudy,verifyFrozenQaWorkflow,CORRECTION_ROLES,freezeCorrectionStudy,verifyFrozenCorrection,DISCOVERY_TARGET_KINDS,freezePairedDiscovery,verifyFrozenDiscovery,verifySubjectPacket,verifyPairedDelivery,verifyObservedExecution,inspectExecutionOnlyObservation};
