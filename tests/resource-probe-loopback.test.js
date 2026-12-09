import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import { probeResource } from '../packages/domain/resource-probe.js';

async function loopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitForServer(child, port) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('local sshd exited before listening');
    if (await new Promise(resolve => {
      const socket = connect({ port, host: '127.0.0.1' });
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    })) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('local sshd did not listen');
}

test('real OpenSSH loopback: encrypted keys, jump proxy, and changed host-key rejection', { timeout: 20000 }, async t => {
  try {
    await access('/usr/sbin/sshd', constants.X_OK);
    await access('/usr/bin/ssh-keygen', constants.X_OK);
    await access('/usr/bin/ssh', constants.X_OK);
    await access('/run/sshd', constants.X_OK);
  } catch { return t.skip('OpenSSH server/client/keygen or privilege-separation directory unavailable'); }
  const root = await mkdtemp(path.join(tmpdir(), "probe loopback '% "));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  let child;
  let logs = '';
  try {
    const hostKey = path.join(root, 'host');
    const userKey = path.join(root, 'identity');
    const authKeys = path.join(root, 'authorized_keys');
    const knownHosts = path.join(root, 'known hosts');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'loopback-phrase', '-f', userKey]);
    const publicKey = await readFile(userKey + '.pub', 'utf8');
    await writeFile(authKeys, publicKey, { mode: 0o600 });
    const port = await loopbackPort();
    const config = path.join(root, 'sshd_config');
    // sshd config paths require quoting when they contain spaces.
    await writeFile(config, `Port ${port}\nListenAddress 127.0.0.1\nHostKey "${hostKey}"\nPidFile "${path.join(root, 'pid')}"\nAuthorizedKeysFile "${authKeys.replace(/%/g, '%%')}"\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nUsePAM no\nAllowTcpForwarding yes\nLogLevel ERROR\n`);
    child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    child.stderr.on('data', chunk => { logs += chunk.toString(); });
    try { await waitForServer(child, port); }
    catch (error) {
      if (child.exitCode !== null && /privilege separation|permission denied|operation not permitted/i.test(logs))
        return t.skip('Local sshd cannot run in this environment');
      throw error;
    }
    const credentials = { private_key: await readFile(userKey, 'utf8'), private_key_passphrase: 'loopback-phrase',
      jump_private_key: await readFile(userKey, 'utf8'), jump_private_key_passphrase: 'loopback-phrase',
      password: 'unused-target-password', jump_password: 'unused-jump-password' };
    const username = userInfo().username;
    const resource = { ip_address: '127.0.0.1', account_name: username, port,
      jump_host: '127.0.0.1', jump_account: username, jump_port: port };
    const options = { knownHosts, timeout: 7000, command: "printf '| 0 910B | OK | 0 |\\n| 0 | 0000:C1:00.0 | 0 0 / 0 10 / 20 |\\n'" };
    const result = await probeResource(resource, credentials, options);
    assert.equal(result.state, 'idle', `${result.message || ''}; sshd: ${logs}`);
    assert.ok((await readFile(knownHosts, 'utf8')).includes('ssh-ed25519'));
    // Replace the trusted host key with a different valid public key.
    await writeFile(knownHosts, `[127.0.0.1]:${port} ${publicKey}`);
    const rejected = await probeResource({ ...resource, jump_host: null }, credentials, options);
    assert.equal(rejected.state, 'unreachable');
    assert.match(rejected.message, /host key|identification has changed/i);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      await closed;
    }
    if (previousTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmpdir;
    await rm(root, { recursive: true, force: true });
  }
});
