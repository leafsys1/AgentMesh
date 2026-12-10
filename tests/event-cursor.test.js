import test from 'node:test';
import assert from 'node:assert/strict';

// 只用纯函数，不连数据库。
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';

const {eventStartCursor,eventNeedsResync,RESYNC_GAP}=await import('../packages/domain/journal.js');

test('新连接（没有游标）从当前队尾开始，不重放历史事件',()=>{
  assert.equal(eventStartCursor(undefined,6127),6127);
  assert.equal(eventStartCursor(null,6127),6127);
  assert.equal(eventStartCursor('',0),0);
});

test('断线重连带 Last-Event-ID 时按该游标增量补齐',()=>{
  assert.equal(eventStartCursor('380',6127),380);
  assert.equal(eventStartCursor('0',6127),0);
});

test('游标异常时退回队尾，不会把整段历史重放出去',()=>{
  assert.equal(eventStartCursor('-5',6127),6127);
  assert.equal(eventStartCursor('not-a-number',6127),6127);
  assert.equal(eventStartCursor('1.5',6127),6127);
});

test('落后超过阈值才要求全量重取一次',()=>{
  assert.equal(eventNeedsResync(6100,6127),false);
  assert.equal(eventNeedsResync(6127-RESYNC_GAP,6127),false);
  assert.equal(eventNeedsResync(6127-RESYNC_GAP-1,6127),true);
  assert.equal(eventNeedsResync(0,6127),true);
});
