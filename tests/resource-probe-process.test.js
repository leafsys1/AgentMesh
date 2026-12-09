import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { probeResource, interpret } from '../packages/domain/resource-probe.js';

// Fake SSH launches the generated ProxyCommand, and exercises the actual askpass
// programs. It never opens a network connection and uses synthetic secrets only.
const fakeSsh = `#!/usr/bin/env node
const fs = require('node:fs');
const {execFileSync, spawn} = require('node:child_process');
const args = process.argv.slice(2);
const isJump = args.includes('-W');
const ask = process.env.SSH_ASKPASS;
const askValue = p => execFileSync(ask, [p], {encoding:'utf8'});
const keyIndex = args.indexOf('-i');
const key = keyIndex < 0 ? null : fs.readFileSync(args[keyIndex + 1], 'utf8');
const keyMode = keyIndex < 0 ? null : fs.statSync(args[keyIndex + 1]).mode & 0o777;
const record = {isJump, args, ask, dirMode: fs.statSync(require('node:path').dirname(ask)).mode & 0o777,
  askMode: fs.statSync(ask).mode & 0o777, password: askValue('Password:'),
  passphrase: askValue('Enter passphrase for key:'), key, keyMode};
fs.appendFileSync(process.env.TEST_REPORT, JSON.stringify(record) + '\\n');
if (process.env.TEST_HANG === 'yes') { spawn('sleep', ['30'], {stdio:'inherit'}); setTimeout(() => {}, 30000); }
else if (process.env.TEST_FAIL === 'yes') { console.error('Permission denied synthetic-password secret-phrase'); process.exit(255); }
else {
  const proxy = args.find(a => a.startsWith('ProxyCommand='));
  if (proxy) execFileSync('/bin/sh', ['-c', proxy.slice('ProxyCommand='.length)], {stdio:'inherit'});
  if (!isJump) console.log('| 0 910B | OK | 0 |\\n| 0 | 0000:C1:00.0 | 0 0 / 0 10 / 20 |');
}
`;

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "probe test's "));
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'ssh'), fakeSsh, { mode: 0o700 });
  const original = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TEST_REPORT: process.env.TEST_REPORT,
    TEST_HANG: process.env.TEST_HANG, TEST_FAIL: process.env.TEST_FAIL };
  process.env.PATH = bin + ':' + (original.PATH || '/usr/bin:/bin');
  process.env.TMPDIR = root;
  process.env.TEST_REPORT = path.join(root, 'report');
  delete process.env.TEST_HANG;
  delete process.env.TEST_FAIL;
  return { root, report: process.env.TEST_REPORT, async cleanup() {
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  } };
}
const modes = {
  password: { password: 'target-password' },
  key: { private_key: 'target-private-key', private_key_passphrase: 'target-phrase' },
  both: { password: 'target-password', private_key: 'target-private-key', private_key_passphrase: 'target-phrase' },
};

