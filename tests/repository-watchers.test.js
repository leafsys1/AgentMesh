import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {repositoryWatchers}=await import('../packages/domain/repositories.js');

function scripted(steps) {
  return {async query(sql,values=[],...rest) {
    assert.equal(rest.length,0,'query() 不应有第三个参数: '+sql);
    const step=steps.shift();
    assert.ok(step,'Unexpected query: '+sql);
    if(step.sql)assert.match(sql,step.sql);
    step.inspect?.(values,sql);
    return {rows:step.rows||[]};
  },done(){assert.equal(steps.length,0,'Unconsumed queries');}};
}

test('所有已登记仓库的评论都通知订阅者，不再要求订阅者是登记人',async()=>{
  const cx=scripted([{
    // 不应再出现 “r.member_id=w.member_id” 这类限定
    sql:/FROM repository_watch w[\s\S]*organization_repositories[\s\S]*project_repositories/,
    inspect:(_values,sql)=>assert.doesNotMatch(sql,/member_id=w\.member_id/),
    rows:[{member_id:'wio'},{member_id:'yexiangyang'},{member_id:'zengyanguo'}],
  }]);
  const watchers=await repositoryWatchers(cx,'wio1997/inference-toolbox');
  assert.deepEqual(watchers.map(row=>row.member_id),['wio','yexiangyang','zengyanguo']);
  cx.done();
});

test('仓库没有登记在仓库看板里时，不通知任何人',async()=>{
  const cx=scripted([{sql:/FROM repository_watch w/,rows:[]}]);
  assert.deepEqual(await repositoryWatchers(cx,'someone/unregistered'),[]);
  cx.done();
});
