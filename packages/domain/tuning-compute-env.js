/**
 * Zero-Leak Compute Pool Credential Provisioner for Tuning & A2A Workflows.
 *
 * Bridges AgentMesh's encrypted compute resource pool (`resources` + `resource_passwords` /
 * `resource_jump_passwords` / private keys) directly into each authorized workflow branch's
 * CodexWeb workspace (`<session_project_path>/.am-compute/`) WITHOUT ever placing plaintext
 * passwords or private keys into LLM prompts, MCP tool outputs, CodexWeb chat transcripts,
 * `tuning_dispatches`, `tuning_events`, or Git repositories.
 */
import { createHash } from 'node:crypto';
import { many, one } from '../database/index.js';
import {
  readJumpKeyPassphrase,
  readJumpPassword,
  readJumpPrivateKey,
  readResourceKeyPassphrase,
  readResourcePassword,
  readResourcePrivateKey,
} from './resource-passwords.js';
import { openCodexWebSession } from './codexweb-adapter.js';

export const COMPUTE_ENV_DIR_NAME = '.am-compute';

/**
 * Check whether `memberId` is authorized under AgentMesh's native `resource_credential_policy_groups`
 * (or is an active `owner`/`admin`), matching `packages/domain/admin.js` strictly.
 */
export async function isMemberComputeCredentialAllowed(cx, memberId) {
  const mid = String(memberId || '').trim();
  if (!mid) return false;
  try {
    await cx.query('SELECT singleton FROM resource_credential_policy WHERE singleton FOR SHARE');
  } catch {
    // Older/minimal dev schemas without policy singleton table still check member role below
  }
  const row = await one(
    `SELECT m.id, m.role,
       (m.role IN ('owner','admin') OR EXISTS (
         SELECT 1 FROM resource_credential_policy_groups p
         JOIN groups g ON g.id = p.group_id
         WHERE g.all_members OR EXISTS (
           SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.member_id = m.id
         )
       )) AS can_copy
     FROM members m
     WHERE m.id = $1 AND m.active AND m.deleted_at IS NULL
     FOR SHARE OF m`,
    [mid],
    cx,
  ).catch(() => null);
  return Boolean(row?.can_copy);
}

/**
 * Resolve ONLY the candidate compute resources selected on `workflow.candidate_resources_json`
 * (least-privilege scoped to this workflow) and decrypt their SSH/bastion credentials in memory.
 *
 * Enforces dual authorization: BOTH `workflow.created_by` AND `targetMemberId` (the branch executor)
 * must be permitted by AgentMesh's compute credential policy.
 */
