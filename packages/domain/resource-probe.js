import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import path from 'node:path';
import { many, one } from '../database/index.js';
import { readJumpPassword, readResourcePassword, readResourcePrivateKey, readJumpPrivateKey,
  readResourceKeyPassphrase, readJumpKeyPassphrase } from './resource-passwords.js';

// 每张卡的状态判定：先看健康，再看算力占用，最后看是否被进程占着但不计算。
export const COMPUTING_AICORE = 5;
export const cardStates = ['idle', 'allocated', 'computing', 'unhealthy', 'unknown'];

const trimPipes = line => line.split('|').slice(1, -1).map(cell => cell.trim());

// npu-smi info 的设备表和进程表都以竖线分列。设备行第二列是健康状态，芯片行第二列是 Bus-Id，
// 进程行第一列是「NPU 芯片」两个数字——用这三种形状区分，比按列位置或列数判断更稳。
export function parseNpuSmi(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const devices = new Map();
  const processes = [];
  let section = 'device';
  let current = null;
  for (const line of lines) {
    if (!line.startsWith('|')) {
      if (/Process\s+id/i.test(line)) section = 'process';
      else if (/NPU\s+Name/i.test(line)) section = 'device';
      continue;
    }
    const cells = trimPipes(line);
    if (!cells.length) continue;
    if (/Process\s+id/i.test(line)) { section = 'process'; continue; }
    if (/^NPU\s+Name/i.test(cells[0])) { section = 'device'; continue; }
    const head = (cells[0] || '').split(/\s+/).filter(Boolean);
    if (section === 'process') {
      if (head.length < 2 || !/^\d+$/.test(head[0])) continue;
      processes.push({ npu: head[0], chip: head[1], pid: cells[1] || '', name: cells[2] || '',
        memory_mb: Number(cells[3]) || 0 });
      continue;
    }
    if (!/^\d+$/.test(head[0] ?? '')) continue;
    if (/^[0-9A-Fa-f]{4}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.[0-9A-Fa-f]$/.test(cells[1] || '')) {
      // 芯片行：算力核占用、显存与 HBM 用量。第一列是「Chip Phy-ID」两列——910C 一卡双 die，
      // Phy-ID 就是 0-15 的逻辑卡号；单 die 机型只有 Chip 一列，逻辑卡号沿用所属 NPU 编号。
      const numbers = (cells[2] || '').match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      const [aicore, memUsed, memTotal, hbmUsed, hbmTotal] = numbers;
      if (!current) continue;
      const [chip, die] = head.length > 1 ? [head[0], head[1]] : [head[0], current.npu];
      current.chips.push({ chip, die, bus: cells[1], aicore: aicore ?? 0, mem_used_mb: memUsed ?? 0,
        mem_total_mb: memTotal ?? 0, hbm_used_mb: hbmUsed ?? 0, hbm_total_mb: hbmTotal ?? 0 });
      continue;
    }
    // 设备行：编号、型号、健康状态。多 die 机型每颗 die 都会重打一次设备表头，
    // 表头里的 Health 是 "-"，按 NPU 编号合并，保留第一行的真实健康值。
    const npu = head[0];
    const health = cells[1] || 'unknown';
    const device = devices.get(npu);
    if (device) {
      if (health !== '-' && (device.health === '-' || !device.health)) device.health = health;
      current = device;
    } else {
      current = { npu, name: head[1] || '', health, chips: [] };
      devices.set(npu, current);
    }
  }
  const cards = [];
  for (const device of devices.values()) {
    // 一颗 die 一条卡记录：逻辑卡号取 Phy-ID，芯片的显存与算力占用各自独立。
    for (const chip of device.chips) {
      cards.push({ card: chip.die, npu: device.npu, chip: chip.chip, name: device.name, health: device.health,
        aicore: chip.aicore || 0, hbm_used_mb: chip.hbm_used_mb || 0, hbm_total_mb: chip.hbm_total_mb || 0, chips: 1 });
    }
    if (!device.chips.length) {
      cards.push({ card: device.npu, npu: device.npu, chip: null, name: device.name, health: device.health,
        aicore: 0, hbm_used_mb: 0, hbm_total_mb: 0, chips: 0 });
    }
  }
  return { cards, processes };
}

