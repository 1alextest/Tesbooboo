import test from 'node:test';
import assert from 'node:assert/strict';
import { executionResultDraft, reconcileExecutionResult, sameExecutionResult, selectInitialExecution, selectRefreshedExecution, verifiedRunInventory } from '../Tesbo-Frontend/lib/executionResultDraft.ts';
const saved = executionResultDraft({status:'Untested',actualResult:'',assigneeId:null});
const draft = executionResultDraft({status:'Passed',actualResult:'Human note',assigneeId:'user-A'});
test('normalizes null assignment and missing notes without losing status', ()=>assert.deepEqual(saved,{status:'Untested',actualResult:'',assigneeId:''}));
test('unchanged saved basis retains all three edited human fields',()=>assert.deepEqual(reconcileExecutionResult(saved,draft,{...saved}),{draft,conflict:false}));
test('no local changes adopts the authoritative refreshed result',()=>assert.deepEqual(reconcileExecutionResult(saved,saved,draft),{draft,conflict:false}));
test('different saved result preserves a dirty draft and signals conflict',()=>assert.deepEqual(reconcileExecutionResult(saved,draft,{...saved,status:'Blocked'}),{draft,conflict:true}));
test('different saved notes or assignee independently signal conflict',()=>{
 for(const changed of [{...saved,actualResult:'Other note'},{...saved,assigneeId:'user-B'}])
 assert.deepEqual(reconcileExecutionResult(saved,draft,changed),{draft,conflict:true});
});
test('same independently saved draft is no longer dirty',()=>assert.deepEqual(reconcileExecutionResult(saved,draft,{...draft}),{draft,conflict:false}));
test('each field detects an independent edit; input values are not mutated',()=>{
 for(const changed of [{...saved,status:'Passed'},{...saved,actualResult:'Other note'},{...saved,assigneeId:'user-B'}]) assert.equal(sameExecutionResult(saved,changed),false);
 assert.deepEqual(saved,{status:'Untested',actualResult:'',assigneeId:''});
});

const identity = {id:'exec-A', cycleItemId:'item-A', testcaseId:'case-A'};
const valid = {...identity, status:'Untested', actualResult:null, assigneeId:null};
test('selects one exact complete row, including explicit empty values', () => {
 assert.equal(selectRefreshedExecution([{...valid,id:'exec-B'},valid],identity),valid);
});
test('refuses a missing, duplicate, wrong-case or wrong-cycle-item response', () => {
 for (const rows of [undefined, [], [valid,{...valid}], [{...valid,testcaseId:'case-B'}], [{...valid,cycleItemId:'item-B'}], [{...valid,id:'exec-B'}]])
   assert.equal(selectRefreshedExecution(rows,identity),undefined);
});
test('refuses malformed successful responses instead of defaulting to untested', () => {
 for (const rows of [{items:[valid]}, [{...identity}], [{...valid, status:''}], [{...valid, status:'UNKNOWN'}], [{...valid, actualResult:undefined}], [{...valid, assigneeId:undefined}], [{...valid, actualResult:0}], [{...valid,assigneeId:0}]])
   assert.equal(selectRefreshedExecution(rows,identity),undefined);
});

const linked = {...valid, title:'Observation A'};
const other = {...linked, id:'exec-B', cycleItemId:'item-B', testcaseId:'case-B', title:'Observation B'};
const run = {id:'run', totalCases:2};
test('a verified list preserves the linked draft basis while exposing an unrelated replacement', () => {
  const replacement = {...other, id:'exec-C', cycleItemId:'item-C'};
  const rows = [linked, replacement];
  assert.ok(verifiedRunInventory(rows, [run], run.id));
  assert.equal(selectRefreshedExecution(rows, linked), linked);
  assert.ok(verifiedRunInventory([linked], [{...run, totalCases:1}], run.id));
  assert.ok(verifiedRunInventory([], [{...run, totalCases:0}], run.id));
});
test('a partial result, ambiguous count or wrong Run cannot prove a selection disappeared', () => {
  for (const summaries of [null, [], [run, run], [{...run,id:'other'}], [{...run,totalCases:'2'}]]) {
    assert.equal(verifiedRunInventory([linked,other], summaries, run.id), false);
  }
  assert.equal(verifiedRunInventory([linked], [run], run.id), false);
});
test('an invalid unrelated observation cannot authorize a full inventory refresh', () => {
  for (const row of [null, {}, {...other,id:linked.id}, {...other,cycleItemId:linked.cycleItemId},
    {...other,testcaseId:linked.testcaseId}, {...other,status:'unknown'}, {...other,title:{}},
    {...other,actualResult:[]}, {...other,assigneeId:3}, {...other,priority:{}}]) {
    assert.equal(verifiedRunInventory([linked,row], [run], run.id), false);
  }
});

// Initial entry must not infer a complete saved row from the URL alone.
test('initial entry requires one complete saved row and nonblank string identities', () => {
  assert.equal(selectInitialExecution([valid], identity.id), valid);
  assert.equal(selectInitialExecution([{...valid,id:'exec-B'},valid], identity.id), valid);
  assert.equal(selectInitialExecution([valid], 'exec-B'), undefined);
  for (const rows of [undefined, null, {items:[valid]}, [], [valid,{...valid,status:'Passed'}], [{...valid,status:'Passed'},valid],
    [{...valid,cycleItemId:undefined}], [{...valid,cycleItemId:5}], [{...valid,cycleItemId:' '}],
    [{...valid,testcaseId:undefined}], [{...valid,testcaseId:5}], [{...valid,testcaseId:' '}],
    [{...valid,status:undefined}], [{...valid,status:'UNKNOWN'}],
    [{...valid,actualResult:undefined}], [{...valid,actualResult:0}],
    [{...valid,assigneeId:undefined}], [{...valid,assigneeId:' '}], [{...valid,assigneeId:0}]]) {
    assert.equal(selectInitialExecution(rows, identity.id), undefined);
  }
});