export async function resolveAuthorizedWorkflowComputePool(cx, workflow, targetMemberId) {
  const cands = Array.isArray(workflow?.candidate_resources_json) ? workflow.candidate_resources_json : [];
  if (!cands.length) {
    return {
      allowed: true,
      empty: true,
      resources_count: 0,
      auth_ready_count: 0,
      digest: '',
      safe_manifest: [],
      sealed_entries: [],
    };
  }

  const ownerId = String(workflow.created_by || '').trim();
  const execId = String(targetMemberId || ownerId).trim();
  const ownerAllowed = await isMemberComputeCredentialAllowed(cx, ownerId);
  if (!ownerAllowed) {
    return {
      allowed: false,
      empty: false,
      reason: `工作流创建人 @${ownerId} 暂无计算资源池凭据访问权限`,
      resources_count: 0,
      auth_ready_count: 0,
      digest: '',
      safe_manifest: [],
      sealed_entries: [],
    };
  }
  if (execId && execId !== ownerId) {
    const execAllowed = await isMemberComputeCredentialAllowed(cx, execId);
    if (!execAllowed) {
      return {
        allowed: false,
        empty: false,
        reason: `分支执行成员 @${execId} 暂无计算资源池凭据访问权限（请在 AgentMesh「成员与设置 → 凭据权限」授予权限）`,
        resources_count: 0,
        auth_ready_count: 0,
        digest: '',
        safe_manifest: [],
        sealed_entries: [],
      };
    }
  }

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const candIds = [...new Set(cands.map(c => String(c?.resource_id || '').trim()).filter(id => uuidRe.test(id)))];
  const candLabels = [...new Set(cands.map(c => String(c?.label || '').trim()).filter(Boolean))];
  const candNodes = [...new Set(cands.map(c => String(c?.node || '').trim()).filter(Boolean))];

  const rows = await many(
    `SELECT id, label, node, cards, tags, ip_address, port, account_name,
            jump_host, jump_port, jump_account, health_state, notes
     FROM resources
     WHERE ($1::uuid[] <> '{}'::uuid[] AND id = ANY($1::uuid[]))
        OR ($2::text[] <> '{}'::text[] AND label = ANY($2::text[]))
        OR ($3::text[] <> '{}'::text[] AND node = ANY($3::text[]))`,
    [candIds, candLabels, candNodes],
    cx,
  );
  const byId = new Map(rows.map(r => [String(r.id), r]));
  const byLabel = new Map(rows.map(r => [String(r.label), r]));
  const byNode = new Map(rows.map(r => [String(r.node), r]));

  const ordered = [];
  const seen = new Set();
  for (const c of cands) {
    const rid = String(c?.resource_id || '').trim();
    const lbl = String(c?.label || '').trim();
    const nd = String(c?.node || '').trim();
    const hit = (rid && byId.get(rid)) || (lbl && byLabel.get(lbl)) || (nd && byNode.get(nd)) || null;
    if (!hit || seen.has(hit.id)) continue;
    seen.add(hit.id);
    ordered.push({ cand: c, row: hit });
  }

  const safeManifest = [];
  const sealedEntries = [];
  const digestHash = createHash('sha256');
  digestHash.update(`wf:${workflow.id}:exec:${execId}:v1\0`);

  for (const { cand, row } of ordered) {
    let password = null;
    let jump_password = null;
    let private_key = null;
    let jump_private_key = null;
    let private_key_passphrase = null;
    let jump_private_key_passphrase = null;
    try {
      password = await readResourcePassword(cx, row.id);
      jump_password = await readJumpPassword(cx, row.id);
      private_key = await readResourcePrivateKey(cx, row.id);
      jump_private_key = await readJumpPrivateKey(cx, row.id);
      private_key_passphrase = await readResourceKeyPassphrase(cx, row.id);
      jump_private_key_passphrase = await readJumpKeyPassphrase(cx, row.id);
    } catch {
      // If encryption key is unavailable in a minimal dev container, skip secrets gracefully
    }

    const host = String(row.ip_address || '').trim();
    const port = Number(row.port || 22);
    const account = String(row.account_name || 'root').trim();
    const jumpHost = String(row.jump_host || '').trim() || null;
    const jumpPort = jumpHost ? Number(row.jump_port || 22) : null;
    const jumpAccount = jumpHost ? String(row.jump_account || 'root').trim() : null;
    const hasTargetAuth = Boolean(password || private_key);
    const hasJumpAuth = !jumpHost || Boolean(jump_password || jump_private_key);
    const authReady = Boolean(host && hasTargetAuth && hasJumpAuth);

    const authMethods = [
      password ? 'password' : null,
      private_key ? 'private_key' : null,
      jumpHost ? (jump_private_key ? 'jump_private_key' : jump_password ? 'jump_password' : 'jump_missing_auth') : null,
    ].filter(Boolean);

    const safeEntry = {
      resource_id: row.id,
      label: row.label,
      node: row.node,
      chip: String(cand?.chip || ''),
      cards: Array.isArray(row.cards) ? row.cards : [],
      host,
      port,
      account,
      has_jump: Boolean(jumpHost),
      ...(jumpHost ? { jump_host: jumpHost, jump_port: jumpPort, jump_account: jumpAccount } : {}),
      health_state: row.health_state || 'unknown',
      auth_ready: authReady,
      auth_methods: authMethods,
    };
    safeManifest.push(safeEntry);

    const sealedEntry = {
      ...safeEntry,
      credentials: {
        password: password || null,
        jump_password: jump_password || null,
        private_key: private_key || null,
        jump_private_key: jump_private_key || null,
        private_key_passphrase: private_key_passphrase || null,
        jump_private_key_passphrase: jump_private_key_passphrase || null,
      },
    };
    sealedEntries.push(sealedEntry);

    digestHash.update(JSON.stringify([
      row.id, row.label, host, port, account, jumpHost, jumpPort, jumpAccount,
      password || '', jump_password || '', private_key || '', jump_private_key || '',
      private_key_passphrase || '', jump_private_key_passphrase || '',
    ]));
  }

  const authReadyCount = safeManifest.filter(x => x.auth_ready).length;
  if (authReadyCount > 0) {
    await cx.query(
      `INSERT INTO audit(actor, action, target, result) VALUES($1, 'tuning_compute_credentials_provisioned', $2, 'committed')`,
      [execId, `${workflow.id}:${authReadyCount}`],
    ).catch(() => {});
  }

  return {
    allowed: true,
    empty: false,
    resources_count: safeManifest.length,
    auth_ready_count: authReadyCount,
    digest: digestHash.digest('hex').slice(0, 24),
    safe_manifest: safeManifest,
    sealed_entries: sealedEntries,
  };
}