test('all per-hop password/key/both combinations use isolated askpass and cleanup', async () => {
  const ctx = await setup();
  try {
    for (const [targetMode, target] of Object.entries(modes)) {
      for (const [jumpMode, jump] of Object.entries(modes)) {
        await writeFile(ctx.report, '');
        const credentials = { ...target, jump_password: jump.password?.replace('target', 'jump'),
          jump_private_key: jump.private_key?.replace('target', 'jump'),
          jump_private_key_passphrase: jump.private_key_passphrase?.replace('target', 'jump') };
        const result = await probeResource({ ip_address: 'node.example', account_name: 'worker', jump_host: 'bastion.example',
          jump_account: 'jumper', jump_port: 2222 }, credentials, { knownHosts: path.join(ctx.root, 'known hosts'), timeout: 5000 });
        assert.equal(result.state, 'idle', `${targetMode}/${jumpMode}: ${result.message}`);
        const records = (await readFile(ctx.report, 'utf8')).trim().split('\n').map(JSON.parse);
        assert.equal(records.length, 2);
        const outer = records.find(r => !r.isJump), inner = records.find(r => r.isJump);
        for (const record of records) {
          assert.equal(record.dirMode, 0o700);
          assert.equal(record.askMode, 0o700);
          assert.ok(record.args.includes('StrictHostKeyChecking=accept-new'));
          for (const secret of Object.values(credentials).filter(Boolean)) assert.ok(!JSON.stringify(record.args).includes(secret));
          await assert.rejects(stat(path.dirname(record.ask)), { code: 'ENOENT' });
        }
        assert.equal(outer.password, credentials.password || '');
        assert.equal(inner.password, credentials.jump_password || '');
        assert.equal(outer.passphrase, credentials.private_key_passphrase || '');
        assert.equal(inner.passphrase, credentials.jump_private_key_passphrase || '');
        assert.equal(outer.key, credentials.private_key ? credentials.private_key + '\n' : null);
        assert.equal(inner.key, credentials.jump_private_key ? credentials.jump_private_key + '\n' : null);
        if (outer.key) assert.equal(outer.keyMode, 0o600);
        if (inner.key) assert.equal(inner.keyMode, 0o600);
      }
    }
    await writeFile(ctx.report, '');
    const direct = await probeResource({ ip_address: 'localhost' }, { password: 'target-password' }, { timeout: 5000 });
    assert.equal(direct.state, 'idle');
    const record = JSON.parse((await readFile(ctx.report, 'utf8')).trim());
    assert.equal(record.password, 'target-password');
    assert.ok(record.args.includes('PubkeyAuthentication=no'));
    assert.ok(!record.args.some(arg => arg.startsWith('ProxyCommand=')));
  } finally { await ctx.cleanup(); }
});

test('unsafe addresses rejected before process execution', async () => {
  for (const resource of [
    { ip_address: 'x;touch /tmp/evil' }, { ip_address: '-oProxyCommand=evil' },
    { ip_address: 'safe', account_name: 'x$(touch evil)' }, { ip_address: 'safe', jump_host: 'evil%h' },
    { ip_address: 'safe', jump_host: 'safe', jump_account: 'a;evil' }, { ip_address: 'safe', port: 65536 },
  ]) assert.equal((await probeResource(resource, { password: 'pw', jump_password: 'pw' })).state, 'unreachable');
});

test('timeout kills process group, reports timeout, and removes credentials', async () => {
  const ctx = await setup();
  try {
    process.env.TEST_HANG = 'yes';
    const start = Date.now();
    const result = await probeResource({ ip_address: 'localhost' }, { private_key: 'key-test', private_key_passphrase: 'pass-test' }, { timeout: 400 });
    assert.equal(result.timedOut, true);
    assert.match(result.message, /^采集超时/);
    assert.ok(Date.now() - start < 5000);
    const record = JSON.parse((await readFile(ctx.report, 'utf8')).trim());
    await assert.rejects(stat(path.dirname(record.ask)), { code: 'ENOENT' });
  } finally { await ctx.cleanup(); }
});

test('failure messages are helpful, do not show command echo, and redact credentials', async () => {
  assert.match(interpret({ error: new Error('Command failed: ssh secret'), timedOut: true, timeout: 60000 }).message, /^采集超时：60 秒/);
  assert.match(interpret({ error: new Error(), stderr: 'Permission denied' }).message, /^登录被拒绝/);
  assert.match(interpret({ error: new Error(), stderr: 'Connection timed out' }).message, /^连不上目标机/);
  assert.equal(interpret({ error: new Error('Command failed: ssh secret') }).message, '采集失败：ssh 非零退出且没有输出');
  const ctx = await setup();
  try {
    process.env.TEST_FAIL = 'yes';
    const result = await probeResource({ ip_address: 'localhost' },
      { password: 'synthetic-password', private_key: 'fakekey', private_key_passphrase: 'secret-phrase' }, { timeout: 5000 });
    assert.match(result.message, /^登录被拒绝/);
    assert.doesNotMatch(result.message, /synthetic-password|secret-phrase/);
  } finally { await ctx.cleanup(); }
});