// 登记的卡号既可能是单个号码，也可能是区间（现场就是 "0-7" 这种写法）。
export function expandCards(cards) {
  const out = [];
  for (const value of cards || []) {
    for (const token of String(value).split(/[,\s]+/).filter(Boolean)) {
      const range = /^(\d+)\s*-\s*(\d+)$/.exec(token);
      if (range) {
        const [start, end] = [Number(range[1]), Number(range[2])];
        if (end >= start && end - start <= 64) for (let index = start; index <= end; index++) out.push(String(index));
        else out.push(token);
      } else out.push(token);
    }
  }
  return [...new Set(out)];
}

export function classifyCard(card, processes = []) {
  const health = String(card.health || '').toUpperCase();
  if (health && health !== 'OK' && health !== 'HEALTHY') return 'unhealthy';
  const chips = Array.isArray(card.chips) ? card.chips.length : Number(card.chips || 0);
  if (!chips) return 'unknown';
  if ((card.aicore || 0) >= COMPUTING_AICORE) return 'computing';
  if (processes.length) return 'allocated';
  return 'idle';
}

export function summarizeCards(cards, processes = []) {
  return (cards ?? []).map(card => {
    // 进程行给的是「NPU 芯片」两个编号，按 die 归属；单 die 机型只看 NPU。
    const owned = processes.filter(process => String(process.npu) === String(card.npu ?? card.card)
      && (card.chip === null || card.chip === undefined || String(process.chip) === String(card.chip)));
    return { card: card.card, state: classifyCard(card, owned), health: card.health,
      aicore: Math.round(card.aicore || 0), hbm_used_mb: card.hbm_used_mb || 0, hbm_total_mb: card.hbm_total_mb || 0,
      processes: owned.map(process => ({ pid: process.pid, name: process.name, memory_mb: process.memory_mb })) };
  });
}

const shellQuote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
const sshConfigQuote = value => '"' + String(value).replace(/%/g, '%%').replace(/[\\"]/g, '\\$&') + '"';

function sshOptions(knownHosts, keyFile, password) {
  const methods = [keyFile && 'publickey', password && 'password,keyboard-interactive'].filter(Boolean).join(',');
  return ['-F', '/dev/null', '-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=' + sshConfigQuote(knownHosts), '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15', '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'PubkeyAuthentication=' + (keyFile ? 'yes' : 'no'),
    '-o', 'PreferredAuthentications=' + methods, ...(keyFile ? ['-i', keyFile] : [])];
}

// The private directory and files are never included as secret values in argv.
// Separate askpass programs route password and key-passphrase prompts per hop.
async function prepareHop(directory, name, password, key, passphrase) {
  const passwordFile = path.join(directory, name + '-password');
  const passphraseFile = path.join(directory, name + '-passphrase');
  const askpass = path.join(directory, name + '-askpass');
  await writeFile(passwordFile, password || '', { mode: 0o600 });
  await writeFile(passphraseFile, passphrase || '', { mode: 0o600 });
  await writeFile(askpass, '#!/bin/sh\ncase "$1" in\n  *assphrase*) exec cat < ' + shellQuote(passphraseFile)
    + ' ;;\n  *) exec cat < ' + shellQuote(passwordFile) + ' ;;\nesac\n', { mode: 0o700 });
  let keyFile = null;
  if (key) {
    keyFile = path.join(directory, name + '-key');
    // OpenSSH requires a terminating newline for several private key formats.
    await writeFile(keyFile, key.endsWith('\n') ? key : key + '\n', { mode: 0o600 });
  }
  return { askpass, keyFile };
}

async function run(command, args, { env, timeout }) {
  return new Promise(resolve => {
    let timedOut = false, error = null, size = 0;
    const stdout = [], stderr = [];
    // spawn's detached option creates the group. execFile does not reliably forward it.
    const child = spawn(command, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const killGroup = () => {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch { child.kill('SIGKILL'); }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
    const collect = output => chunk => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        error = Object.assign(new Error('SSH output limit exceeded'), { code: 'OUTPUT_LIMIT' });
        killGroup();
      } else output.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.on('error', err => { error = err; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (!error && (code !== 0 || signal)) error = new Error('SSH failed');
      resolve({ error, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), timedOut });
    });
  });
}

export function remoteAddress(resource) {
  return { host: String(resource.ip_address || '').trim(), port: Number(resource.port || 22),
    account: resource.account_name || 'root' };
}

function validAddress({ host, port, account }) {
  // In particular, prevent ssh option, ProxyCommand shell and %-token injection.
  return typeof account === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.@-]*\$?$/.test(account)
    && !host.includes('%') && (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host) || isIP(host) === 6)
    && Number.isInteger(port) && port > 0 && port <= 65535;
}