/**
 * Self-contained, zero-dependency Node.js CLI helper written to `<task_dir>/.am-compute/am-ssh.mjs`.
 * Mirrors `packages/domain/resource-probe.js`:
 *   - Uses `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` + `ProxyCommand` (never passes passwords in argv)
 *   - Uses `-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=<dir>/known_hosts`
 *   - Enforces `0700`/`0600` permissions on `.am-compute` and `pool.json`
 *   - Scrubs ALL secrets from stdout/stderr (`[REDACTED]`) before output reaches the LLM
 *   - Supports `--list`, remote exec (`<target> -- <cmd>`), `--upload <local> <remote>`, `--download <remote> <local>`
 */
export function buildAmSshHelperScript() {
  return `#!/usr/bin/env node
/**
 * AgentMesh Managed Compute-Pool SSH/SCP Helper (auto-provisioned, zero-leak).
 * NEVER print or read pool.json directly; always invoke this helper:
 *   node .am-compute/am-ssh.mjs --list
 *   node .am-compute/am-ssh.mjs BAAI-178 -- "hostname && npu-smi info"
 *   node .am-compute/am-ssh.mjs BAAI-178 --upload ./local.py /tmp/remote.py
 *   node .am-compute/am-ssh.mjs BAAI-178 --download /tmp/out.json ./out.json
 */
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POOL_PATH = path.join(HERE, 'pool.json');
const KNOWN_HOSTS = path.join(HERE, 'known_hosts');

const shellQuote = v => "'" + String(v).replace(/'/g, "'\\\\''") + "'";
const sshConfigQuote = v => '"' + String(v).replace(/%/g, '%%').replace(/[\\\\"]/g, '\\\\$&') + '"';

function validAddr({ host, port, account }) {
  return typeof account === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.@-]*\\$?$/.test(account)
    && typeof host === 'string' && host.length > 0 && !host.includes('%')
    && (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host) || isIP(host) === 6)
    && Number.isInteger(port) && port > 0 && port <= 65535;
}

function buildRedactor(allResources) {
  const raw = [];
  for (const r of allResources) {
    for (const v of Object.values(r?.credentials || {})) {
      if (typeof v === 'string' && v.length > 0) {
        raw.push(v);
        if (v.includes('\\n')) {
          for (const ln of v.split(/\\r?\\n/)) {
            if (ln.length >= 8) raw.push(ln);
          }
        }
      }
    }
  }
  const secrets = [...new Set(raw)].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text ?? '');
    for (const s of secrets) out = out.split(s).join('[REDACTED]');
    return out;
  };
}

function sshOptions(keyFile, password) {
  const methods = [keyFile && 'publickey', password && 'password,keyboard-interactive'].filter(Boolean).join(',');
  return [
    '-F', '/dev/null',
    '-o', 'BatchMode=no',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=' + sshConfigQuote(KNOWN_HOSTS),
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=6',
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none',
    '-o', 'PubkeyAuthentication=' + (keyFile ? 'yes' : 'no'),
    ...(methods ? ['-o', 'PreferredAuthentications=' + methods] : []),
    ...(keyFile ? ['-i', keyFile] : []),
  ];
}

async function prepareHop(dir, name, password, key, passphrase) {
  const pwFile = path.join(dir, name + '-pw');
  const ppFile = path.join(dir, name + '-pp');
  const askpass = path.join(dir, name + '-askpass');
  await writeFile(pwFile, password || '', { mode: 0o600 });
  await writeFile(ppFile, passphrase || '', { mode: 0o600 });
  await writeFile(
    askpass,
    '#!/bin/sh\\ncase "$1" in\\n  *assphrase*) exec cat < ' + shellQuote(ppFile) + ' ;;\\n  *) exec cat < ' + shellQuote(pwFile) + ' ;;\\nesac\\n',
    { mode: 0o700 },
  );
  let keyFile = null;
  if (key) {
    keyFile = path.join(dir, name + '-key');
    await writeFile(keyFile, key.endsWith('\\n') ? key : key + '\\n', { mode: 0o600 });
  }
  return { askpass, keyFile };
}

function selectResource(resources, selector) {
  const q = String(selector || '').trim();
  if (!q) return null;
  const ql = q.toLowerCase();
  return resources.find(r => String(r.resource_id || '').toLowerCase() === ql)
    || resources.find(r => String(r.label || '').toLowerCase() === ql)
    || resources.find(r => String(r.label || '').toLowerCase().startsWith(ql))
    || resources.find(r => String(r.label || '').toLowerCase().includes(ql))
    || resources.find(r => String(r.account || '').toLowerCase().includes(ql))
    || resources.find(r => String(r.host || '').toLowerCase() === ql)
    || null;
}

async function main() {
  await chmod(HERE, 0o700).catch(() => {});
  await chmod(POOL_PATH, 0o600).catch(() => {});
  const pool = JSON.parse(await readFile(POOL_PATH, 'utf8'));
  const resources = Array.isArray(pool?.resources) ? pool.resources : [];
  const redact = buildRedactor(resources);

  const args = process.argv.slice(2);
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log([
      'Usage:',
      '  node .am-compute/am-ssh.mjs --list',
      '  node .am-compute/am-ssh.mjs <label|resource_id> [--timeout <sec>] -- "<command>"',
      '  node .am-compute/am-ssh.mjs <label|resource_id> --upload <localPath> <remotePath>',
      '  node .am-compute/am-ssh.mjs <label|resource_id> --download <remotePath> <localPath>',
    ].join('\\n'));
    process.exit(0);
  }

  if (args[0] === '--list' || args[0] === '--manifest') {
    const safe = resources.map(({ credentials: _c, ...rest }) => rest);
    console.log(JSON.stringify({
      workflow_id: pool.workflow_id,
      task_number: pool.task_number,
      branch_key: pool.branch_key,
      provisioned_at: pool.provisioned_at,
      resources: safe,
    }, null, 2));
    process.exit(0);
  }

  const selector = args[0];
  const rest = args.slice(1);
  const res = selectResource(resources, selector);
  if (!res) {
    console.error('am-ssh: 未在当前任务的授权候选资源池中匹配到主机 "' + selector + '"。请运行 --list 查看可用清单。');
    process.exit(2);
  }
  if (!res.auth_ready) {
    console.error('am-ssh: 主机 "' + res.label + '" 在 AgentMesh 资源池中缺少登录地址或认证凭据。');
    process.exit(3);
  }

  const target = { host: String(res.host || '').trim(), port: Number(res.port || 22), account: String(res.account || 'root').trim() };
  if (!validAddr(target)) {
    console.error('am-ssh: 目标地址、端口或账号格式无效。');
    process.exit(3);
  }
  const jump = res.has_jump && res.jump_host
    ? { host: String(res.jump_host).trim(), port: Number(res.jump_port || 22), account: String(res.jump_account || 'root').trim() }
    : null;
  if (jump && !validAddr(jump)) {
    console.error('am-ssh: 跳板机地址、端口或账号格式无效。');
    process.exit(3);
  }

  let mode = 'exec';
  let timeoutSec = 0;
  let uploadPaths = null;
  let downloadPaths = null;
  let cmdParts = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') { cmdParts = rest.slice(i + 1); break; }
    if (a === '--timeout' && rest[i + 1]) { timeoutSec = Math.max(0, Number(rest[++i]) || 0); continue; }
    if (a === '--upload' && rest[i + 1] && rest[i + 2]) { mode = 'upload'; uploadPaths = [rest[++i], rest[++i]]; break; }
    if (a === '--download' && rest[i + 1] && rest[i + 2]) { mode = 'download'; downloadPaths = [rest[++i], rest[++i]]; break; }
    cmdParts.push(a);
  }
  if (mode === 'exec' && !cmdParts.length) {
    console.error('am-ssh: 请提供要执行的远端命令，例如: node .am-compute/am-ssh.mjs BAAI-178 -- "hostname"');
    process.exit(2);
  }

  const creds = res.credentials || {};
  const tempBase = tmpdir().includes('%') ? '/tmp' : tmpdir();
  const dir = await mkdtemp(path.join(tempBase, 'am-ssh-'));
  try {
    const targetHop = await prepareHop(dir, 'target', creds.password, creds.private_key, creds.private_key_passphrase);
    const opts = sshOptions(targetHop.keyFile, creds.password);
    if (jump) {
      const jumpHop = await prepareHop(dir, 'jump', creds.jump_password, creds.jump_private_key, creds.jump_private_key_passphrase);
      const proxyFile = path.join(dir, 'proxy.sh');
      const proxyArgs = [
        'ssh', ...sshOptions(jumpHop.keyFile, creds.jump_password),
        '-p', String(jump.port), '-l', jump.account,
        '-W', '[' + target.host + ']:' + target.port, jump.host,
      ];
      await writeFile(
        proxyFile,
        '#!/bin/sh\\nSSH_ASKPASS=' + shellQuote(jumpHop.askpass) + '; export SSH_ASKPASS\\nSSH_ASKPASS_REQUIRE=force; export SSH_ASKPASS_REQUIRE\\nDISPLAY=:0; export DISPLAY\\nexec ' + proxyArgs.map(shellQuote).join(' ') + '\\n',
        { mode: 0o700 },
      );
      opts.push('-o', 'ProxyCommand=' + shellQuote(proxyFile).replace(/%/g, '%%'));
    }

    const env = {
      ...process.env,
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      SSH_ASKPASS: targetHop.askpass,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: ':0',
    };
    delete env.SSHPASS;
    delete env.HUB_RESOURCE_CREDENTIAL_KEY;

    let bin = 'ssh';
    let spawnArgs;
    if (mode === 'upload') {
      bin = 'scp';
      spawnArgs = ['-r', '-P', String(target.port), ...opts, uploadPaths[0], target.account + '@' + target.host + ':' + uploadPaths[1]];
    } else if (mode === 'download') {
      bin = 'scp';
      spawnArgs = ['-r', '-P', String(target.port), ...opts, target.account + '@' + target.host + ':' + downloadPaths[0], downloadPaths[1]];
    } else {
      const remoteCmd = cmdParts.length === 1 ? cmdParts[0] : cmdParts.join(' ');
      spawnArgs = ['-p', String(target.port), ...opts, '-l', target.account, target.host, remoteCmd];
    }

    const exitCode = await new Promise((resolve) => {
      const child = spawn(bin, spawnArgs, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let timer = null;
      if (timeoutSec > 0) {
        timer = setTimeout(() => {
          try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { child.kill('SIGKILL'); }
          process.stderr.write('\\nam-ssh: command timed out after ' + timeoutSec + 's\\n');
        }, timeoutSec * 1000);
      }
      child.stdout.on('data', chunk => process.stdout.write(redact(chunk.toString('utf8'))));
      child.stderr.on('data', chunk => process.stderr.write(redact(chunk.toString('utf8'))));
      child.on('error', err => {
        if (timer) clearTimeout(timer);
        process.stderr.write(redact('am-ssh error: ' + err.message + '\\n'));
        resolve(127);
      });
      child.on('close', (code, sig) => {
        if (timer) clearTimeout(timer);
        resolve(typeof code === 'number' ? code : (sig ? 128 : 1));
      });
    });
    process.exit(exitCode);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  process.stderr.write('am-ssh fatal: ' + (err?.message || String(err)) + '\\n');
  process.exit(1);
});
`;
}

