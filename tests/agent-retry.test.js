import test from 'node:test';
import assert from 'node:assert/strict';

// 只验证重试判定，不连数据库、不发真实请求。
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {codexRetry}=await import('../packages/domain/agent-runtime.js');

const noSleep=async()=>{};

test('429 会退避重试，成功后不再重试',async()=>{
  const seen=[];
  const request=async()=>{ seen.push(1); return {status: seen.length<3?429:200,data:{}}; };
  const result=await codexRetry(1,'http://x','/api/auth/admin',{},undefined,{request,sleep:noSleep});
  assert.equal(result.status,200);
  assert.equal(seen.length,3);
});

test('非 429 立即返回，不重试',async()=>{
  const seen=[];
  const request=async()=>{ seen.push(1); return {status:500}; };
  const result=await codexRetry(1,'http://x','/api/auth/admin',{},undefined,{request,sleep:noSleep});
  assert.equal(result.status,500);
  assert.equal(seen.length,1);
});

test('一直 429 时最多试 3 次并把最后一次结果交回',async()=>{
  const seen=[];
  const request=async()=>{ seen.push(1); return {status:429}; };
  const result=await codexRetry(1,'http://x','/api/auth/admin',{},undefined,{request,sleep:noSleep});
  assert.equal(result.status,429);
  assert.equal(seen.length,3);
});

test('返回值缺 status 时不误判为可重试',async()=>{
  const seen=[];
  const request=async()=>{ seen.push(1); return {}; };
  await codexRetry(1,'http://x','/api/auth/admin',{},undefined,{request,sleep:noSleep});
  assert.equal(seen.length,1);
});
