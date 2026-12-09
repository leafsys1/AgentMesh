import test from 'node:test';
import assert from 'node:assert/strict';

// 只用脚本化的假连接，不连任何真实数据库：DATABASE_URL 故意不可达。
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {reportPreference,setReportPreference}=await import('../packages/domain/reports.js');
const {taskSearch}=await import('../packages/domain/tasks.js');

function scripted(steps) {
  return {async query(sql,values=[]) {
    const step=steps.shift();
    assert.ok(step,'Unexpected query: '+sql);
    if(step.sql)assert.match(sql,step.sql);
    step.inspect?.(values,sql);
    return {rows:step.rows||[]};
  },done(){assert.equal(steps.length,0,'Unconsumed queries');}};
}

test('没有偏好记录时默认是草稿模式',async()=>{
  const cx=scripted([{sql:/FROM member_report_preferences WHERE member_id=\$1/,rows:[]}]);
  const preference=await reportPreference(cx,{id:'alice',role:'member'});
  assert.deepEqual(preference,{auto_publish:false,publish_group_id:null});
  cx.done();
});

test('开启自动发布必须选择自己可见的群组',async()=>{
  const denied=scripted([{sql:/SELECT g\.id,g\.name,g\.all_members FROM groups/}]);
  await assert.rejects(()=>setReportPreference(denied,{id:'alice',role:'member'},{auto_publish:true,publish_group_id:null}),
    /请选择自动发布到的群组/);

  // 群组不在该作者的可见范围：publicationGroups 返回空
  const outsider=scripted([{sql:/SELECT g\.id,g\.name,g\.all_members FROM groups/,rows:[]}]);
  await assert.rejects(()=>setReportPreference(outsider,{id:'alice',role:'member'},
    {auto_publish:true,publish_group_id:'12345678-89ab-4cde-8fab-0123456789ab'}),/请选择你所在的群组/);

  // 可见群组：写入偏好
  const group='12345678-89ab-4cde-8fab-0123456789ab';
  const allowed=scripted([
    {sql:/SELECT g\.id,g\.name,g\.all_members FROM groups/,rows:[{id:group,name:'部门全员',all_members:true}]},
    {sql:/INSERT INTO member_report_preferences/,inspect:values=>{assert.equal(values[1],true);assert.equal(values[2],group);},
      rows:[{auto_publish:true,publish_group_id:group}]},
  ]);
  const saved=await setReportPreference(allowed,{id:'alice',role:'member'},{auto_publish:true,publish_group_id:group});
  assert.deepEqual(saved,{auto_publish:true,publish_group_id:group});
  allowed.done();
});

test('关闭自动发布不需要群组，并把开关写成 false',async()=>{
  const cx=scripted([{sql:/INSERT INTO member_report_preferences/,inspect:values=>{assert.equal(values[1],false);assert.equal(values[2],null);},
    rows:[{auto_publish:false,publish_group_id:null}]}]);
  const saved=await setReportPreference(cx,{id:'alice',role:'member'},{auto_publish:false});
  assert.deepEqual(saved,{auto_publish:false,publish_group_id:null});
  cx.done();
});

test('查看者不能设置日报偏好',async()=>{
  await assert.rejects(()=>setReportPreference(scripted([]),{id:'bob',role:'viewer'},{auto_publish:false}),/查看者不生成日报/);
});

test('任务搜索按负责人过滤，未指派用 none 占位',async()=>{
  const seen=[];
  const cx={async query(sql,values=[]) {
    seen.push(values);
    if(/SELECT .* FROM tasks t/.test(sql)) return {rows:[]};
    return {rows:[]};
  }};
  await taskSearch(cx,{id:'alice',role:'member'},{filters:{assignee:'bob'},query:'',limit:20});
  assert.equal(seen.at(-1)[9],'bob');

  seen.length=0;
  await taskSearch(cx,{id:'alice',role:'member'},{filters:{assignee:'none'},query:'',limit:20});
  assert.equal(seen.at(-1)[9],'none');

  seen.length=0;
  await taskSearch(cx,{id:'alice',role:'member'},{filters:{},query:'',limit:20});
  assert.equal(seen.at(-1)[9],null);
});