async function ensureRemoteDirChain(client, relDir) {
  const clean = String(relDir || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return;
  const parts = clean.split('/').filter(Boolean);
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    const mk = await client.req('/api/files/mkdir', {
      method: 'POST',
      body: { path: acc },
      timeoutMs: 6000,
    }).catch(() => ({ ok: false, status: 0 }));
    if (!mk.ok && mk.status !== 409) {
      // Directory might already exist or parent is auto-created; continue best-effort
    }
  }
}

async function upsertRemoteTextFile(client, relPath, text) {
  const clean = String(relPath || '').replace(/^\/+/, '');
  const cur = await client.req(`/api/files/text?path=${encodeURIComponent(clean)}`, {
    method: 'GET',
    timeoutMs: 6000,
  }).catch(() => ({ ok: false, status: 0, json: null }));
  if (cur.ok && cur.json?.revision) {
    if (cur.json.text === text) return { ok: true, action: 'unchanged' };
    const put = await client.req('/api/files/text', {
      method: 'PUT',
      body: { path: clean, text, revision: cur.json.revision },
      timeoutMs: 8000,
    });
    if (put.ok) return { ok: true, action: 'updated' };
    return { ok: false, error: put.json?.error?.message || `PUT ${clean} HTTP ${put.status}` };
  }
  const crt = await client.req('/api/files/create', {
    method: 'POST',
    body: { path: clean, text },
    timeoutMs: 8000,
  });
  if (crt.ok) return { ok: true, action: 'created' };
  if (crt.status === 409) {
    // Race: re-read revision and update once
    const retryCur = await client.req(`/api/files/text?path=${encodeURIComponent(clean)}`, { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
    if (retryCur.ok && retryCur.json?.revision) {
      const put2 = await client.req('/api/files/text', {
        method: 'PUT',
        body: { path: clean, text, revision: retryCur.json.revision },
        timeoutMs: 8000,
      });
      if (put2.ok) return { ok: true, action: 'updated' };
    }
  }
  return { ok: false, error: crt.json?.error?.message || `CREATE ${clean} HTTP ${crt.status}` };
}

/**
 * Push `.am-compute/{.gitignore, pool.json, manifest.json, am-ssh.mjs}` directly into the
 * authorized branch's CodexWeb task directory using authenticated CodexWeb file APIs.
 * Never returns or logs plaintext passwords/keys.
 */
export async function provisionComputeEnvToCodexWeb(target, sessionProjectPath, poolBundle, {
  workflowId = '',
  taskNumber = null,
  branchKey = '',
} = {}) {
  if (!poolBundle || poolBundle.empty || !poolBundle.resources_count) {
    return { ok: true, skipped: true, reason: 'no_candidate_resources', resources_count: 0, auth_ready_count: 0 };
  }
  if (!poolBundle.allowed) {
    return { ok: false, denied: true, error: poolBundle.reason || '无权访问计算资源池凭据', resources_count: 0, auth_ready_count: 0 };
  }
  const baseDir = String(sessionProjectPath || '').replace(/^\/+|\/+$/g, '');
  if (!baseDir) {
    return { ok: false, error: 'missing_session_project_path', resources_count: poolBundle.resources_count, auth_ready_count: poolBundle.auth_ready_count };
  }
  const computeDir = `${baseDir}/${COMPUTE_ENV_DIR_NAME}`;
  try {
    const client = await openCodexWebSession(target);
    await ensureRemoteDirChain(client, computeDir);

    const nowIso = new Date().toISOString();
    const poolPayload = JSON.stringify({
      version: 1,
      workflow_id: workflowId,
      task_number: taskNumber,
      branch_key: branchKey,
      provisioned_at: nowIso,
      digest: poolBundle.digest,
      resources: poolBundle.sealed_entries,
    }, null, 2);
    const manifestPayload = JSON.stringify({
      version: 1,
      workflow_id: workflowId,
      task_number: taskNumber,
      branch_key: branchKey,
      provisioned_at: nowIso,
      digest: poolBundle.digest,
      helper: `${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs`,
      usage: {
        list: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs --list`,
        exec: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> -- "<command>"`,
        upload: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> --upload <local> <remote>`,
        download: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> --download <remote> <local>`,
      },
      resources: poolBundle.safe_manifest,
    }, null, 2);

    const w1 = await upsertRemoteTextFile(client, `${computeDir}/.gitignore`, '*\n');
    const w2 = await upsertRemoteTextFile(client, `${computeDir}/pool.json`, poolPayload);
    const w3 = await upsertRemoteTextFile(client, `${computeDir}/manifest.json`, manifestPayload);
    const w4 = await upsertRemoteTextFile(client, `${computeDir}/am-ssh.mjs`, buildAmSshHelperScript());
    const failed = [w1, w2, w3, w4].find(w => !w.ok);
    if (failed) {
      return {
        ok: false,
        error: failed.error || 'write_failed',
        dir: computeDir,
        resources_count: poolBundle.resources_count,
        auth_ready_count: poolBundle.auth_ready_count,
        digest: poolBundle.digest,
      };
    }
    return {
      ok: true,
      dir: computeDir,
      helper: `${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs`,
      helper_abs_rel: `${computeDir}/am-ssh.mjs`,
      resources_count: poolBundle.resources_count,
      auth_ready_count: poolBundle.auth_ready_count,
      digest: poolBundle.digest,
      provisioned_at: nowIso,
      labels: poolBundle.safe_manifest.map(r => r.label),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      dir: computeDir,
      resources_count: poolBundle.resources_count,
      auth_ready_count: poolBundle.auth_ready_count,
      digest: poolBundle.digest,
    };
  }
}

/**
 * Best-effort scrub of `.am-compute/pool.json` and `.am-compute/` from a branch's CodexWeb workspace
 * when delegation is revoked, branch is terminated/cancelled, or workflow completes/deletes.
 */
export async function revokeComputeEnvFromCodexWeb(target, sessionProjectPath) {
  const baseDir = String(sessionProjectPath || '').replace(/^\/+|\/+$/g, '');
  if (!baseDir || !target) return { ok: true, skipped: true };
  const computeDir = `${baseDir}/${COMPUTE_ENV_DIR_NAME}`;
  try {
    const client = await openCodexWebSession(target);
    await client.req('/api/files/delete', { method: 'POST', body: { path: `${computeDir}/pool.json` }, timeoutMs: 5000 }).catch(() => {});
    await client.req('/api/files/delete', { method: 'POST', body: { path: computeDir }, timeoutMs: 5000 }).catch(() => {});
    return { ok: true, removed: computeDir };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
