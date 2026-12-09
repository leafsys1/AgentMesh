import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { many, one } from '../database/index.js';
import { readJumpPassword, readResourcePassword } from './resource-passwords.js';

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

function sshOptions(knownHosts) {
  return ['-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=' + knownHosts,
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'PubkeyAuthentication=no',
    '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1'];
}

// 密码只经由环境变量和临时 askpass 脚本传递，不出现在进程参数里。
async function askpassScript() {
  const directory = await mkdtemp(path.join(tmpdir(), 'hub-probe-'));
  const file = path.join(directory, 'askpass.sh');
  await writeFile(file, '#!/bin/sh\nprintf "%s\\n" "$HUB_PROBE_SECRET"\n', { mode: 0o700 });
  await chmod(file, 0o700);
  return { file, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

async function run(command, args, { env, timeout }) {
  return new Promise(resolve => {
    execFile(command, args, { env, timeout, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => resolve({ error, stdout: stdout || '', stderr: stderr || '' }));
  });
}

export function remoteAddress(resource) {
  return { host: String(resource.ip_address || '').trim(), port: Number(resource.port || 22),
    account: resource.account_name || 'root' };
}

export async function probeResource(resource, credentials, { knownHosts, timeout = 30000, command = 'npu-smi info' } = {}) {
  const target = remoteAddress(resource);
  if (!target.host) return { state: 'unreachable', message: '未登记 IP 地址' };
  if (!credentials?.password) return { state: 'unreachable', message: '未登记登录密码' };
  const hosts = knownHosts || path.join(tmpdir(), 'hub-probe-known-hosts');
  const options = sshOptions(hosts);
  const destination = target.account + '@' + target.host;
  const env = { ...process.env, PATH: process.env.PATH || '/usr/bin:/bin' };
  let askpass = null;
  try {
    if (resource.jump_host) {
      const jump = { host: String(resource.jump_host).trim(), port: Number(resource.jump_port || 22),
        account: resource.jump_account || 'root' };
      if (!credentials.jump_password) return { state: 'unreachable', message: '未登记跳板机密码' };
      askpass = await askpassScript();
      // 两跳：ProxyCommand 里用 sshpass 只认证第一跳，外层 ssh 用 askpass 只认证第二跳；
      // 两个密码分别走环境变量和临时脚本，都不出现在进程参数表里。
      const proxy = ['sshpass', '-e', 'ssh', ...options, '-p', String(jump.port), '-W', '%h:%p',
        jump.account + '@' + jump.host].join(' ');
      Object.assign(env, { SSHPASS: credentials.jump_password, SSH_ASKPASS: askpass.file,
        SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', HUB_PROBE_SECRET: credentials.password });
      const { error, stdout, stderr } = await run('ssh',
        ['-p', String(target.port), ...options, '-o', 'ProxyCommand=' + proxy, destination, command], { env, timeout });
      return interpret({ error, stdout, stderr });
    }
    const { error, stdout, stderr } = await run('sshpass',
      ['-e', 'ssh', '-p', String(target.port), ...options, destination, command],
      { env: { ...env, SSHPASS: credentials.password }, timeout });
    return interpret({ error, stdout, stderr });
  } finally {
    if (askpass) await askpass.cleanup();
  }
}

export function interpret({ error, stdout, stderr }) {
  if (error) {
    const detail = String(stderr || error.message || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
    return { state: 'unreachable', message: detail.slice(0, 300) };
  }
  const parsed = parseNpuSmi(stdout);
  if (!parsed.cards.length) return { state: 'unknown', message: '未能解析 npu-smi 输出', cards: [], processes: [] };
  const cards = summarizeCards(parsed.cards, parsed.processes);
  const states = new Set(cards.map(card => card.state));
  const state = states.has('unhealthy') ? 'unhealthy' : states.has('computing') ? 'computing'
    : states.has('allocated') ? 'allocated' : states.has('unknown') ? 'unknown' : 'idle';
  return { state, cards, processes: parsed.processes.length, message: null };
}

export async function resourceCredentials(cx, id) {
  return { password: await readResourcePassword(cx, id), jump_password: await readJumpPassword(cx, id) };
}

// 采集结果整卡覆盖：卡被移除或新增时，旧行不会残留成假状态。
export async function recordProbe(cx, resource, result) {
  const sampledAt = new Date();
  await cx.query(`UPDATE resources SET health_state=$2,health_message=$3,health_checked_at=$4,health_detail=$5 WHERE id=$1`,
    [resource.id, result.state, result.message ? String(result.message).slice(0, 500) : null, sampledAt,
      JSON.stringify({ processes: result.processes ?? 0, cards: (result.cards || []).length })]);
  const expected = expandCards(resource.cards);
  const reported = new Map((result.cards || []).map(card => [String(card.card), card]));
  const rows = expected.map(card => reported.get(card) ?? { card, state: result.state === 'unreachable' ? 'unknown' : 'unhealthy',
    health: null, aicore: null, hbm_used_mb: null, hbm_total_mb: null, processes: [],
    message: result.state === 'unreachable' ? result.message : 'npu-smi 未报告该卡' });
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

export async function probeOne(cx, id) {
  const resource = await one(`SELECT id,label,node,cards,port,ip_address,account_name,jump_host,jump_port,jump_account
    FROM resources WHERE id=$1`, [id], cx);
  if (!resource) return { state: 'skipped' };
  const credentials = await resourceCredentials(cx, id);
  const result = await probeResource(resource, credentials);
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
