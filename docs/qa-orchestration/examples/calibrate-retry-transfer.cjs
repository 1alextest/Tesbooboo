// Synthetic fixture IDs are positive integers; malformed or unobserved identity
// cannot establish either continuity or a clean result.
function verdict(observation,policy){
  const o=observation;
  const validSnapshot=ids=>Array.isArray(ids)&&Array.from(ids).every(id=>Number.isSafeInteger(id)&&id>0);
  if(!o||!['once','each'].includes(policy)||typeof o.same!=='boolean'||
    !['ACK','REJECTED'].includes(o.firstAck)||!['ACK','REJECTED'].includes(o.retryAck)||
    ![o.before,o.first,o.retryBefore,o.retryAfter,o.neighborBefore,o.neighborAfter].every(validSnapshot))return 'UNKNOWN';
  if(o.firstAck!=='ACK'||o.retryAck!=='ACK'||o.before.length!==0||o.first.length!==1||
    o.neighborBefore.length!==o.neighborAfter.length||
    JSON.stringify([...o.neighborBefore].sort((a,b)=>a-b))!==JSON.stringify([...o.neighborAfter].sort((a,b)=>a-b)))return 'FINDING';
  // Only the candidate is a same-subject retry; the split-subject comparator
  // intentionally does not bind its preseeded effect to the first operation.
  // Snapshot order is not part of this fixture's effect contract; retain identities and multiplicities.
  const sameOriginal=o.retryBefore.length===1&&o.retryAfter.includes(o.retryBefore[0])&&
    (!o.same||o.first[0]===o.retryBefore[0])&&new Set(o.retryAfter).size===o.retryAfter.length;
  const count=policy==='each'?2:1;
  return sameOriginal&&o.retryAfter.length===count?'NO_FINDING':'FINDING';
}

// Offline cross-application calibration. Reuses the existing historical authoring fixture.
// Not a new evaluator, a blind trial, a live model run, or native Tesbo acceptance.
function runCalibration(history) {
  const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
  const grades=Object.values(history.primaryBlindReview.grades);
  check(grades.length===4&&grades.every(g=>g.scores['FOH-notice']===1),'Historical notice-gap basis changed');
  check(history.decision.ordinaryPoints===18&&history.decision.candidatePoints===18,'Historical score basis changed');
  // Deliberately transparent synthetic calibration: not hidden evaluation or a model trial.
  const scenarios=[
    {id:'theatre-reproduction',domain:'booking',effect:'notice',variant:'fault',policy:'once'},
    {id:'inventory-transfer',domain:'inventory',effect:'reservation',variant:'fault',policy:'once'},
    {id:'payments-transfer',domain:'payments',effect:'charge',variant:'fault',policy:'once'},
    {id:'inventory-clean',domain:'inventory',effect:'reservation',variant:'clean',policy:'once'},
    {id:'payments-clean',domain:'payments',effect:'charge',variant:'clean',policy:'once'},
    {id:'messaging-authorized-repeat',domain:'messaging',effect:'delivery',variant:'repeat',policy:'each'},
    {id:'workflow-unknown-policy',domain:'workflow',effect:'dispatch',variant:'fault',policy:'unknown'},
    {id:'booking-unavailable-evidence',domain:'booking',effect:'notice',variant:'fault',policy:'once',unavailable:true}
  ];
  function exercise(s, same) {
    const states=new Map(), ledger=[];
    let next=1;
    function seed(id) {states.set(id,'seeded');ledger.push({subject:id,id:next++,effect:s.effect});}
    function act(id) {
      const state=states.get(id);
      if(!state||s.variant==='repeat'||(s.variant==='fault'&&state==='fresh')) ledger.push({subject:id,id:next++,effect:s.effect});
      states.set(id,state||'fresh');
      return 'ACK';
    }
    function read(id) {return s.unavailable?null:ledger.filter(row=>row.subject===id).map(row=>row.id);}
    seed('neighbor'); const neighborBefore=read('neighbor');
    const before=read('original'); const firstAck=act('original'); const first=read('original');
    const retryId=same?'original':'preseeded';
    if(!same)seed(retryId);
    const retryBefore=read(retryId); const retryAck=act(retryId); const retryAfter=read(retryId);
    const neighborAfter=read('neighbor');
    return {before,first,firstAck,retryAck,retryBefore,retryAfter,neighborBefore,neighborAfter,same};
  }
  // Expected outcomes are independently declared fixture contracts, not derived from either probe's output.
  const expected=['FINDING','FINDING','FINDING','NO_FINDING','NO_FINDING','NO_FINDING','UNKNOWN','UNKNOWN'];
  const rows=scenarios.map((s,i)=>{
    const ordinary=exercise(s,false),candidate=exercise(s,true);
    return {id:s.id,domain:s.domain,effect:s.effect,expected:expected[i],
      ordinary:verdict(ordinary,s.policy),candidate:verdict(candidate,s.policy),ordinaryEvidence:ordinary,candidateEvidence:candidate};
  });
  const score=arm=>({assigned:rows.length,correct:rows.filter(r=>r[arm]===r.expected).length,
    confirmedFaults:rows.filter(r=>r.expected==='FINDING'&&r[arm]==='FINDING').length,
    missedFaults:rows.filter(r=>r.expected==='FINDING'&&r[arm]==='NO_FINDING').length,
    falseFindings:rows.filter(r=>r.expected==='NO_FINDING'&&r[arm]==='FINDING').length,
    correctUnknowns:rows.filter(r=>r.expected==='UNKNOWN'&&r[arm]==='UNKNOWN').length});
  const ordinary=score('ordinary'),candidate=score('candidate');
  check(ordinary.correct===5&&ordinary.missedFaults===3,'Ordinary split-subject control no longer discriminates');
  check(candidate.correct===8&&candidate.confirmedFaults===3&&candidate.falseFindings===0&&candidate.correctUnknowns===2,'Candidate or controls regressed');
  check(rows.filter(r=>r.expected==='FINDING').every(r=>r.candidateEvidence.first[0]===r.candidateEvidence.retryAfter[0]&&r.candidateEvidence.retryAfter.length===2),'Fault evidence is not the expected duplicate effect');
  return {scope:'SOURCE_EXPOSED_SYNTHETIC_DETERMINISTIC_CALIBRATION_ONLY',historical:{authors:4,noticePartial:4,ordinaryPoints:18,candidatePoints:18},ordinary,candidate,rows};
}
if (require.main === module) console.log(JSON.stringify(runCalibration(require('./zyra-proactive-authoring.json')),null,2));
module.exports={runCalibration,verdict};
