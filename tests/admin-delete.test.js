import test from 'node:test';
import assert from 'node:assert/strict';

// 只用脚本化的假连接，不连真实数据库。
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {deleteResource}=await import('../packages/domain/admin.js');
const {deleteRepository}=await import('../packages/domain/repositories.js');

function scripted(steps) {
  return {async query(sql,values=[]) {
    const step=steps.shift();
    assert.ok(step,'Unexpected query: '+sql);
    if(step.sql)assert.match(sql,step.sql);
    step.inspect?.(values,sql);
    return {rows:step.rows||[],rowCount:step.rowCount??(step.rows||[]).length};
  },done(){assert.equal(steps.length,0,'Unconsumed queries');}};
}

const admin={id:'admin',role:'owner'};

test('普通管理员（admin）不能删除计算资源，只有 owner 可以',async()=>{
  const cx=scripted([]);
  await assert.rejects(deleteResource(cx,{id:'yexiangyang',role:'admin'},{resource_id:'r1'}),
    error=>error.code==='FORBIDDEN');
  cx.done();
});

test('组织所有者（owner）同样可以删除计算资源',async()=>{
  const cx=scripted([
    {sql:/SELECT id,label FROM resources/,rows:[{id:'r1',label:'BAAI-999'}]},
    {sql:/FROM reservations/,rows:[{n:0}]},
    {sql:/DELETE FROM reservations/,rows:[]},
    {sql:/DELETE FROM resources/},
  ]);
  const {data}=await deleteResource(cx,{id:'admin',role:'owner'},{resource_id:'r1'});
  assert.equal(data.deleted,'BAAI-999');
  cx.done();
});

test('普通管理员（admin）不能删除仓库',async()=>{
  const cx=scripted([]);
  await assert.rejects(deleteRepository(cx,{id:'yexiangyang',role:'admin'},{repository:'a/b'}),
    error=>error.code==='FORBIDDEN');
  cx.done();
});

test('组织所有者（owner）同样可以删除仓库',async()=>{
  const cx=scripted([
    {sql:/DELETE FROM organization_repositories/,rowCount:1},
    {sql:/DELETE FROM project_repositories/,rowCount:0},
    {sql:/UPDATE task_git_commits SET withdrawn_at/,rowCount:0},
    {sql:/DELETE FROM github_feed_items/},
    {sql:/DELETE FROM github_feed_state/},
  ]);
  const {data}=await deleteRepository(cx,{id:'admin',role:'owner'},{repository:'a/b'});
  assert.equal(data.scopes,1);
  cx.done();
});

test('非管理员不能删除计算资源',async()=>{
  const cx=scripted([]);
  await assert.rejects(deleteResource(cx,{id:'wio',role:'member'},{resource_id:'r1'}),
    error=>error.code==='FORBIDDEN');
  cx.done();
});

test('删除计算资源会连同预约一起清掉',async()=>{
  const cx=scripted([
    {sql:/SELECT id,label FROM resources WHERE id=\$1 FOR UPDATE/,rows:[{id:'r1',label:'BAAI-999'}]},
    {sql:/FROM reservations[\s\S]*end_at>now\(\)/,rows:[{n:0}]},
    {sql:/DELETE FROM reservations WHERE resource_id=\$1 RETURNING id/,rows:[{id:'v1'},{id:'v2'}]},
    {sql:/DELETE FROM resources WHERE id=\$1/,inspect:values=>assert.deepEqual(values,['r1'])},
  ]);
  const {data}=await deleteResource(cx,admin,{resource_id:'r1'});
  assert.deepEqual(data,{deleted:'BAAI-999',reservations:2});
  cx.done();
});

test('还有未结束预约时必须显式确认',async()=>{
  const cx=scripted([
    {sql:/SELECT id,label FROM resources/,rows:[{id:'r1',label:'BAAI-999'}]},
    {sql:/FROM reservations/,rows:[{n:2}]},
  ]);
  await assert.rejects(deleteResource(cx,admin,{resource_id:'r1'}),
    error=>error.code==='RESOURCE_IN_USE');
  cx.done();
});

test('确认后即使有未结束预约也能删除',async()=>{
  const cx=scripted([
    {sql:/SELECT id,label FROM resources/,rows:[{id:'r1',label:'BAAI-999'}]},
    {sql:/FROM reservations/,rows:[{n:2}]},
    {sql:/DELETE FROM reservations/,rows:[{id:'v1'},{id:'v2'}]},
    {sql:/DELETE FROM resources/},
  ]);
  const {data}=await deleteResource(cx,admin,{resource_id:'r1',force:true});
  assert.equal(data.reservations,2);
  cx.done();
});

test('找不到资源时报未找到',async()=>{
  const cx=scripted([{sql:/SELECT id,label FROM resources/,rows:[]}]);
  await assert.rejects(deleteResource(cx,admin,{resource_id:'nope'}),
    error=>error.code==='NOT_FOUND_OR_NOT_VISIBLE');
  cx.done();
});

test('非管理员不能删除仓库',async()=>{
  const cx=scripted([]);
  await assert.rejects(deleteRepository(cx,{id:'wio',role:'member'},{repository:'a/b'}),
    error=>error.code==='FORBIDDEN');
  cx.done();
});

test('删除仓库会清掉部门级、项目级登记和抓取缓存',async()=>{
  const calls=[];
  const cx=scripted([
    {sql:/DELETE FROM organization_repositories/,rowCount:1},
    {sql:/DELETE FROM project_repositories/,rowCount:2},
    {sql:/UPDATE task_git_commits SET withdrawn_at/,rowCount:4},
    {sql:/DELETE FROM github_feed_items/,inspect:values=>calls.push(values[0])},
    {sql:/DELETE FROM github_feed_state/,inspect:values=>calls.push(values[0])},
  ]);
  const {data}=await deleteRepository(cx,admin,{repository:'owner/repo'});
  assert.deepEqual(data,{deleted:'owner/repo',scopes:3,commits:4});
  assert.deepEqual(calls,['owner/repo','owner/repo']);
  cx.done();
});

test('既没有登记也没有提交记录时报未找到',async()=>{
  const cx=scripted([
    {sql:/DELETE FROM organization_repositories/,rowCount:0},
    {sql:/DELETE FROM project_repositories/,rowCount:0},
    {sql:/UPDATE task_git_commits SET withdrawn_at/,rowCount:0},
    {sql:/DELETE FROM github_feed_items/},
    {sql:/DELETE FROM github_feed_state/},
  ]);
  await assert.rejects(deleteRepository(cx,admin,{repository:'a/b'}),
    error=>error.code==='NOT_FOUND_OR_NOT_VISIBLE');
  cx.done();
});

test('只在提交里出现过的仓库（没有登记）也能删除：归档提交记录',async()=>{
  const cx=scripted([
    {sql:/DELETE FROM organization_repositories/,rowCount:0},
    {sql:/DELETE FROM project_repositories/,rowCount:0},
    {sql:/UPDATE task_git_commits SET withdrawn_at/,rowCount:3},
    {sql:/DELETE FROM github_feed_items/},
    {sql:/DELETE FROM github_feed_state/},
  ]);
  const {data}=await deleteRepository(cx,{id:'admin',role:'owner'},{repository:'btxeplore/recursive-kernel-finder'});
  assert.deepEqual(data,{deleted:'btxeplore/recursive-kernel-finder',scopes:0,commits:3});
  cx.done();
});
