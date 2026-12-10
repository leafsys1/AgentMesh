import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {setRepositoryWatch,repositoryWatch}=await import('../packages/domain/repositories.js');

function scripted(steps) {
  // 只接受 (sql, values)：第三个参数说明有人把事务连接当回调传给了 pg。
  return {async query(sql,values=[],...rest) {
    assert.equal(rest.length,0,'query() 不应有第三个参数: '+sql);
    const step=steps.shift();
    assert.ok(step,'Unexpected query: '+sql);
    if(step.sql)assert.match(sql,step.sql);
    step.inspect?.(values,sql);
    return {rows:step.rows||[],rowCount:step.rowCount??(step.rows||[]).length};
  },done(){assert.equal(steps.length,0,'Unconsumed queries');}};
}

test('只有管理员能改通知设置',async()=>{
  const cx=scripted([]);
  await assert.rejects(setRepositoryWatch(cx,{id:'wio',role:'member'},{member_ids:['wio']}),
    error=>error.code==='FORBIDDEN');
  cx.done();
});

test('保存时会剔除已停用/不存在的成员',async()=>{
  const cx=scripted([
    {sql:/FROM members WHERE id=ANY/,rows:[{id:'wio'}]},
  ]);
  await assert.rejects(setRepositoryWatch(cx,{id:'admin',role:'owner'},{member_ids:['wio','ghost']}),
    error=>error.code==='NOT_FOUND_OR_NOT_VISIBLE');
  cx.done();
});

test('保存设置先删后插，并去重',async()=>{
  const seen=[];
  const cx=scripted([
    {sql:/FROM members WHERE id=ANY/,rows:[{id:'wio'},{id:'zengyanguo'}]},
    {sql:/DELETE FROM repository_watch/,inspect:values=>seen.push(values[0])},
    {sql:/INSERT INTO repository_watch/,inspect:values=>seen.push(values[0])},
  ]);
  const {data}=await setRepositoryWatch(cx,{id:'admin',role:'owner'},{member_ids:['wio','wio','zengyanguo']});
  assert.deepEqual(data.member_ids,['wio','zengyanguo']);
  assert.deepEqual(seen,[['wio','zengyanguo'],['wio','zengyanguo']]);
  cx.done();
});

test('读取返回成员姓名',async()=>{
  const cx=scripted([{sql:/FROM repository_watch/,rows:[{member_id:'wio',name:'吴伟豪'}]}]);
  const {watchers}=await repositoryWatch(cx,{id:'wio',role:'member'});
  assert.deepEqual(watchers,[{member_id:'wio',name:'吴伟豪'}]);
  cx.done();
});
