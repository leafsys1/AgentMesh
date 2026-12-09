import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resourceRequestFingerprint, saveResourcePassword, readResourcePassword, saveJumpPassword, readJumpPassword,
  saveResourcePrivateKey, readResourcePrivateKey, saveJumpPrivateKey, readJumpPrivateKey,
  saveResourceKeyPassphrase, readResourceKeyPassphrase, saveJumpKeyPassphrase, readJumpKeyPassphrase,
} from '../packages/domain/resource-passwords.js';
import { resourceCredentials, probeOne } from '../packages/domain/resource-probe.js';

function memoryDb() {
  const rows = new Map();
  const updates = [];
  return { rows, updates, async query(sql, values = []) {
    const table = /(?:INTO|FROM) (resource_[a-z_]+)/.exec(sql)?.[1];
    const key = table + ':' + values[0];
    if (sql.startsWith('INSERT INTO resource_') && table !== 'resource_cards') { rows.set(key, values[1]); return { rows: [] }; }
    if (sql.startsWith('DELETE FROM resource_') && table !== 'resource_cards') { rows.delete(key); return { rows: [] }; }
    if (sql.startsWith('SELECT sealed_password')) return { rows: rows.has(key) ? [{ sealed_password: rows.get(key) }] : [] };
    if (sql.includes('FROM resources WHERE')) return { rows: [{ id: values[0], ip_address: 'localhost', cards: [] }] };
    if (sql.startsWith('UPDATE resources')) updates.push(values);
    return { rows: [] };
  } };
}
const types = [
  ['password', 'resource_passwords', saveResourcePassword, readResourcePassword],
  ['jump_password', 'resource_jump_passwords', saveJumpPassword, readJumpPassword],
  ['private_key', 'resource_private_keys', saveResourcePrivateKey, readResourcePrivateKey],
  ['jump_private_key', 'resource_jump_private_keys', saveJumpPrivateKey, readJumpPrivateKey],
  ['private_key_passphrase', 'resource_private_key_passphrases', saveResourceKeyPassphrase, readResourceKeyPassphrase],
  ['jump_private_key_passphrase', 'resource_jump_private_key_passphrases', saveJumpKeyPassphrase, readJumpKeyPassphrase],
];

test('all secrets encrypted separately; ciphertext is bound to type and resource ID', async () => {
  const original = process.env.HUB_RESOURCE_CREDENTIAL_KEY;
  process.env.HUB_RESOURCE_CREDENTIAL_KEY = 'ab'.repeat(32);
  try {
    const db = memoryDb();
    for (const [field, table, save, read] of types) {
      const secret = `test secret ${field}`;
      await save(db, 'one', secret);
      assert.equal(await read(db, 'one'), secret);
      assert.ok(!db.rows.get(table + ':one').includes(secret));
      await save(db, 'one', undefined);
      assert.equal(await read(db, 'one'), secret);
    }
    const all = await resourceCredentials(db, 'one');
    for (const [field] of types) assert.equal(all[field], `test secret ${field}`);
    // Every cross-scope substitution, and a cross-resource substitution, must fail authentication.
    for (const [, source] of types) for (const [, destination, , read] of types) {
      if (source === destination) continue;
      const old = db.rows.get(destination + ':one');
      db.rows.set(destination + ':one', db.rows.get(source + ':one'));
      await assert.rejects(() => read(db, 'one'), { code: 'RESOURCE_CREDENTIALS_UNAVAILABLE' });
      db.rows.set(destination + ':one', old);
    }
    for (const [, table, , read] of types) {
      db.rows.set(table + ':two', db.rows.get(table + ':one'));
      await assert.rejects(() => read(db, 'two'), { code: 'RESOURCE_CREDENTIALS_UNAVAILABLE' });
    }
    for (const [, , save, read] of types) { await save(db, 'one', null); assert.equal(await read(db, 'one'), null); }
  } finally {
    if (original === undefined) delete process.env.HUB_RESOURCE_CREDENTIAL_KEY; else process.env.HUB_RESOURCE_CREDENTIAL_KEY = original;
  }
});

test('request fingerprint HMACs all six secret fields without changing null or ordinary fields', () => {
  const original = process.env.HUB_RESOURCE_CREDENTIAL_KEY;
  process.env.HUB_RESOURCE_CREDENTIAL_KEY = 'cd'.repeat(32);
  try {
    const input = Object.fromEntries(types.map(([field]) => [field, 'shared-secret']));
    input.label = 'visible';
    const fingerprint = resourceRequestFingerprint(input);
    for (const [field] of types) { assert.match(fingerprint[field], /^[0-9a-f]{64}$/); assert.notEqual(fingerprint[field], input[field]); }
    assert.equal(fingerprint.label, input.label);
    assert.equal(resourceRequestFingerprint({ private_key: null }).private_key, null);
    assert.deepEqual(resourceRequestFingerprint(input), fingerprint);
  } finally {
    if (original === undefined) delete process.env.HUB_RESOURCE_CREDENTIAL_KEY; else process.env.HUB_RESOURCE_CREDENTIAL_KEY = original;
  }
});

test('probeOne retries only timeout, waits 2 seconds, and records final result once', async () => {
  const db = memoryDb();
  let calls = 0;
  const waits = [];
  const result = await probeOne(db, 'r', { probe: async () => ++calls === 1
    ? { state: 'unreachable', timedOut: true, message: 'timeout' } : { state: 'idle', cards: [] },
  wait: async ms => waits.push(ms) });
  assert.equal(result.state, 'idle');
  assert.equal(calls, 2);
  assert.deepEqual(waits, [2000]);
  assert.equal(db.updates.length, 1);
  assert.equal(db.updates[0][1], 'idle');
  calls = 0;
  await probeOne(db, 'r', { probe: async () => { calls++; return { state: 'unreachable', timedOut: false }; },
    wait: async () => assert.fail('must not retry') });
  assert.equal(calls, 1);
});