function redact(value, credentials) {
  let text = String(value || '');
  const secrets = Object.values(credentials || {}).filter(secret => typeof secret === 'string' && secret.length);
  // Redact full values first, then individual private-key lines if stderr echoed only a part.
  for (const secret of secrets.flatMap(secret => [secret, ...(secret.includes('\n') ? secret.split(/\r?\n/).filter(line => line.length >= 8) : [])]))
    text = text.split(secret).join('[REDACTED]');
  return text;
}

export async function probeResource(resource, credentials, { knownHosts, timeout = 60000, command = 'npu-smi info' } = {}) {
  const target = remoteAddress(resource);
  if (!target.host) return { state: 'unreachable', message: '未登记 IP 地址' };
  if (!credentials?.password && !credentials?.private_key) return { state: 'unreachable', message: '未登记登录密码或私钥' };
  if (!validAddress(target)) return { state: 'unreachable', message: '目标机地址、端口或账号无效' };
  const jump = resource.jump_host ? { host: String(resource.jump_host).trim(), port: Number(resource.jump_port || 22),
    account: resource.jump_account || 'root' } : null;
  if (jump && !validAddress(jump)) return { state: 'unreachable', message: '跳板机地址、端口或账号无效' };
  if (jump && !credentials.jump_password && !credentials.jump_private_key)
    return { state: 'unreachable', message: '未登记跳板机密码或私钥' };
  const hosts = knownHosts || path.join(tmpdir(), 'hub-probe-known-hosts');
  let directory;
  try {
    // ssh checks -i paths before expanding % tokens, so %% does not work there.
    // Use a percent-free base rather than letting TMPDIR become an ssh token.
    const tempBase = tmpdir().includes('%') ? '/tmp' : tmpdir();
    directory = await mkdtemp(path.join(tempBase, 'hub-probe-'));
    const targetHop = await prepareHop(directory, 'target', credentials.password, credentials.private_key, credentials.private_key_passphrase);
    const options = sshOptions(hosts, targetHop.keyFile, credentials.password);
    const env = { ...process.env, PATH: process.env.PATH || '/usr/bin:/bin', SSH_ASKPASS: targetHop.askpass,
      SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0' };
    delete env.HUB_RESOURCE_CREDENTIAL_KEY;
    delete env.SSHPASS;
    delete env.HUB_PROBE_SECRET;
    if (jump) {
      const jumpHop = await prepareHop(directory, 'jump', credentials.jump_password, credentials.jump_private_key, credentials.jump_private_key_passphrase);
      const proxyFile = path.join(directory, 'proxy');
      const proxyArgs = ['ssh', ...sshOptions(hosts, jumpHop.keyFile, credentials.jump_password), '-p', String(jump.port),
        '-l', jump.account, '-W', '[' + target.host + ']:' + target.port, jump.host];
      // Only a quoted, generated file path is passed to the ProxyCommand shell.
      // The wrapper itself contains only shell-quoted non-secret values.
      await writeFile(proxyFile, '#!/bin/sh\nSSH_ASKPASS=' + shellQuote(jumpHop.askpass)
        + '; export SSH_ASKPASS\nexec ' + proxyArgs.map(shellQuote).join(' ') + '\n', { mode: 0o700 });
      options.push('-o', 'ProxyCommand=' + shellQuote(proxyFile).replace(/%/g, '%%'));
    }
    const result = await run('ssh', ['-p', String(target.port), ...options, '-l', target.account, target.host, command], { env, timeout });
    return interpret({ ...result, stdout: redact(result.stdout, credentials), stderr: redact(result.stderr, credentials), timeout });
  } catch {
    return { state: 'unreachable', message: '采集失败：无法准备或启动 SSH' };
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

// Ignore execFile's command echo; it is not an actionable failure reason.
function failureDetail(stderr) {
  return String(stderr || '').trim().split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('Command failed:')).slice(-1)[0] || '';
}

export function interpret({ error, stdout, stderr, timedOut = false, timeout = 0 }) {
  if (error || timedOut) {
    const failed = message => ({ state: 'unreachable', timedOut, message });
    if (timedOut) return failed('采集超时：' + Math.round(timeout / 1000) + ' 秒内没有拿到 npu-smi 输出（机器繁忙或网络抖动，下一轮会重试）');
    if (error?.code === 'ENOENT') return failed('采集失败：未找到 SSH 程序');
    const detail = failureDetail(stderr);
    if (/Permission denied|Authentication failed|Too many authentication failures/i.test(detail))
      return failed('登录被拒绝：' + detail.slice(0, 200));
    if (/Connection timed out|Connection refused|Connection closed|No route to host|Could not resolve hostname|kex_exchange_identification/i.test(detail))
      return failed('连不上目标机：' + detail.slice(0, 200));
    return failed(detail ? '采集失败：' + detail.slice(0, 200) : '采集失败：ssh 非零退出且没有输出');
  }
  const parsed = parseNpuSmi(stdout);
  if (!parsed.cards.length) {
    const cleanOut = String(stdout || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    const cleanErr = failureDetail(stderr);
    const firstLine = (cleanOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || cleanErr || '')
      .replace(/\s*%s\s*$/g, '')
      .trim();
    const combined = `${cleanOut}\n${cleanErr}`;
    if (/match asset failed|未发现匹配的资产|no asset matched|asset not found/i.test(combined)) {
      return {
        state: 'unreachable',
        message: '堡垒机未匹配到资产（账号可能无该机授权或资产已变更）：' + (firstLine || 'match asset failed').slice(0, 180),
        cards: [],
        processes: [],
      };
    }
    if (/permission denied|authentication failed|access denied|没有权限|无权限|account.*expired|账号已过期/i.test(combined)) {
      return {
        state: 'unreachable',
        message: '堡垒机或目标机拒绝访问：' + firstLine.slice(0, 180),
        cards: [],
        processes: [],
      };
    }
    if (/npu-smi.*not found|command not found/i.test(combined)) {
      return {
        state: 'unknown',
        message: '目标机未找到 npu-smi 命令：' + firstLine.slice(0, 160),
        cards: [],
        processes: [],
      };
    }
    return {
      state: 'unknown',
      message: firstLine ? '未能解析 npu-smi 输出：' + firstLine.slice(0, 160) : '未能解析 npu-smi 输出',
      cards: [],
      processes: [],
    };
  }
  const cards = summarizeCards(parsed.cards, parsed.processes);
  const states = new Set(cards.map(card => card.state));
  const state = states.has('unhealthy') ? 'unhealthy' : states.has('computing') ? 'computing'
    : states.has('allocated') ? 'allocated' : states.has('unknown') ? 'unknown' : 'idle';
  return { state, cards, processes: parsed.processes.length, message: null };
}

export async function resourceCredentials(cx, id) {
  return { password: await readResourcePassword(cx, id), jump_password: await readJumpPassword(cx, id),
    private_key: await readResourcePrivateKey(cx, id), jump_private_key: await readJumpPrivateKey(cx, id),
    private_key_passphrase: await readResourceKeyPassphrase(cx, id), jump_private_key_passphrase: await readJumpKeyPassphrase(cx, id) };
}

// 采集结果整卡覆盖：卡被移除或新增时，旧行不会残留成假状态。
export async function recordProbe(cx, resource, result) {
  const sampledAt = new Date();
  await cx.query(`UPDATE resources SET health_state=$2,health_message=$3,health_checked_at=$4,health_detail=$5 WHERE id=$1`,
    [resource.id, result.state, result.message ? String(result.message).slice(0, 500) : null, sampledAt,
      JSON.stringify({ processes: result.processes ?? 0, cards: (result.cards || []).length })]);
  const expected = expandCards(resource.cards);
  const reported = new Map((result.cards || []).map(card => [String(card.card), card]));
  // Only mark missing expected cards as 'unhealthy' (dropped PCIe card) when npu-smi genuinely returned a card table!
  // When SSH failed, bastion rejected, or npu-smi produced 0 parseable cards ('unreachable' / 'unknown'), mark cards as 'unknown' (采集异常), NEVER 'unhealthy' (健康异常)!
  const noCardTable = result.state === 'unreachable' || result.state === 'unknown' || (result.cards || []).length === 0;
  const rows = expected.map(card => reported.get(card) ?? {
    card,
    state: noCardTable ? 'unknown' : 'unhealthy',
    health: null,
    aicore: null,
    hbm_used_mb: null,
    hbm_total_mb: null,
    processes: [],
    message: noCardTable ? (result.message || '未能采集到 npu-smi 输出') : 'npu-smi 未报告该卡',
  });
  if (rows.length) {
    await cx.query('DELETE FROM resource_cards WHERE resource_id=$1 AND NOT card=ANY($2::text[])', [resource.id, expected]);
    for (const card of rows) {
      await cx.query(`INSERT INTO resource_cards(resource_id,card,state,aicore,hbm_used_mb,hbm_total_mb,health,processes,message,sampled_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT(resource_id,card) DO UPDATE SET state=EXCLUDED.state,aicore=EXCLUDED.aicore,
          hbm_used_mb=EXCLUDED.hbm_used_mb,hbm_total_mb=EXCLUDED.hbm_total_mb,health=EXCLUDED.health,
          processes=EXCLUDED.processes,message=EXCLUDED.message,sampled_at=EXCLUDED.sampled_at`,
      [resource.id, String(card.card), card.state, card.aicore ?? null, card.hbm_used_mb ?? null, card.hbm_total_mb ?? null,
        card.health ?? null, JSON.stringify(card.processes || []), card.message ?? null, sampledAt]);
    }
  }
  return rows;
}

export async function probeOne(cx, id, { probe = probeResource, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const resource = await one(`SELECT id,label,node,cards,port,ip_address,account_name,jump_host,jump_port,jump_account
    FROM resources WHERE id=$1`, [id], cx);
  if (!resource) return { state: 'skipped' };
  const credentials = await resourceCredentials(cx, id);
  let result = await probe(resource, credentials);
  // Retry only a timeout, once; record only the final result.
  if (result.timedOut) {
    await wait(2000);
    result = await probe(resource, credentials);
  }
  await recordProbe(cx, resource, result);
  return result;
}

export async function scheduleResourceProbes(cx) {
  return cx.query(`INSERT INTO jobs(kind,dedupe,payload)
    SELECT 'resource_probe','resource_probe:'||r.id,jsonb_build_object('resource_id',r.id)
    FROM resources r WHERE r.ip_address IS NOT NULL
      AND (r.health_checked_at IS NULL OR r.health_checked_at<=now()-interval '5 minutes')
    ON CONFLICT(dedupe) DO UPDATE SET state='pending',attempts=0,run_after=now(),locked_until=NULL,error=NULL,finished_at=NULL
      WHERE jobs.state IN ('done','failed','skipped')`);
}

export async function resourceHealthRows(cx, resources) {
  const ids = resources.map(resource => resource.id);
  if (!ids.length) return [];
  return many(`SELECT resource_id,card,state,aicore,hbm_used_mb,hbm_total_mb,health,processes,message,sampled_at
    FROM resource_cards WHERE resource_id=ANY($1::uuid[]) ORDER BY resource_id,card`, [ids], cx);
}
