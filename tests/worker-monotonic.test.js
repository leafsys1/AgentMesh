import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// 巡检节流必须用单调时钟：系统时间回拨时 Date.now() 会倒退，巡检会停摆。
const source=await readFile(new URL('../apps/worker/index.js',import.meta.url),'utf8');

test('巡检节流不依赖 Date.now()',()=>{
  const lane=source.slice(source.indexOf('async function runLane'),source.indexOf('try {await Promise.all('));
  // 只看代码行，注释里提到 Date.now() 是说明，不算违规。
  const code=lane.split('\n').filter(line=>!line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code,/Date\.now\(\)/,'runLane 里不应再用 Date.now() 节流');
  assert.match(lane,/monotonic\(\)>upkeep/);
});

test('通知邮件没有专用发信账号时回退到管理员发信账号',()=>{
  assert.match(source,/process\.env\.HUB_SMTP_URL\|\|process\.env\.HUB_ADMIN_SMTP_URL/);
  assert.match(source,/process\.env\.HUB_SMTP_FROM\|\|process\.env\.HUB_ADMIN_SMTP_FROM/);
  assert.match(source,/sendMail\(\{from:smtpFrom,/);
});
