import test from 'node:test';
import assert from 'node:assert/strict';
import { reportGenerate,reportUpdate } from '../packages/domain/reports.js';

// A scripted connection exercises transaction boundaries and rejection paths
// without opening a database or executing model/network calls.
function connection(steps) {
  return {async query(sql,values) {
    const step=steps.shift();
    assert.ok(step,'Unexpected database query: '+sql);
    assert.match(sql,step.sql);
    step.inspect?.(values);
    return {rows:step.rows||[]};
  },done(){assert.equal(steps.length,0,'All expected database work was completed');}};
}
const actor={id:'alice',role:'member'};
const row={id:'report-a',member_id:'alice',project_id:null,day:'2026-11-23',revision:1,body:'original',sources:[],state:'draft'};
const current={id:'job-a',state:'working'};
test('manual report saves supplied text with no checkpoint query or queued work',async()=>{
  const cx=connection([
    {sql:/pg_advisory_xact_lock/},
    {sql:/max\(revision\)/,rows:[{value:4}]},
    {sql:/INSERT INTO reports/,inspect:v=>{assert.equal(v[3],5);assert.equal(v[4],'my update');assert.equal(v[5],'[]');},rows:[{id:row.id,revision:5,state:'draft'}]},
    {sql:/INSERT INTO jobs/,inspect:v=>{assert.equal(JSON.parse(v[1]).mode,'manual');assert.equal(v[2],'done');}},
  ]);
  const result=await reportGenerate(cx,actor,{day:row.day,mode:'manual',body:'my update'});
  assert.equal(result.data.report.generation_state,'done');cx.done();
});

test('publishing requires explicit confirmation and does not mutate on rejection',async()=>{
  const cx=connection([{sql:/FROM reports/,rows:[row]},{sql:/FROM jobs/,rows:[]}]);
  await assert.rejects(reportUpdate(cx,actor,{report_id:row.id,action:'publish'}),e=>e.code==='CONFIRMATION_REQUIRED');cx.done();
});

test('concurrent browser edits conflict before writing',async()=>{
  const cx=connection([{sql:/FROM reports/,rows:[row]},{sql:/FROM jobs/,rows:[]}]);
  await assert.rejects(reportUpdate(cx,actor,{report_id:row.id,action:'edit',expected_body:'obsolete',body:'new'}),e=>e.code==='VERSION_CONFLICT');cx.done();
});

test('editing published report creates a new draft revision',async()=>{
  const cx=connection([
    {sql:/FROM reports/,rows:[{...row,state:'published'}]},
    {sql:/FROM jobs/,rows:[]},
    {sql:/pg_advisory_xact_lock/},
    {sql:/max\(revision\)/,rows:[{value:1}]},
    {sql:/INSERT INTO reports/,inspect:v=>assert.equal(v[3],2),rows:[{id:'report-b',revision:2,state:'draft'}]},
    {sql:/INSERT INTO jobs/},
  ]);
  const result=await reportUpdate(cx,actor,{report_id:row.id,action:'edit',expected_body:row.body,body:'new draft'});
  assert.equal(result.data.report_id,'report-b');assert.equal(result.data.state,'draft');cx.done();
});

test('deletion closes the report and cancels durable generation',async()=>{
  const cx=connection([
    {sql:/FROM reports/,rows:[{...row,state:'published'}]},
    {sql:/FROM jobs/,rows:[current]},
    {sql:/UPDATE reports SET state='withdrawn',body='',sources=/},
    {sql:/UPDATE jobs SET payload=.*cancelled.*state='skipped'/},
  ]);
  assert.equal((await reportUpdate(cx,actor,{report_id:row.id,action:'delete',expected_body:row.body})).data.state,'deleted');cx.done();
});
