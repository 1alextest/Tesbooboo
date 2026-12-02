// Coordinator-side selection adapter for the existing discovery study, not an evaluator.
// No private fixtures, credentials, answer keys or live runtime configuration belong in Git.
const {createHash}=require('node:crypto');
const {freezePairedDiscovery}=require('./discovery-study-basis.cjs');
const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(value,null,2)+'\n').digest('hex');
const RETRY_METHOD='Where the authorized target contract limits effects on repeated operations, derive the stable subject and applicable rule from the target. Exercise the original transition and repeat against that same subject. Independently compare the resulting effect identities/counts and relevant neighboring state. Distinguish deliberately permitted repeated effects and missing evidence from defects.';
const ensure=(ok,message)=>{if(!ok)throw new Error(message)};
const present=v=>typeof v==='string'&&v.trim().length>0;
function exact(o,keys,label){
  ensure(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k)),'Invalid '+label+' fields');
}
function prepareRetryTransferStudy(selection){
  exact(selection,['originRef','originApplicationClass','selectionReviewRef','exposedImplementationRefs','cutoffRef','rubricRef','settings','ordinaryMethodRef','cases'],'transfer selection');
  ensure(['originRef','originApplicationClass','selectionReviewRef','cutoffRef','rubricRef','ordinaryMethodRef'].every(k=>present(selection[k])),'Missing selection basis');
  ensure(Array.isArray(selection.exposedImplementationRefs)&&selection.exposedImplementationRefs.length>0&&selection.exposedImplementationRefs.every(present)&&new Set(selection.exposedImplementationRefs).size===selection.exposedImplementationRefs.length,'Missing or duplicate exposure inventory');
  ensure(Array.isArray(selection.cases)&&selection.cases.length>=4,'Insufficient paired cases');
  const seen=new Set(), positiveClasses=new Set(), positiveImplementations=new Set(), dispositions=new Set();
  for(const c of selection.cases){
    exact(c,['pair','applicationClass','implementationRef','exposureReviewRef','oracleReviewRef'],'transfer case');
    ensure(['applicationClass','implementationRef','exposureReviewRef','oracleReviewRef'].every(k=>present(c[k])),'Missing case context or review reference');
    ensure(!selection.exposedImplementationRefs.includes(c.implementationRef),'Previously exposed implementation');
    ensure(c.pair&&present(c.pair.id)&&!seen.has(c.pair.id),'Missing or repeated pair');seen.add(c.pair.id);
    dispositions.add(c.pair.expectedDisposition);
    if(c.pair.expectedDisposition==='FINDINGS'){
      ensure(c.applicationClass!==selection.originApplicationClass,'Source-class reproduction is not cross-class transfer');
      ensure(!positiveImplementations.has(c.implementationRef),'Positive transfer cases must use distinct implementation references');
      positiveClasses.add(c.applicationClass);positiveImplementations.add(c.implementationRef);
    }
  }
  ensure(positiveClasses.size>=2&&positiveImplementations.size>=2,'Two distinct target application classes and implementations required');
  ensure(dispositions.has('NO_FINDINGS')&&dispositions.has('UNKNOWN'),'Conforming and unknown controls required');
  // These are review assertions, not authenticated evidence of independent selection or absence of leakage.
  // The coordinator must check real source ancestry, exposure, permissions and private oracle custody.
  const privateSelection=structuredClone(selection);
  const selectionRef=digest(privateSelection);
  const result=freezePairedDiscovery({
    scopeRef:selectionRef,cutoffRef:selection.cutoffRef,rubricRef:selection.rubricRef,settings:selection.settings,
    ordinaryMethodRef:selection.ordinaryMethodRef,candidateMethodRef:'retry-transfer:'+digest(RETRY_METHOD),candidateMethod:RETRY_METHOD,
    pairs:selection.cases.map(c=>c.pair)
  });
  // This pilot measures distinct supplied-context opportunities, not repeated sampling
  // of one prompt under new trial/application labels or output settings. Freeze first
  // to validate the native input contract; distinct text does not prove semantic dissimilarity.
  const stimuli=new Set();
  for(const {pair} of privateSelection.cases){
    const {story,acceptanceCriteria,context}=pair.input;
    const stimulus=JSON.stringify([story,acceptanceCriteria,context]);
    ensure(!stimuli.has(stimulus),'Repeated supplied-context stimulus in transfer study');
    stimuli.add(stimulus);
  }
  return {...result,selectionRef,privateSelection,qualification:'REQUIRES_INDEPENDENT_SELECTION_AUTHORIZATION_AND_EXECUTION'};
}
module.exports={prepareRetryTransferStudy,RETRY_METHOD};
