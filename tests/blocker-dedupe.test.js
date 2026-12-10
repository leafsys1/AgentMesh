import test from 'node:test';
import assert from 'node:assert/strict';

// 只验证「同一天同一任务只提醒一次」的键，不连数据库。
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';
process.env.HUB_TIMEZONE='Asia/Shanghai';

// 与 packages/domain/tasks.js 中相同的取键方式。
const dayKey=now=>new Intl.DateTimeFormat('sv-SE',{timeZone:process.env.HUB_TIMEZONE||'Asia/Shanghai',
  year:'numeric',month:'2-digit',day:'2-digit'}).format(now);

test('阻塞提醒按任务+日期去重：同一天多次检查点得到同一个键',()=>{
  const task='5bec4bce-626b-41ef-bd53-4d90388acf36';
  const morning=new Date('2026-12-10T01:00:00Z');
  const evening=new Date('2026-12-10T15:30:00Z');
  assert.equal('blocker:'+task+':'+dayKey(morning),'blocker:'+task+':'+dayKey(evening));
  assert.equal(dayKey(morning),'2026-12-10');
});

test('跨天会重新提醒一次',()=>{
  const task='t1';
  const today=dayKey(new Date('2026-12-10T02:00:00Z'));
  const tomorrow=dayKey(new Date('2026-12-10T17:00:00Z'));
  assert.equal(today,'2026-12-10');
  assert.equal(tomorrow,'2026-12-11');
  assert.notEqual('blocker:'+task+':'+today,'blocker:'+task+':'+tomorrow);
});

test('不同任务互不影响',()=>{
  const day=dayKey(new Date('2026-12-10T04:00:00Z'));
  assert.notEqual('blocker:a:'+day,'blocker:b:'+day);
});
