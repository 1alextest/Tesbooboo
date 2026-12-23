import test from 'node:test';
import assert from 'node:assert/strict';
import { executionResultDraft, reconcileExecutionResult, sameExecutionResult, selectRefreshedExecution } from '../Tesbo-Frontend/lib/executionResultDraft.ts';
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
