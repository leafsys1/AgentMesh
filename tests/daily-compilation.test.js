import assert from 'node:assert/strict';
import test from 'node:test';
import {dailyDate,dueDailyKinds,prepareDaily,queueDaily,noDailySources,finishDaily} from '../packages/domain/daily.js';
import {formatDailyReport} from '../packages/knowledge/daily-compilation.js';

test('only reports are scheduled after 18:00 Beijing time',()=>{
  const at=time=>new Date('2026-11-24T'+time+'Z');
  assert.deepEqual(dueDailyKinds(at('09:59:59')),[]);
  assert.deepEqual(dueDailyKinds(at('10:00:00')),['report']);
  assert.deepEqual(dueDailyKinds(at('10:59:59')),['report']);
  assert.deepEqual(dueDailyKinds(at('11:00:00')),['report']);
  assert.deepEqual(dueDailyKinds(at('15:59:59')),['report']);
  assert.equal(dailyDate(at('16:00:00')),'2026-11-25');
  assert.deepEqual(dueDailyKinds(at('16:00:00')),[]);
});

test('queued scheduled knowledge is skipped before any source or model work',async()=>{
  assert.deepEqual(await prepareDaily(null,{payload:{kind:'knowledge',trigger:'scheduled'}}),{skip:true});
});

test('daily report preserves long Markdown tables and complete plans',()=>{
  const work='验'.repeat(210);
  const progress='测'.repeat(401)+'\n\n| 指标 | 差距 |\n| --- | --- |\n| TTFT | 待测 |';
  const plan='核对日志。\n继续验证。';
  assert.equal(formatDailyReport('2026-11-24','叶向阳',{work,progress,plan}),[
    '汇报日期：2026-11-24','汇报人：叶向阳','今日工作：\n'+work,'工作成果和进展：\n'+progress,'明日计划：\n'+plan,
  ].join('\n'));
});

test('no eligible sources commits a failure job without inserting a report',async()=>{
  let reads=0;
  const cx={query:async(sql,params)=>{
    reads++;
    if(sql.startsWith('WITH candidates')) return {rows:[]};
    assert.match(sql,/INSERT INTO jobs/);
    assert.equal(params[2],'failed');
    assert.equal(params[3],'NO_DAILY_SOURCES');
    return {rows:[{id:'test-job',state:'failed',error:'NO_DAILY_SOURCES'}]};
  }};
  const result=await queueDaily(cx,{id:'alice',role:'member'},{kind:'report',day:'2026-11-24'});
  assert.equal(reads,2);
  assert.equal(result.data.generation.message,noDailySources);
});

test('a stale compile attempt cannot create output',async()=>{
  const cx={query:async sql=>{
    assert.match(sql,/FROM jobs WHERE id=\$1 AND state='working' AND attempts=\$2/);
    return {rows:[]};
  }};
  assert.equal(await finishDaily(cx,{id:'job-old',attempts:1},{actor:{id:'alice'},scope:{kind:'report'},selected:[]},'旧草稿'),false);
});
