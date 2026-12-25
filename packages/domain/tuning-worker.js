/**
 * Native Server-Side Tuning & A2A Dispatch Executor for Production AgentMesh Worker.
 *
 * Executes pending `tuning_dispatches` targeting real member-owned managed CodexWeb
 * containers (`agentmesh-<uuid>`) and external CodexWeb instances directly through
 * stock unmodified CodexWeb HTTP & DSH-proxy APIs (zero CodexWeb patches required).
 *
 * Dev-preview's synthetic `'managed-default'` target is left untouched so its
 * sidecar `tuning-runner.mjs` continues to handle dev-preview loopback dispatches.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { many, one, transaction } from '../database/index.js';
import { job as enqueueJob, notify } from './journal.js';
import {
  mergeCookieHeader,
  openCodexWebSession,
  resolveAuthorizedCodexWebTarget,
  resolveCodexWebTarget,
} from './codexweb-adapter.js';
import {
  autoFailoverBranchOnUsageLimitTx,
  computeWorkflowProgressCountTx,
  dispatchBranchFromMcp,
  enqueuePolicyRecoveryDispatchTx,
  enqueueSilencePulseDispatchTx,
  ensureTuningSchema,
  finalizeAsyncRectificationFromWorker,
  inspectExternalJobState,
  inspectWorkflowCandidatePoolAvailability,
  recordBranchUsageLimitTx,
  reconcileSupersededRunningBranchesTx,
  resolveCostGuard,
  runDualAuditTickForWorkflow,
  runnerAckDispatch,
  runnerAuthorizeDispatch,
  syncBranchComputeEnv,
  syncBranchGoalAttachments,
  syncTuningCheckpointToTaskTx,
} from './tuning.js';

export function isSessionContentPolicyPoisonError(errorText) {
  const s = String(errorText || '').trim();
  if (!s) return false;
  return /flagged for possible cybersecurity risk|cyber permissive safeguards|apply for Daybreak access|content_policy_violation|content management policy|violates our usage polic|flagged as potentially violating|PROHIBITED_CONTENT|SAFETY_FILTER|blocked by safety filter/i.test(s);
}

export function isSessionUsageLimitError(status, errorText) {
  const st = String(status || '').trim().toLowerCase();
  const s = String(errorText || '').trim();
  const isShortBurstThrottle = /\b(?:retry\s+in\s+\d+\s*(?:s|sec|seconds|ms)|requests?\s+per\s+minute|tokens?\s+per\s+minute|rpm|tpm)\b/i.test(s);
  if (st === 'usage_limited' || st === 'quota_exceeded' || st === 'insufficient_quota' || st === 'billing_hard_limit_reached') return true;
  if (st === 'rate_limit_exceeded' && !isShortBurstThrottle) return true;
  if (!s || isShortBurstThrottle) return false;
  return /(?:hit|reached|exceeded)\s+(?:your|the)?\s*usage\s+limit|usage\s+limit.*(?:credits|try again|upgrade|plan|reset|quota)|insufficient_quota|exceeded your current quota|out of credits|credit balance is too low|billing hard limit|quota exhausted|rate_limit_exceeded|RESOURCE_EXHAUSTED.*(?:quota|limit|credit|reset|daily|monthly)/i.test(s);
}

export function extractUsageLimitResetHint(errorText) {
  const s = String(errorText || '').trim();
  if (!s) return '';
  const m = s.match(/(?:try again|resets?|available again|renew(?:s|ed)?)\s+(?:at|after|on)\s+([A-Za-z0-9,:.\-\/ ]{4,48}?)(?:[.。\n]|$)/i);
  if (m && m[1]) return m[1].trim();
  const mZh = s.match(/(?:预计|将于|恢复时间[：:]?)\s*([^\n。；;]{3,36})/);
  if (mZh && mZh[1]) return mZh[1].trim();
  return '';
}

export function inspectCodexHistoryForUsageLimit(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let lastTurnEnd = null;
  let lastTurnEndIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (String(entries[i]?.kind || '').toLowerCase() === 'turnend') {
      lastTurnEnd = entries[i];
      lastTurnEndIdx = i;
      break;
    }
  }
  if (!lastTurnEnd) return null;
  const d = lastTurnEnd.data && typeof lastTurnEnd.data === 'object' ? lastTurnEnd.data : {};
  const st = String(d.status || '').toLowerCase();
  const errText = String(d.error || d.message || '').trim();
  if (st === 'completed') return null;
  if (!isSessionUsageLimitError(st, errText)) return null;
  let lastFailedPrompt = '';
  for (let i = lastTurnEndIdx - 1; i >= 0; i--) {
    const e = entries[i];
    const k = String(e?.kind || '').toLowerCase();
    if (k === 'turnend') break;
    if (k === 'usermessage') {
      const inner = e?.data?.item && typeof e.data.item === 'object' ? e.data.item : e?.data;
      const txt = typeof inner?.text === 'string'
        ? inner.text
        : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
      const clean = stripDispatchTransportPrefix(txt);
      if (clean) { lastFailedPrompt = clean; break; }
    }
  }
  const turnEndId = String(lastTurnEnd.id || d.completedAt || lastTurnEnd.ts || '').trim();
  return {
    limited: true,
    status: st || 'usage_limited',
    turnEndId: turnEndId || `codex-ul-${Date.now()}`,
    error: errText || 'usage_limited',
    resetHint: extractUsageLimitResetHint(errText),
    lastFailedPrompt,
  };
}

export function inspectAgyViewForUsageLimit(snap) {
  if (!snap || typeof snap !== 'object') return null;
  if (snap.busy || snap.running) return null;
  const errCandidates = [
    snap.lastError,
    snap.error,
    snap.turn?.error,
    snap.status?.error,
  ].map(v => (typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.message || v.error || '') : ''))).filter(Boolean);
  const msgs = Array.isArray(snap.messages) ? snap.messages : [];
  let lastUserIdx = -1;
  let lastFailedPrompt = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') {
      lastUserIdx = i;
      lastFailedPrompt = stripDispatchTransportPrefix(String(msgs[i]?.text || ''));
      break;
    }
  }
  for (let i = msgs.length - 1; i > lastUserIdx; i--) {
    const m = msgs[i];
    if (m?.error) errCandidates.push(String(m.error));
    if ((m?.role === 'error' || m?.role === 'system') && typeof m.text === 'string') errCandidates.push(m.text);
  }
  const matched = errCandidates.find(txt => isSessionUsageLimitError('', txt));
  if (!matched) return null;
  const turnEndId = String(snap.updatedAt || snap.lastTurnId || `agy-ul-${msgs.length}-${createHash('sha256').update(matched).digest('hex').slice(0, 10)}`);
  return {
    limited: true,
    status: 'usage_limited',
    turnEndId,
    error: String(matched).trim(),
    resetHint: extractUsageLimitResetHint(matched),
    lastFailedPrompt,
  };
}

const SUBSCRIPTION_QUOTA_TTL_MS = 90 * 1000;
const SUBSCRIPTION_QUOTA_MISS_TTL_MS = 5 * 60 * 1000;
const subscriptionQuotaCache = new Map();

function formatCodexWindowLabel(mins) {
  const m = Number(mins || 0);
  if (!Number.isFinite(m) || m <= 0) return '';
  if (m <= 360) return `${Math.max(1, Math.round(m / 60))}h`;
  if (m >= 1200 && m <= 1600) return '日';
  if (m >= 9500) return '周';
  if (m >= 1440) return `${Math.round(m / 1440)}天`;
  return `${Math.round(m / 60)}h`;
}

function normalizeResetIso(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = String(raw).trim();
  if (!s) return null;
  const num = Number(s);
  if (Number.isFinite(num) && num > 0 && /^\d+(\.\d+)?$/.test(s)) {
    const ms = num < 1e12 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

export function parseCodexSubscriptionQuota(statusJson, { targetAgentId = '' } = {}) {
  if (!statusJson || typeof statusJson !== 'object' || statusJson.signedIn === false) return null;
  const rl = statusJson.rateLimits && typeof statusJson.rateLimits === 'object' ? statusJson.rateLimits : null;
  if (!rl) return null;
  const windows = [];
  const pushWin = (id, w) => {
    if (!w || typeof w !== 'object' || !Number.isFinite(Number(w.usedPercent))) return;
    const used = Math.max(0, Math.min(100, Math.round(Number(w.usedPercent))));
    const rem = Math.max(0, Math.min(100, 100 - used));
    windows.push({
      id,
      label: formatCodexWindowLabel(w.windowDurationMins) || (id === 'primary' ? '主窗口' : '次窗口'),
      remaining_percent: rem,
      used_percent: used,
      window_mins: Number.isFinite(Number(w.windowDurationMins)) ? Number(w.windowDurationMins) : null,
      reset_at: normalizeResetIso(w.resetsAt),
    });
  };
  pushWin('primary', rl.primary);
  pushWin('secondary', rl.secondary);
  // Show shorter window (e.g. 5h) before weekly if both exist
  windows.sort((a, b) => (a.window_mins || 1e9) - (b.window_mins || 1e9));
  const unlimited = Boolean(rl.credits?.unlimited);
  if (!windows.length && !unlimited) return null;
  const minRemaining = windows.length ? Math.min(...windows.map(w => w.remaining_percent)) : 100;
  const severity = minRemaining <= 10 ? 'danger' : minRemaining <= 25 ? 'warn' : 'ok';
  return {
    harness: 'codex',
    target_agent_id: String(targetAgentId || ''),
    plan_type: String(rl.planType || statusJson.account?.planType || '').trim() || null,
    unlimited,
    credits_balance: rl.credits?.balance != null ? String(rl.credits.balance) : null,
    remaining_percent: minRemaining,
    severity,
    windows,
    updated_at: new Date().toISOString(),
  };
}

export function parseAgySubscriptionQuota(accountJson, { targetAgentId = '', llmModel = '' } = {}) {
  if (!accountJson || typeof accountJson !== 'object') return null;
  const groups = Array.isArray(accountJson.usage?.groups) ? accountJson.usage.groups : [];
  if (!groups.length) return null;
  const want3p = /claude|opus|sonnet|gpt|openai/i.test(String(llmModel || ''));
  let chosen = null;
  if (want3p) {
    chosen = groups.find(g => /claude|gpt/i.test(String(g?.name || ''))) || null;
  } else {
    chosen = groups.find(g => /gemini/i.test(String(g?.name || ''))) || null;
  }
  if (!chosen) chosen = groups.find(g => Array.isArray(g?.buckets) && g.buckets.length > 0) || groups[0];
  const rawBuckets = Array.isArray(chosen?.buckets) ? chosen.buckets : [];
  const windows = [];
  for (const bk of rawBuckets) {
    if (!bk || typeof bk !== 'object' || !Number.isFinite(Number(bk.remainingPercent))) continue;
    const rem = Math.max(0, Math.min(100, Math.round(Number(bk.remainingPercent))));
    const used = Number.isFinite(Number(bk.usedPercent)) ? Math.max(0, Math.min(100, Math.round(Number(bk.usedPercent)))) : (100 - rem);
    const winKey = String(bk.window || '').toLowerCase();
    const label = winKey === '5h' ? '5h' : winKey === 'weekly' ? '周' : String(bk.name || bk.id || '').slice(0, 12);
    const sortRank = winKey === '5h' ? 1 : winKey === 'weekly' ? 2 : 3;
    windows.push({
      id: String(bk.id || winKey || windows.length),
      label,
      remaining_percent: rem,
      used_percent: used,
      reset_at: normalizeResetIso(bk.resetTime),
      _rank: sortRank,
    });
  }
  if (!windows.length) return null;
  windows.sort((a, b) => a._rank - b._rank);
  const cleanWindows = windows.map(({ _rank, ...rest }) => rest);
  const minRemaining = Math.min(...cleanWindows.map(w => w.remaining_percent));
  const severity = minRemaining <= 10 ? 'danger' : minRemaining <= 25 ? 'warn' : 'ok';
  return {
    harness: 'agy',
    target_agent_id: String(targetAgentId || ''),
    group_name: String(chosen?.name || '').trim() || null,
    credits_remaining: typeof accountJson.credits?.remaining === 'number' && Number.isFinite(accountJson.credits.remaining) ? accountJson.credits.remaining : null,
    remaining_percent: minRemaining,
    severity,
    windows: cleanWindows,
    updated_at: new Date().toISOString(),
  };
}

async function fetchBranchSubscriptionQuota(client, harness, { targetAgentId = '', llmModel = '' } = {}) {
  const h = String(harness || '').toLowerCase();
  if (h !== 'codex' && h !== 'agy') return null;
  const cacheKey = `${String(targetAgentId || 'default')}:${h}`;
  const now = Date.now();
  const cached = subscriptionQuotaCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    if (!cached.raw) return null;
    return h === 'codex'
      ? parseCodexSubscriptionQuota(cached.raw, { targetAgentId })
      : parseAgySubscriptionQuota(cached.raw, { targetAgentId, llmModel });
  }
  const endpoint = h === 'codex' ? '/api/codex/status' : '/integrations/agy/api/account';
  const res = await client.req(endpoint, { method: 'GET', timeoutMs: 4500 }).catch(() => ({ ok: false, json: null }));
  if (subscriptionQuotaCache.size > 128) subscriptionQuotaCache.clear();
  if (!res.ok || !res.json || typeof res.json !== 'object') {
    subscriptionQuotaCache.set(cacheKey, { raw: null, expiresAt: now + SUBSCRIPTION_QUOTA_MISS_TTL_MS });
    return null;
  }
  subscriptionQuotaCache.set(cacheKey, { raw: res.json, expiresAt: now + SUBSCRIPTION_QUOTA_TTL_MS });
  return h === 'codex'
    ? parseCodexSubscriptionQuota(res.json, { targetAgentId })
    : parseAgySubscriptionQuota(res.json, { targetAgentId, llmModel });
}

function subscriptionQuotaSemanticallySame(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.harness !== b.harness || a.target_agent_id !== b.target_agent_id) return false;
  if (a.remaining_percent !== b.remaining_percent || a.severity !== b.severity || a.unlimited !== b.unlimited) return false;
  const wa = Array.isArray(a.windows) ? a.windows : [];
  const wb = Array.isArray(b.windows) ? b.windows : [];
  if (wa.length !== wb.length) return false;
  for (let i = 0; i < wa.length; i++) {
    if (wa[i].label !== wb[i].label || wa[i].remaining_percent !== wb[i].remaining_percent || wa[i].reset_at !== wb[i].reset_at) return false;
  }
  return true;
}

export function buildSyncObjectiveFallbackPrompt(payload) {
  const ver = Number(payload?.extra?.objective_version || payload?.objective_version || 1);
  const reason = String(payload?.extra?.reason || payload?.extra?.note || '任务目标或配置已更新').trim();
  const goalPrompt = String(payload?.objective?.goal_prompt || '').trim();
  const lines = [
    `【目标同步通知 · v${ver}】`,
    `变更说明：${reason}`,
  ];
  if (goalPrompt) {
    lines.push('', `最新目标（v${ver}）：`, goalPrompt.slice(0, 6000));
  }
  lines.push('', '请立即确认新版目标与当前进展，调整后续执行与子任务安排，并更新最新进展汇报。');
  return lines.join('\n');
}

export function stripDispatchTransportPrefix(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return '';
  s = s.replace(/^(?:\[AM-DISPATCH:[^\]]+\]\s*)+/i, '').trim();
  s = s.replace(/^\[已合并去重：[^\]]+\]\s*/i, '').trim();
  s = s.replace(/^(?:\[AM-DISPATCH:[^\]]+\]\s*)+/i, '').trim();
  return s;
}

export function inspectCodexHistoryForPolicyPoison(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let lastTurnEndIdx = -1;
  let lastTurnEnd = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (String(entries[i]?.kind || '').toLowerCase() === 'turnend') {
      lastTurnEndIdx = i;
      lastTurnEnd = entries[i];
      break;
    }
  }
  if (!lastTurnEnd) return null;
  const d = lastTurnEnd.data && typeof lastTurnEnd.data === 'object' ? lastTurnEnd.data : {};
  const st = String(d.status || '').toLowerCase();
  const errText = String(d.error || d.message || '').trim();
  if (st !== 'failed' || !isSessionContentPolicyPoisonError(errText)) return null;

  let lastFailedPrompt = '';
  for (let i = lastTurnEndIdx - 1; i >= 0; i--) {
    const e = entries[i];
    const k = String(e?.kind || '').toLowerCase();
    if (k === 'turnend') break;
    if (k === 'usermessage') {
      const inner = e?.data?.item && typeof e.data.item === 'object' ? e.data.item : e?.data;
      const txt = typeof inner?.text === 'string'
        ? inner.text
        : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
      const clean = stripDispatchTransportPrefix(txt);
      if (clean) { lastFailedPrompt = clean; break; }
    }
  }
  const turnEndId = String(lastTurnEnd.id || d.completedAt || lastTurnEnd.ts || '').trim();
  return {
    poisoned: true,
    turnEndId: turnEndId || `codex-te-${Date.now()}`,
    error: errText,
    lastFailedPrompt,
  };
}

export function inspectAgyViewForPolicyPoison(snap) {
  if (!snap || typeof snap !== 'object') return null;
  if (snap.busy || snap.running) return null;
  const errCandidates = [
    snap.lastError,
    snap.error,
    snap.turn?.error,
    snap.status?.error,
  ].map(v => (typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.message || v.error || '') : ''))).filter(Boolean);
  const msgs = Array.isArray(snap.messages) ? snap.messages : [];
  let lastUserIdx = -1;
  let lastFailedPrompt = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') {
      lastUserIdx = i;
      lastFailedPrompt = stripDispatchTransportPrefix(String(msgs[i]?.text || ''));
      break;
    }
  }
  for (let i = msgs.length - 1; i > lastUserIdx; i--) {
    const m = msgs[i];
    if (m?.error) errCandidates.push(String(m.error));
    if ((m?.role === 'error' || m?.role === 'system') && typeof m.text === 'string') errCandidates.push(m.text);
  }
  const matched = errCandidates.find(txt => isSessionContentPolicyPoisonError(txt));
  if (!matched) return null;
  const turnEndId = String(snap.updatedAt || snap.lastTurnId || `agy-${msgs.length}-${createHash('sha256').update(matched).digest('hex').slice(0, 10)}`);
  return {
    poisoned: true,
    turnEndId,
    error: String(matched).trim(),
    lastFailedPrompt,
  };
}

export function buildPolicyRotationRecoveryPrompt({
  taskNumber = '?',
  workflowId = '',
  branchKey = '',
  branchTitle = '',
  fromSessionId = '',
  storageRoot = '',
  lastSummary = '',
  interruptedPrompts = [],
} = {}) {
  const deduped = [];
  const seen = new Set();
  for (const raw of (Array.isArray(interruptedPrompts) ? interruptedPrompts : [])) {
    const clean = stripDispatchTransportPrefix(raw);
    if (!clean) continue;
    const key = clean.replace(/\s+/g, ' ').slice(0, 260);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(clean);
  }
  const summaryClean = String(lastSummary || '').replace(/^(?:Codex|AGY)\s*(?:最新回复|执行中)：/, '').trim().slice(0, 500);
  const lines = [
    '【系统自动切换洁净新会话续跑】',
    `原会话（${fromSessionId || '旧会话'}）触发上游安全/内容策略误报拦截（在原会话内继续重试会被持久阻断），平台已自动为你切换到当前全新洁净会话。工作目录、本地文件与远端落盘目录完全保持不变。`,
    '',
    `- 任务与分支：TASK-${taskNumber ?? '?'} (${workflowId}) · 分支 ${branchKey}${branchTitle && branchTitle !== branchKey ? `（${branchTitle}）` : ''}`,
    ...(storageRoot ? [`- 远端规范落盘目录：${storageRoot}${branchKey && branchKey !== 'lead' ? `/${branchKey}/` : '/'}`] : []),
    ...(summaryClean ? [`- 切换前已知进展摘要：${summaryClean}`] : []),
    '',
    '【续跑要求】',
    '1. 请直接核对当前工作区已有断点/README 文件与远端目录并继续执行当前子任务，不要重复已完成的工作，也不要引用或粘贴原会话的风控报错原文。',
    '2. 为避免再次触发上游误报，请用中性、简洁的工程表述汇报测试、构建、日志与配置事实，避免大段原样粘贴凭据环境变量、原始网络探测脚本或易被误判为安全扫描的文本。',
  ];
  if (deduped.length > 0) {
    lines.push('', '【待立即继续执行的指令】');
    if (deduped.length === 1) {
      lines.push(deduped[0].slice(0, 5000));
    } else {
      deduped.slice(-3).forEach((p, idx) => {
        lines.push(`--- 指令 ${idx + 1} ---`, p.slice(0, 2600));
      });
    }
  } else {
    lines.push('', '【待立即继续执行的指令】', '请立即检查本分支工作区最新断点文档与平台状态（tuning_status），接续推进当前未完成的子任务并向主控回报最新进展。');
  }
  return lines.join('\n');
}

async function drainCodexQueuedPrompts(client, sid) {
  if (!sid) return { texts: [], ids: [] };
  const qRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
  const items = Array.isArray(qRes.json?.queue) ? qRes.json.queue : [];
  const texts = [];
  const ids = [];
  for (const it of items) {
    const id = String(it?.id || '').trim();
    const txt = stripDispatchTransportPrefix(String(it?.text || it?.prompt || ''));
    if (id) ids.push(id);
    if (txt) texts.push(txt);
  }
  return { texts, ids };
}

async function clearCodexQueueItems(client, sid, ids) {
  if (!sid || !Array.isArray(ids) || !ids.length) return 0;
  let removed = 0;
  for (const id of ids) {
    const r = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      timeoutMs: 4000,
    }).catch(() => ({ ok: false }));
    if (r.ok) removed += 1;
  }
  return removed;
}

function hasValidDshTokenUsage(tu) {
  if (!tu || typeof tu !== 'object') return false;
  const nums = [
    tu.inputTokens,
    tu.uncachedInputTokens,
    tu.cacheReadTokens,
    tu.cacheReadInputTokens,
    tu.cacheWriteTokens,
    tu.outputTokens,
    tu.totalTokens,
    tu.input,
    tu.output,
    tu.total,
  ];
  return nums.some(v => typeof v === 'number' && Number.isFinite(v));
}

function parseDshTokenBreakdown(tu) {
  if (!hasValidDshTokenUsage(tu)) return null;
  const uncached = Math.max(0, Math.round(Number(tu.uncachedInputTokens ?? tu.inputTokens ?? tu.input ?? 0) || 0));
  const cacheRead = Math.max(0, Math.round(Number(tu.cacheReadTokens ?? tu.cacheReadInputTokens ?? tu.cacheRead ?? 0) || 0));
  const cacheWrite = Math.max(0, Math.round(Number(tu.cacheWriteTokens ?? tu.cacheCreationInputTokens ?? tu.cacheWrite ?? 0) || 0));
  const out = Math.max(0, Math.round(Number(tu.outputTokens ?? tu.output ?? 0) || 0));
  const explicitTotal = (typeof tu.totalTokens === 'number' && Number.isFinite(tu.totalTokens))
    ? Math.max(0, Math.round(tu.totalTokens))
    : ((typeof tu.total === 'number' && Number.isFinite(tu.total)) ? Math.max(0, Math.round(tu.total)) : null);
  const summed = uncached + cacheRead + cacheWrite + out;
  const total = explicitTotal != null ? Math.max(explicitTotal, summed) : summed;
  return {
    total,
    uncached_input: uncached + cacheWrite,
    cached_input: cacheRead,
    output: out,
    reasoning: 0,
    source: 'dsh_projection',
  };
}

function sumDshTokens(tu) {
  const bd = parseDshTokenBreakdown(tu);
  return bd ? bd.total : 0;
}

function parseCodexStatusTokens(statusJson, viewJson = null) {
  const tt = statusJson?.totalTokens;
  const ctxUsed = Number(viewJson?.contextUsage?.usedTokens ?? viewJson?.contextUsage?.totalTokens ?? 0);
  const ctxWin = Number(statusJson?.contextWindow ?? viewJson?.contextUsage?.maxTokens ?? 0);
  if (tt && typeof tt === 'object') {
    const rawInp = Math.max(0, Math.round(Number(tt.input ?? tt.inputTokens ?? 0) || 0));
    const cached = Math.max(0, Math.round(Number(tt.cachedInput ?? tt.cachedInputTokens ?? 0) || 0));
    const out = Math.max(0, Math.round(Number(tt.output ?? tt.outputTokens ?? 0) || 0));
    const reasoning = Math.max(0, Math.round(Number(tt.reasoning ?? tt.reasoningOutputTokens ?? 0) || 0));
    // Codex protocol: `input` already includes `cachedInput`, and `output` already includes `reasoning`.
    const total = rawInp + out;
    if (total > 0) {
      return {
        total,
        uncached_input: Math.max(0, rawInp - cached),
        cached_input: cached,
        output: out,
        reasoning,
        context_used: Number.isFinite(ctxUsed) && ctxUsed > 0 ? Math.round(ctxUsed) : null,
        context_window: Number.isFinite(ctxWin) && ctxWin > 0 ? Math.round(ctxWin) : null,
        source: 'codex_status',
      };
    }
  }
  const turnU = statusJson?.lastTurnTokens || viewJson?.turn?.usage || null;
  if (turnU && typeof turnU === 'object') {
    const rawInp = Math.max(0, Math.round(Number(turnU.inputTokens ?? turnU.input ?? 0) || 0));
    const cached = Math.max(0, Math.round(Number(turnU.cachedInputTokens ?? turnU.cachedInput ?? 0) || 0));
    const out = Math.max(0, Math.round(Number(turnU.outputTokens ?? turnU.output ?? 0) || 0));
    const reasoning = Math.max(0, Math.round(Number(turnU.reasoningOutputTokens ?? turnU.reasoning ?? 0) || 0));
    const total = Math.max(Math.round(Number(turnU.totalTokens || 0) || 0), rawInp + out);
    if (total > 0) {
      return {
        total,
        uncached_input: Math.max(0, rawInp - cached),
        cached_input: cached,
        output: out,
        reasoning,
        context_used: Number.isFinite(ctxUsed) && ctxUsed > 0 ? Math.round(ctxUsed) : null,
        context_window: Number.isFinite(ctxWin) && ctxWin > 0 ? Math.round(ctxWin) : null,
        source: 'codex_turn_usage',
      };
    }
  }
  return null;
}

const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const agyTranscriptCache = new Map();

async function readAgyTranscriptTokens(sessionId, brainRootOverride = null) {
  const sid = String(sessionId || '').trim();
  if (!AGY_UUID_RE.test(sid)) return null;
  const root = String(brainRootOverride || process.env.HUB_AGY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')).trim();
  if (!root) return null;
  const filePath = path.join(root, sid, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const cached = agyTranscriptCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.breakdown;
    }
    const raw = await fs.readFile(filePath, 'utf8');
    let uncached = 0;
    let cacheRead = 0;
    let out = 0;
    let steps = 0;
    for (const line of raw.split('\n')) {
      if (!line || !line.includes('input_tokens')) continue;
      try {
        const j = JSON.parse(line);
        if (typeof j.input_tokens === 'number' || typeof j.output_tokens === 'number') {
          steps += 1;
          uncached += Math.max(0, Math.round(Number(j.input_tokens || 0)));
          cacheRead += Math.max(0, Math.round(Number(j.cache_read_tokens || 0)));
          out += Math.max(0, Math.round(Number(j.output_tokens || 0)));
        }
      } catch { /* ignore partial line */ }
    }
    const total = uncached + cacheRead + out;
    if (total <= 0) return null;
    const breakdown = {
      total,
      uncached_input: uncached,
      cached_input: cacheRead,
      output: out,
      reasoning: 0,
      steps,
      source: 'agy_transcript',
    };
    if (agyTranscriptCache.size > 64) agyTranscriptCache.clear();
    agyTranscriptCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, breakdown });
    return breakdown;
  } catch {
    return null;
  }
}

function extractAssistantTextFromRecords(records = []) {
  const parts = [];
  for (const r of (Array.isArray(records) ? records : [])) {
    if (!r || typeof r !== 'object') continue;
    // DSH session/wait returns `{ type: 'event', event: { type: 'assistant/message', data: ... } }`
    const ev = (r.type === 'event' && r.event && typeof r.event === 'object') ? r.event : r;
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content;
      if (typeof content === 'string' && content.trim()) {
        parts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const c of content) {
          if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
            parts.push(c.text.trim());
          }
        }
      }
    }
  }
  return parts.join('\n\n').trim();
}

function extractStructuredBlock(rawText, tag) {
  const text = String(rawText || '');
  if (!text) return null;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('```\\s*' + escaped + '\\s*\\n([\\s\\S]*?)```', 'gi');
  let last = null;
  let m;
  while ((m = re.exec(text)) !== null) last = m[1];
  if (!last) return null;
  try {
    return JSON.parse(last.trim());
  } catch {
    return null;
  }
}

function buildEffectivePrompt(p, basePrompt) {
  const extra = p?.extra || {};
  const warnIds = [];
  const prefixParts = [];
  let deliveredRulesVersion = null;
  if (!extra.oversight_mode && extra.pending_rules_update && typeof extra.pending_rules_update === 'object' && Number(extra.pending_rules_update.version || 0) > 0) {
    deliveredRulesVersion = Number(extra.pending_rules_update.version);
    const rulesBody = String(extra.pending_rules_update.rules || '').trim();
    if (rulesBody) {
      prefixParts.push(`【主控规则热更新同步 (r${deliveredRulesVersion}) — 随本轮安全边界自动下发】\n${rulesBody}`);
    }
  }
  if (!extra.oversight_mode && Array.isArray(extra.open_warnings) && extra.open_warnings.length) {
    const lines = [];
    for (const w of extra.open_warnings.slice(0, 6)) {
      if (!w || !w.title) continue;
      if (w.id) warnIds.push(String(w.id));
      lines.push(`- [finding_id=${w.id || 'warn'} | 范围=${w.target_scope || 'workflow'}] ${w.title}${w.recommended_action ? `｜建议：${String(w.recommended_action).slice(0, 180)}` : ''}`);
    }
    if (lines.length) {
      const mcpHint = p?.role === 'master'
        ? `\n> 主控闭环提示：请结合当前进展决定采纳、驳回或转发，并调用 \`tuning_oversight_respond(workflow_id="${p.workflow_id}", finding_id="<上面ID>", decision="accept"|"dismiss"|"forward_to_branch", response="简明处置说明")\` 登记结论与闭环（无需额外回复给用户）。`
        : '';
      prefixParts.push(`【独立监管非阻断纠偏提醒（异步随本轮送达 · 共 ${lines.length} 条）】\n${lines.join('\n')}${mcpHint}`);
    }
  }
  if (!extra.oversight_mode && p?.role === 'master' && Array.isArray(extra.lead_sync_notes) && extra.lead_sync_notes.length) {
    const syncLines = extra.lead_sync_notes.slice(-4).map(n => `- [${n.branch_key || 'branch'}] ${String(n.summary || '').slice(0, 180)}`).filter(Boolean);
    if (syncLines.length) {
      prefixParts.push(`【子任务整改/三方同步简报（自动同步至主控）】\n${syncLines.join('\n')}`);
    }
  }
  const prompt = prefixParts.length ? `${prefixParts.join('\n\n')}\n\n${basePrompt}` : basePrompt;
  return { prompt, deliveredWarningIds: warnIds, deliveredRulesVersion };
}

async function createDshProxyCaller(client) {
  const initRes = await client.rawReq('/integrations/dsh/', { method: 'GET', timeoutMs: 6000 }).catch(() => ({ setCookies: [] }));
  const dshCookie = mergeCookieHeader(client.cookie || '', initRes?.setCookies || []);
  return async function dshRpc(method, args = {}, timeoutMs = 15000) {
    const res = await client.req(`/integrations/dsh/api/${method}`, {
      method: 'POST',
      headers: dshCookie ? { cookie: dshCookie } : {},
      body: {
        type: 'client-request',
        rpcId: `am-wk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        method,
        payload: { args },
      },
      timeoutMs,
    });
    if (!res.ok) throw new Error(`DSH proxy ${method} HTTP ${res.status}`);
    if (!res.json?.result?.ok) {
      throw new Error(res.json?.result?.error?.message || `DSH RPC ${method} returned ok=false`);
    }
    return res.json.result.value;
  };
}

async function applyDshModel(dshRpc, sessionId, modelSel) {
  if (!modelSel || (!modelSel.model && !modelSel.reasoningEffort)) return { applied: true, fallbackNote: null };
  const requestedModel = String(modelSel.model || '').trim();
  const requestedEffort = String(modelSel.reasoningEffort || '').trim();
  try {
    let provider = String(modelSel.provider || '').trim();
    let model = requestedModel;
    let modelMissingInCatalog = false;
    if (!provider || !model) {
      const cat = await dshRpc('session/modelCatalog', {}, 6000).catch(() => null);
      if (cat && Array.isArray(cat.groups)) {
        if (model) {
          let found = false;
          for (const g of cat.groups) {
            if (Array.isArray(g?.models) && g.models.some(m => String(m?.id || '') === model)) {
              provider = String(g.id || '');
              found = true;
              break;
            }
          }
          if (!found) modelMissingInCatalog = true;
        }
        if (!model && cat.default?.model) model = String(cat.default.model);
        if (!provider && cat.default?.provider) provider = String(cat.default.provider);
      }
    }
    if (modelMissingInCatalog) {
      return {
        applied: false,
        fallbackNote: `目标 DSH 实例未找到模型「${requestedModel}」，已回退目标实例默认模型继续执行`,
      };
    }
    if (!provider || !model) {
      return {
        applied: false,
        fallbackNote: `目标 DSH 实例无法解析模型「${requestedModel || '默认'}」的供应商，已回退默认配置执行`,
      };
    }
    await dshRpc('session/selectModel', {
      request: {
        sessionId,
        provider,
        model,
        ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
      },
    }, 8000);
    return { applied: true, provider, model, reasoningEffort: requestedEffort, fallbackNote: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      applied: false,
      fallbackNote: `目标 DSH 实例设置模型/思考强度 (${requestedModel || '默认'}${requestedEffort ? ` / ${requestedEffort}` : ''}) 失败，已回退默认配置继续执行：${msg.slice(0, 140)}`,
    };
  }
}

async function resolveWorkspaceCwd(client, relPath) {
  const projRes = await client.req('/api/projects', { timeoutMs: 6000 }).catch(() => ({ ok: false, json: {} }));
  const wsRoot = String(projRes.json?.workspaceRoot || '/workspace').replace(/\/+$/, '');
  const cleanRel = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!cleanRel) return wsRoot;
  const resolved = path.posix.normalize(`${wsRoot}/${cleanRel}`);
  if (!resolved.startsWith(wsRoot)) return wsRoot;
  return resolved;
}

async function executeDshDispatch(actor, dispatch, payload, target, client, signal) {
  const dshRpc = await createDshProxyCaller(client);
  const isStop = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
  let sessionId = (typeof payload.session_id === 'string' && payload.session_id.startsWith('session-'))
    ? payload.session_id
    : null;
  const pubOrigin = String(target.publicUrl || '').replace(/\/+$/, '');

  if (isStop) {
    if (!sessionId) {
      return { ok: true, session_url: `${pubOrigin}/dsh`, stop_status: 'stop_confirmed', summary: 'DSH 尚未绑定会话，已确认暂停' };
    }
    let cancelErr = null;
    try {
      await dshRpc('session/cancel', { request: { sessionId } }, 8000);
    } catch (e) {
      cancelErr = e instanceof Error ? e.message : String(e);
    }
    const postWait = await dshRpc('session/wait', { request: { sessionId, timeoutMs: 1200, afterSeq: 0, maxMessages: 5 } }, 5000).catch(() => null);
    const confirmed = !cancelErr && (postWait?.state?.running === false || postWait?.reason === 'idle');
    return {
      ok: confirmed,
      session_id: sessionId,
      session_url: `${pubOrigin}/dsh/s/${sessionId}`,
      live_running: !confirmed,
      stop_status: confirmed ? 'stop_confirmed' : 'stop_unverified',
      ...(confirmed ? {} : { error: cancelErr || 'DSH session still running after cancel' }),
    };
  }

  const effectiveSessionPath = payload.session_project_path || payload.project_path || 'projects/AM-推理框架调优';
  const cwd = await resolveWorkspaceCwd(client, effectiveSessionPath);
  const isHandoff = dispatch.action === 'handoff_resume';
  const isWakeup = dispatch.action === 'wakeup_branch';
  const isSyncObj = dispatch.action === 'sync_objective';
  const rawPrompt = isHandoff
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(
        payload.extra?.dsh_prompt
        || payload.extra?.prompt
        || (isWakeup ? (payload.extra?.question || payload.extra?.answer || '') : '')
        || (isSyncObj ? buildSyncObjectiveFallbackPrompt(payload) : ''),
      );
  const shouldRunTurn = ((dispatch.action === 'dsh_turn' || isWakeup || isSyncObj) && Boolean(rawPrompt.trim()))
    || (isHandoff && payload.extra?.auto_resume !== false && Boolean(rawPrompt.trim()));

  if (isHandoff) sessionId = null;
  if (!sessionId) {
    const created = await dshRpc('session/create', { request: { cwd } }, 15000);
    sessionId = String(created.sessionId);
  }
  const sessionUrl = `${pubOrigin}/dsh/s/${sessionId}`;

  if (!shouldRunTurn) {
    return {
      ok: true,
      session_id: sessionId,
      session_url: sessionUrl,
      model_turn_executed: false,
      tokens_delta: 0,
    };
  }

  const modelSel = (payload.llm_model || payload.reasoning_effort)
    ? { provider: payload.llm_provider || '', model: payload.llm_model || '', reasoningEffort: payload.reasoning_effort || '' }
    : null;
  const dshModelRes = await applyDshModel(dshRpc, sessionId, modelSel);
  const modelFallbackNote = dshModelRes?.fallbackNote || null;

  const built = buildEffectivePrompt(payload, rawPrompt.trim());
  const stateBefore = await dshRpc('session/state', { request: { sessionId } }, 10000);
  const beforeCursor = Number(stateBefore?.cursor || 0);
  const projBefore = await dshRpc('session/projections', { request: { sessionId } }, 10000).catch(() => null);
  const beforeAvail = hasValidDshTokenUsage(projBefore?.values?.tokenUsage);
  const tokensBefore = beforeAvail ? sumDshTokens(projBefore.values.tokenUsage) : null;

  const t0 = Date.now();
  await dshRpc('session/prompt', {
    request: {
      requestId: `am-req-${randomUUID()}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: built.prompt }],
      clientTimeZone: 'Asia/Shanghai',
    },
  }, 15000);

  const deadline = Date.now() + 180_000;
  let lastWait = null;
  let completedNormally = false;
  let cancelRequested = false;
  let cancelConfirmed = false;
  let cancelError = null;

  while (Date.now() < deadline && !signal?.aborted) {
    lastWait = await dshRpc('session/wait', {
      request: { sessionId, timeoutMs: 2500, afterSeq: beforeCursor, maxMessages: 40 },
    }, 15000);
    if (lastWait?.reason === 'input-required') {
      completedNormally = true;
      break;
    }
    if (lastWait?.reason === 'idle') {
      const hasText = extractAssistantTextFromRecords(lastWait?.output?.records || []).length > 0;
      const queueEmpty = !Array.isArray(lastWait?.state?.queue) || lastWait.state.queue.length === 0;
      const notRunning = lastWait?.state?.running === false;
      const cursorMoved = Number(lastWait?.state?.cursor || 0) > beforeCursor;
      if (notRunning && queueEmpty && (hasText || (cursorMoved && Date.now() - t0 > 4000) || Date.now() - t0 > 12_000)) {
        completedNormally = true;
        break;
      }
      await sleep(400);
    }
    const auth = await runnerAuthorizeDispatch(actor, dispatch.id, { mid_turn: true }).catch(() => ({ authorized: true }));
    if (auth && auth.authorized === false) {
      cancelRequested = true;
      try {
        await dshRpc('session/cancel', { request: { sessionId } }, 8000);
      } catch (ce) {
        cancelError = ce instanceof Error ? ce.message : String(ce);
      }
      const postW = await dshRpc('session/wait', { request: { sessionId, timeoutMs: 1200, afterSeq: beforeCursor, maxMessages: 20 } }, 5000).catch(() => null);
      if (postW) lastWait = postW;
      cancelConfirmed = !cancelError && (postW?.state?.running === false || postW?.reason === 'idle');
      break;
    }
  }

  const timedOutRunning = !completedNormally && !cancelRequested;
  const stopUnverified = (cancelRequested && !cancelConfirmed) || timedOutRunning;
  const projAfter = await dshRpc('session/projections', { request: { sessionId } }, 10000).catch(() => null);
  const afterAvail = hasValidDshTokenUsage(projAfter?.values?.tokenUsage);
  const tokensAfter = afterAvail ? sumDshTokens(projAfter.values.tokenUsage) : null;
  const comparable = beforeAvail && afterAvail && tokensAfter >= tokensBefore;
  const tokensDelta = comparable ? Math.max(0, tokensAfter - tokensBefore) : 0;
  const rawText = extractAssistantTextFromRecords(lastWait?.output?.records || []);
  const extractedVerdict = payload.extra?.oversight_mode ? extractStructuredBlock(rawText, 'am-oversight-verdict') : null;
  const extractedRect = !payload.extra?.oversight_mode ? extractStructuredBlock(rawText, 'am-rectification') : null;

  return {
    ok: !stopUnverified,
    session_id: sessionId,
    session_url: sessionUrl,
    live_running: stopUnverified,
    waiting_input: lastWait?.reason === 'input-required',
    ...(cancelConfirmed ? { stop_status: 'stop_confirmed' } : (stopUnverified ? { stop_status: 'stop_unverified' } : { stop_status: 'completed' })),
    model_turn_executed: true,
    ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
    tokens_delta: tokensDelta,
    usage_unconfirmed: !comparable,
    delivered_warning_ids: built.deliveredWarningIds,
    ...(built.deliveredRulesVersion ? { delivered_rules_version: built.deliveredRulesVersion } : {}),
    ...(extractedVerdict ? { oversight_verdict: extractedVerdict } : {}),
    ...(extractedRect ? { rectification_report: extractedRect } : {}),
    summary: rawText.slice(0, 1200) || (cancelConfirmed ? '⏹ 已响应控面强停并确认 DSH 中止' : '(DSH 已完成执行)'),
    ...(rawText ? { raw_output: rawText.slice(0, 15000) } : {}),
    ...(stopUnverified ? { error: cancelError || 'DSH session still running or timed out' } : {}),
  };
}

const AM_CODEX_QUEUE_MARKER_RE = /(?:^|\n)(?:\[AM·(?:TASK-|监管)|\[AM-(?:WAIT|DISPATCH):|【(?:独立监管非阻断纠偏提醒|子任务整改\/三方同步简报|A2A 独立监管|主控裁决|交付收尾|主控规则热更新同步)|\[已合并去重)/;
const AM_CODEX_WAIT_ID_RE = /(?:\[AM-WAIT:|wait_id=")([0-9a-f-]{8,64})/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function pruneStaleAgentMeshCodexQueue(client, sid, { preserveDistinctWaits = false, currentWaitId = '', skipIds = new Set() } = {}) {
  const qRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, {
    method: 'GET',
    timeoutMs: 6000,
  }).catch(() => ({ ok: false, json: null }));
  const items = Array.isArray(qRes.json?.queue)
    ? qRes.json.queue
    : (Array.isArray(qRes.json?.items) ? qRes.json.items : []);
  // Look up wait statuses in DB so already answered/cancelled [AM-WAIT:<id>] items are ALWAYS pruned instead of piling up!
  const candidateWaitIds = [];
  if (preserveDistinctWaits && items.length > 0) {
    const seenW = new Set();
    for (const it of items) {
      const m = String(it?.text || '').match(AM_CODEX_WAIT_ID_RE);
      const wid = m ? String(m[1]) : '';
      if (wid && UUID_RE.test(wid) && !seenW.has(wid)) {
        seenW.add(wid);
        candidateWaitIds.push(wid);
      }
    }
  }
  const closedWaitIds = new Set();
  if (candidateWaitIds.length > 0) {
    const wRows = await many(
      `SELECT id FROM tuning_waits WHERE id = ANY($1::uuid[]) AND status IN ('answered', 'cancelled')`,
      [candidateWaitIds],
    ).catch(() => []);
    for (const r of wRows) {
      if (r?.id) closedWaitIds.add(String(r.id));
    }
  }
  let removed = 0;
  for (const it of items) {
    const itemId = String(it?.id || '').trim();
    const txt = String(it?.text || '');
    if (!itemId || skipIds.has(itemId) || !AM_CODEX_QUEUE_MARKER_RE.test(txt)) continue;
    if (preserveDistinctWaits) {
      const m = txt.match(AM_CODEX_WAIT_ID_RE);
      const itemWaitId = m ? String(m[1]) : '';
      // AR05: Preserve unrelated STILL-OPEN wait_id items; prune any wait_id already answered/cancelled in DB!
      if (itemWaitId && !closedWaitIds.has(itemWaitId) && (!currentWaitId || itemWaitId !== currentWaitId)) continue;
    }
    const del = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      timeoutMs: 5000,
    }).catch(() => ({ ok: false }));
    if (del.ok) removed += 1;
  }
  return { before: items.length, removed, pruned_closed_waits: closedWaitIds.size };
}

/**
 * T02 & S06: Extract assistant output strictly bound to a specific dispatched turn!
 * Priority 1: Anchor to the user message containing `[AM-DISPATCH:<dispatchId>]`, collecting ONLY assistant messages after it and BEFORE the next user message.
 * Priority 2: When gateway normalizes/abbreviates user text, anchor to the 0-based `targetUserOrdinal`-th user message, collecting ONLY assistant messages strictly between it and the next user message.
 * NEVER falls back to `lastMessagePreview` or assistant replies from later unrelated turns!
 */
function extractTurnBoundReply(items, { dispatchId = null, targetUserOrdinal = null, harness = 'codex' } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  const normalized = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (harness === 'agy') {
      const role = String(item.role || '').toLowerCase();
      const text = typeof item.text === 'string' ? item.text : '';
      if (role === 'user' || role === 'assistant') {
        normalized.push({ role, text });
      }
    } else {
      const inner = item?.data?.item && typeof item.data.item === 'object' ? item.data.item : item?.data;
      const k = String(item?.kind || inner?.type || '').toLowerCase();
      const text = typeof inner?.text === 'string'
        ? inner.text
        : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
      if (k === 'usermessage' || String(inner?.role || '').toLowerCase() === 'user') {
        normalized.push({ role: 'user', text });
      } else if (k === 'agentmessage' || k === 'assistantmessage' || k === 'message') {
        normalized.push({ role: 'assistant', text });
      }
    }
  }
  const userIndices = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i].role === 'user') userIndices.push(i);
  }
  let anchorPos = -1;
  if (dispatchId) {
    const marker = `[AM-DISPATCH:${dispatchId}]`;
    for (let u = userIndices.length - 1; u >= 0; u--) {
      const idx = userIndices[u];
      if (normalized[idx].text.includes(marker)) {
        anchorPos = u;
        break;
      }
    }
  }
  if (anchorPos < 0 && targetUserOrdinal != null && Number.isInteger(Number(targetUserOrdinal)) && Number(targetUserOrdinal) >= 0) {
    const ord = Number(targetUserOrdinal);
    if (ord < userIndices.length) {
      anchorPos = ord;
    } else {
      return '';
    }
  }
  if (anchorPos < 0 && !dispatchId && targetUserOrdinal == null && userIndices.length > 0) {
    anchorPos = userIndices.length - 1;
  }
  if (anchorPos < 0) return '';
  const startIdx = userIndices[anchorPos] + 1;
  const endIdx = anchorPos + 1 < userIndices.length ? userIndices[anchorPos + 1] : normalized.length;
  const parts = [];
  for (let i = startIdx; i < endIdx; i++) {
    if (normalized[i].role === 'assistant' && normalized[i].text.trim()) {
      parts.push(normalized[i].text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

async function executeCodexDispatch(dispatch, payload, target, client, siblingSids = new Set()) {
  const pubOrigin = String(target.publicUrl || '').replace(/\/+$/, '');
  const isStop = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
  const effectiveSessionPath = payload.session_project_path || payload.project_path || 'projects/AM-推理框架调优';
  let sid = (typeof payload.session_id === 'string' && payload.session_id.startsWith('ses_')) ? payload.session_id : null;
  if (dispatch.action === 'handoff_resume') {
    const prevHoSid = typeof dispatch.result_json?.handoff_target_session_id === 'string' && dispatch.result_json.handoff_target_session_id.startsWith('ses_')
      ? dispatch.result_json.handoff_target_session_id
      : null;
    sid = prevHoSid;
  }

  if (isStop) {
    let pruned = { before: 0, removed: 0 };
    if (sid) {
      if (payload.extra?.clear_goal === true) {
        await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
          method: 'DELETE',
          timeoutMs: 6000,
        }).catch(() => {});
      }
      pruned = await pruneStaleAgentMeshCodexQueue(client, sid).catch(() => ({ before: 0, removed: 0 }));
      const intRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/interrupt`, {
        method: 'POST',
        body: {},
        timeoutMs: 8000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
      if (!intRes.ok && intRes.status !== 404) {
        const errTxt = String(intRes.json?.error?.message || intRes.error || `HTTP ${intRes.status}`);
        return {
          ok: false,
          session_id: sid,
          session_url: `${pubOrigin}/s/${encodeURIComponent(sid)}`,
          stop_status: 'stop_unverified',
          live_running: true,
          queue_pruned: pruned.removed,
          error: `Codex interrupt failed (${intRes.status || 'network'}): ${errTxt}`,
          summary: `⚠️ Codex 中止请求未获网关确认 (${errTxt})，拒绝提前放卡`,
        };
      }
      if (intRes.status !== 404) {
        let stillRunning = false;
        let checkErr = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await sleep(350);
          const checkRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}`, { method: 'GET', timeoutMs: 6000 })
            .catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
          if (!checkRes.ok) {
            if (checkRes.status === 404) { stillRunning = false; checkErr = ''; break; }
            checkErr = String(checkRes.json?.error?.message || checkRes.error || `HTTP ${checkRes.status}`);
            stillRunning = true;
            continue;
          }
          checkErr = '';
          stillRunning = Boolean(checkRes.json?.session?.running || checkRes.json?.turn?.running);
          if (!stillRunning) break;
        }
        if (stillRunning || checkErr) {
          return {
            ok: false,
            session_id: sid,
            session_url: `${pubOrigin}/s/${encodeURIComponent(sid)}`,
            stop_status: 'stop_unverified',
            live_running: true,
            queue_pruned: pruned.removed,
            error: checkErr ? `Codex stop verify failed: ${checkErr}` : `Codex session ${sid} still running after interrupt`,
            summary: `⚠️ Codex 会话 ${sid} 中止后仍处于运行态或状态无法确认，已保持卡位隔离禁止放卡`,
          };
        }
      }
    }
    return {
      ok: true,
      ...(sid ? { session_id: sid } : {}),
      session_url: sid ? `${pubOrigin}/s/${encodeURIComponent(sid)}` : pubOrigin,
      stop_status: 'stop_confirmed',
      live_running: false,
      queue_pruned: pruned.removed,
      summary: sid
        ? `已中止 Codex 会话 ${sid}${pruned.removed > 0 ? `（并清空 ${pruned.removed} 条残留排队指令）` : ''}`
        : `Codex 分支 ${dispatch.branch_key} 已确认暂停`,
    };
  }

  const tag = payload.extra?.oversight_mode ? 'AM·监管' : `AM·TASK-${payload.task_number ?? '?'}`;
  const rawTitle = payload.branch_title || payload.branch_key;
  const forceNewSession = payload.extra?.force_new_session === true || payload.extra?.context_rotated === true;
  const rotIdx = Number(payload.extra?.session_rotation_index || 0);
  const rotatedFromSid = String(payload.extra?.rotated_from_session_id || '');
  const baseTitle = payload.branch_key && rawTitle !== payload.branch_key
    ? `[${tag}] ${rawTitle} (${payload.branch_key})`
    : `[${tag}] ${rawTitle}`;
  const title = forceNewSession
    ? `${baseTitle} · R${rotIdx > 0 ? rotIdx : Date.now().toString(36).slice(-4)}`
    : baseTitle;
  const legacyTitle = `[${tag}] ${rawTitle}`;

  if (forceNewSession) {
    sid = null;
  }

  if (!sid && !forceNewSession && dispatch.action !== 'handoff_resume') {
    const listRes = await client.req('/api/sessions', { method: 'GET', timeoutMs: 8000 }).catch(() => ({ ok: false, json: null }));
    if (listRes.ok && Array.isArray(listRes.json?.sessions)) {
      const existing = listRes.json.sessions.find(s => !s.archivedAt
        && !siblingSids.has(String(s.id || ''))
        && (!rotatedFromSid || String(s.id || '') !== rotatedFromSid)
        && (s.title === title || s.title === legacyTitle));
      if (existing?.id) sid = String(existing.id);
    }
  }

  let preTurnUserCount = 0;
  let autoPolicyRotatedFrom = '';
  let autoPolicyReason = '';
  let autoPolicyCarriedPrompts = [];
  let autoPolicyDrainedQueueIds = [];
  if (sid && !forceNewSession && dispatch.action !== 'pause_branch' && dispatch.action !== 'terminate_branch') {
    const histPre = await client.req(`/api/sessions/${encodeURIComponent(sid)}/history?limit=120`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
    const histEntries = Array.isArray(histPre.json?.entries) ? histPre.json.entries : [];
    const poisonPre = inspectCodexHistoryForPolicyPoison(histEntries);
    if (poisonPre?.poisoned) {
      autoPolicyRotatedFrom = sid;
      autoPolicyReason = poisonPre.error;
      const drained = await drainCodexQueuedPrompts(client, sid);
      autoPolicyCarriedPrompts = drained.texts;
      autoPolicyDrainedQueueIds = drained.ids;
      sid = null;
      preTurnUserCount = 0;
    } else if (histEntries.length) {
      preTurnUserCount = histEntries.filter(e => String(e?.kind || e?.data?.role || '').toLowerCase() === 'usermessage' || String(e?.data?.role || '').toLowerCase() === 'user').length;
    }
  }
  if (!sid) {
    const createTitle = autoPolicyRotatedFrom
      ? `${baseTitle} · P${Date.now().toString(36).slice(-4)}`
      : title;
    const createRes = await client.req('/api/sessions', {
      method: 'POST',
      body: { title: createTitle, ...(effectiveSessionPath ? { folder: effectiveSessionPath } : {}) },
      timeoutMs: 12000,
    });
    if (!createRes.ok || !createRes.json?.session?.id) {
      const errDetail = createRes.json?.error?.message || createRes.json?.error?.code || createRes.text?.slice(0, 160) || `HTTP ${createRes.status}`;
      const err = new Error(`POST /api/sessions failed (${createRes.status}): ${errDetail}`);
      if (!createRes.status || createRes.status >= 500 || createRes.status === 429) {
        err.transientGateway = true;
      }
      throw err;
    }
    sid = String(createRes.json.session.id);
    preTurnUserCount = 0;
  }

  let modelFallbackNote = null;
  if (payload.llm_model || payload.reasoning_effort) {
    const patchRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      body: {
        ...(payload.llm_model ? { model: String(payload.llm_model) } : {}),
        ...(payload.reasoning_effort ? { effort: String(payload.reasoning_effort) } : {}),
      },
      timeoutMs: 8000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!patchRes.ok) {
      const errDetail = patchRes.json?.error?.message || patchRes.json?.error?.code || patchRes.error || `HTTP ${patchRes.status}`;
      modelFallbackNote = `目标 Codex 实例未能应用指定模型/思考强度 (${payload.llm_model || '默认'}${payload.reasoning_effort ? ` / ${payload.reasoning_effort}` : ''})，已按目标实例默认配置继续执行：${String(errDetail).slice(0, 140)}`;
      console.warn(`[tuning-worker] Codex PATCH model/effort failed for ${sid}: ${errDetail}`);
    }
  }

  // Native in-place /compact right before sending the AGY turn when scheduled (keeps EXACT same session_id!)
  if (payload.extra?.native_compact_first === true && sid && !alreadyRunning) {
    const cRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      headers: agyHeaders,
      body: { prompt: '/compact' },
      timeoutMs: 20000,
    }).catch(() => ({ ok: false }));
    if (cRes.ok) {
      for (let i = 0; i < 12; i += 1) {
        await new Promise(r => setTimeout(r, 1500));
        const st = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, { method: 'GET', timeoutMs: 5000 }).catch(() => ({ ok: false, json: null }));
        if (st.ok && !st.json?.busy && !st.json?.running) break;
      }
    }
  }

  const baseRawPrompt = dispatch.action === 'handoff_resume'
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(
        payload.extra?.dsh_prompt
        || payload.extra?.prompt
        || (dispatch.action === 'wakeup_branch' ? (payload.extra?.question || payload.extra?.answer || '') : '')
        || (dispatch.action === 'sync_objective' ? buildSyncObjectiveFallbackPrompt(payload) : '')
        || (dispatch.action === 'spawn_session' ? payload.brief || '' : ''),
      );
  const rawPrompt = autoPolicyRotatedFrom && baseRawPrompt.trim()
    ? buildPolicyRotationRecoveryPrompt({
        taskNumber: payload.task_number,
        workflowId: dispatch.workflow_id,
        branchKey: payload.branch_key || dispatch.branch_key,
        branchTitle: payload.branch_title || payload.branch_key || dispatch.branch_key,
        fromSessionId: autoPolicyRotatedFrom,
        storageRoot: payload.remote_storage_root || '',
        lastSummary: '',
        interruptedPrompts: [...autoPolicyCarriedPrompts, baseRawPrompt.trim()],
      })
    : baseRawPrompt;
  const goalAction = String(payload.extra?.goal_action || '').trim().toLowerCase();
  const goalObjective = String(payload.extra?.goal_objective || '').trim();
  let goalSyncNote = '';
  if (goalAction === 'clear') {
    await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'DELETE',
      timeoutMs: 6000,
    }).catch(() => {});
    goalSyncNote = '已清除目标模式';
  } else if (goalAction === 'set' && goalObjective) {
    const gSetRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'POST',
      body: { objective: goalObjective },
      timeoutMs: 8000,
    }).catch(() => ({ ok: false }));
    if (gSetRes.ok) goalSyncNote = '已开启 Codex 目标模式';
  } else if (goalAction === 'update' && goalObjective) {
    let gUpdRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'PATCH',
      body: { objective: goalObjective },
      timeoutMs: 8000,
    }).catch(() => ({ ok: false }));
    if (!gUpdRes.ok) {
      gUpdRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
        method: 'POST',
        body: { objective: goalObjective },
        timeoutMs: 8000,
      }).catch(() => ({ ok: false }));
    }
    if (gUpdRes.ok) goalSyncNote = '已实时更新 Codex 目标模式';
  }

  let turnStarted = false;
  let steeredDuringRun = false;
  let turnWarn = '';
  let deliveredWarningIds = [];
  let deliveredRulesVersion = null;
  let queuePrunedCount = 0;
  let queuedDuringRun = false;
  let queueItemId = '';
  if (rawPrompt.trim() && !(dispatch.action === 'handoff_resume' && payload.extra?.auto_resume === false)) {
    const built = buildEffectivePrompt(payload, rawPrompt.trim());
    deliveredWarningIds = built.deliveredWarningIds || [];
    deliveredRulesVersion = built.deliveredRulesVersion || null;
    const waitIdTag = payload.extra?.wait_id ? `[AM-WAIT:${payload.extra.wait_id}] ` : '';
    const dispatchTag = `[AM-DISPATCH:${dispatch.id}] `;
    const markedPrompt = built.prompt.includes(`[AM-DISPATCH:${dispatch.id}]`)
      ? built.prompt
      : `${dispatchTag}\n${built.prompt}`;
    let turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
      method: 'POST',
      body: { text: markedPrompt },
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!turnRes.ok && turnRes.status === 409 && payload.extra?.steer_now === true) {
      const steerRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/steer`, {
        method: 'POST',
        body: { text: markedPrompt },
        timeoutMs: 12000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
      if (steerRes.ok) {
        turnRes = steerRes;
        steeredDuringRun = true;
      }
    }
    if (!turnRes.ok && turnRes.status === 409) {
      queuedDuringRun = true;
      const preQ = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
      const preIds = new Set((Array.isArray(preQ.json?.queue) ? preQ.json.queue : []).map(it => String(it?.id || '')).filter(Boolean));
      const queuedText = `${waitIdTag}${dispatchTag}[已合并去重：当前会话运行中，已安全入队本条最新主控/A2A 指令；独立 wait_id 提问均保留]\n\n${built.prompt}`;
      turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, {
        method: 'POST',
        body: { text: queuedText },
        timeoutMs: 12000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
      if (turnRes.ok) {
        const postQ = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
        const newIds = new Set(
          (Array.isArray(postQ.json?.queue) ? postQ.json.queue : [])
            .map(it => String(it?.id || ''))
            .filter(idVal => idVal && !preIds.has(idVal)),
        );
        if (turnRes.json?.item?.id) {
          queueItemId = String(turnRes.json.item.id);
          newIds.add(queueItemId);
        } else if (turnRes.json?.id) {
          queueItemId = String(turnRes.json.id);
          newIds.add(queueItemId);
        } else if (newIds.size > 0) {
          queueItemId = [...newIds][0];
        }
        const pruned = await pruneStaleAgentMeshCodexQueue(client, sid, {
          preserveDistinctWaits: true,
          currentWaitId: String(payload.extra?.wait_id || ''),
          skipIds: newIds,
        }).catch(() => ({ before: 0, removed: 0 }));
        queuePrunedCount = pruned.removed;
      }
    }
    if (turnRes.ok) {
      turnStarted = !queuedDuringRun;
      if (autoPolicyRotatedFrom && autoPolicyDrainedQueueIds.length > 0) {
        await clearCodexQueueItems(client, autoPolicyRotatedFrom, autoPolicyDrainedQueueIds).catch(() => {});
      }
      if (autoPolicyRotatedFrom) {
        console.info(`[tuning-worker] Pre-dispatch auto-rotated poisoned Codex session ${autoPolicyRotatedFrom} -> ${sid} for ${dispatch.branch_key} (${autoPolicyReason.slice(0, 120)})`);
      }
    } else {
      turnWarn = String(turnRes.json?.error?.message || turnRes.json?.error?.code || turnRes.error || `HTTP ${turnRes.status}`);
      console.warn(`[tuning-worker] Codex /turns failed for ${sid}: ${turnWarn}`);
      if (isSessionUsageLimitError(turnRes.json?.error?.code || '', turnWarn)) {
        const qErr = new Error(`Codex usage limit reached: ${turnWarn}`);
        qErr.quotaExhausted = true;
        qErr.sessionId = sid;
        qErr.resetHint = extractUsageLimitResetHint(turnWarn);
        qErr.interruptedPrompt = rawPrompt.trim();
        throw qErr;
      }
      if (!turnRes.status || turnRes.status >= 500 || turnRes.status === 429) {
        const gErr = new Error(`Codex ${queuedDuringRun ? '/queue' : '/turns'} gateway error (${turnRes.status || 'network'}): ${turnWarn}`);
        gErr.transientGateway = true;
        gErr.sessionId = sid;
        gErr.sessionUrl = `${pubOrigin}/s/${encodeURIComponent(sid)}`;
        throw gErr;
      }
    }
  }
  const deliveryState = queuedDuringRun ? 'queued' : (steeredDuringRun ? 'steered' : (turnStarted ? 'executed' : 'bound'));
  return {
    ok: true,
    session_id: sid,
    session_url: `${pubOrigin}/s/${encodeURIComponent(sid)}`,
    delivery_state: deliveryState,
    model_turn_executed: turnStarted,
    ...(turnStarted ? { target_user_ordinal: preTurnUserCount } : {}),
    ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
    ...(deliveredWarningIds.length ? { delivered_warning_ids: deliveredWarningIds } : {}),
    ...(deliveredRulesVersion ? { delivered_rules_version: deliveredRulesVersion } : {}),
    ...(steeredDuringRun ? { steered_during_run: true } : {}),
    ...(queuedDuringRun ? { queued_during_run: true, queue_pruned: queuePrunedCount, ...(queueItemId ? { queue_item_id: queueItemId } : {}) } : {}),
    live_running: turnStarted || queuedDuringRun,
    summary: steeredDuringRun
      ? `Codex 会话 ${sid} 运行中，已实时插话送达最新消息${goalSyncNote ? `（${goalSyncNote}）` : ''}`
      : queuedDuringRun
        ? `Codex 会话 ${sid} 运行中，已安全入队最新指令${queuePrunedCount > 0 ? `（清理 ${queuePrunedCount} 条过期重复排队）` : ''}${goalSyncNote ? `（${goalSyncNote}）` : ''}`
        : turnStarted
          ? `已通过 Codex 会话 ${sid} 下发并启动执行${goalSyncNote ? `（${goalSyncNote}）` : ''}`
          : `已绑定 Codex 会话 ${sid}（待命${turnWarn ? ` · ${turnWarn}` : ''}）`,
  };
}

async function executeAgyDispatch(dispatch, payload, target, client, siblingSids = new Set()) {
  const pubOrigin = String(target.publicUrl || '').replace(/\/+$/, '');
  const isStop = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
  const effectiveSessionPath = payload.session_project_path || payload.project_path || 'projects/AM-推理框架调优';
  const agyHeaders = { 'x-codexweb-agy': '1' };
  let sid = (typeof payload.session_id === 'string' && payload.session_id && !payload.session_id.startsWith('agy_pending_') && !payload.session_id.startsWith('ses_') && !payload.session_id.startsWith('dsh_'))
    ? payload.session_id
    : null;
  if (dispatch.action === 'handoff_resume') {
    const prevHoSid = typeof dispatch.result_json?.handoff_target_session_id === 'string'
      && dispatch.result_json.handoff_target_session_id
      && !dispatch.result_json.handoff_target_session_id.startsWith('agy_pending_')
      ? dispatch.result_json.handoff_target_session_id
      : null;
    sid = prevHoSid;
  }

  if (isStop) {
    if (sid) {
      if (payload.extra?.clear_goal === true) {
        await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/goal`, {
          method: 'POST',
          headers: agyHeaders,
          body: { action: 'clear' },
          timeoutMs: 6000,
        }).catch(() => {});
      }
      const canRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/cancel`, {
        method: 'POST',
        headers: agyHeaders,
        body: {},
        timeoutMs: 8000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
      if (!canRes.ok && canRes.status !== 404) {
        const errTxt = String(canRes.json?.error?.message || canRes.json?.error || canRes.error || `HTTP ${canRes.status}`);
        return {
          ok: false,
          session_id: sid,
          session_url: `${pubOrigin}/agy/s/${encodeURIComponent(sid)}`,
          stop_status: 'stop_unverified',
          live_running: true,
          error: `AGY cancel failed (${canRes.status || 'network'}): ${errTxt}`,
          summary: `⚠️ AGY 中止请求未获网关确认 (${errTxt})，拒绝提前放卡`,
        };
      }
      if (canRes.status !== 404) {
        let stillRunning = false;
        let checkErr = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await sleep(350);
          const checkRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, { method: 'GET', timeoutMs: 6000 })
            .catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
          if (!checkRes.ok) {
            if (checkRes.status === 404) { stillRunning = false; checkErr = ''; break; }
            checkErr = String(checkRes.json?.error?.message || checkRes.error || `HTTP ${checkRes.status}`);
            stillRunning = true;
            continue;
          }
          checkErr = '';
          stillRunning = Boolean(checkRes.json?.busy || checkRes.json?.running);
          if (!stillRunning) break;
        }
        if (stillRunning || checkErr) {
          return {
            ok: false,
            session_id: sid,
            session_url: `${pubOrigin}/agy/s/${encodeURIComponent(sid)}`,
            stop_status: 'stop_unverified',
            live_running: true,
            error: checkErr ? `AGY stop verify failed: ${checkErr}` : `AGY session ${sid} still running after cancel`,
            summary: `⚠️ AGY 会话 ${sid} 中止后仍处于运行态或状态无法确认，已保持卡位隔离禁止放卡`,
          };
        }
      }
    }
    return {
      ok: true,
      session_id: sid || `agy_pending_${String(dispatch.workflow_id).slice(0, 8)}_${dispatch.branch_key}`,
      session_url: sid ? `${pubOrigin}/agy/s/${encodeURIComponent(sid)}` : `${pubOrigin}/agy`,
      stop_status: 'stop_confirmed',
      live_running: false,
      summary: sid ? `已中止 AGY 会话 ${sid}` : `AGY 分支 ${dispatch.branch_key} 已确认暂停`,
    };
  }

  const agyTag = payload.extra?.oversight_mode ? 'AM·监管' : `AM·TASK-${payload.task_number ?? '?'}`;
  const forceNewAgySession = payload.extra?.force_new_session === true || payload.extra?.context_rotated === true;
  const agyRotIdx = Number(payload.extra?.session_rotation_index || 0);
  const agyRotatedFromSid = String(payload.extra?.rotated_from_session_id || '');
  const baseAgyTitle = `[${agyTag}] ${payload.branch_title || payload.branch_key}`;
  const agyTitle = forceNewAgySession
    ? `${baseAgyTitle} · R${agyRotIdx > 0 ? agyRotIdx : Date.now().toString(36).slice(-4)}`
    : baseAgyTitle;
  const agyAttnText = (payload.extra?.oversight_mode
    ? `AM·监管·T${payload.task_number ?? '?'}`
    : `AM·T${payload.task_number ?? '?'}·${payload.branch_key}`
  ).slice(0, 24);
  let configOptions = [];
  let alreadyRunning = false;
  if (forceNewAgySession) {
    sid = null;
  }
  if (!sid && !forceNewAgySession && dispatch.action === 'spawn_session') {
    const listRes = await client.req('/integrations/agy/api/sessions', { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
    if (listRes.ok && Array.isArray(listRes.json?.sessions)) {
      const existing = listRes.json.sessions.find(s => !s.web?.archived
        && !siblingSids.has(String(s.sessionId || ''))
        && (!agyRotatedFromSid || String(s.sessionId || '') !== agyRotatedFromSid)
        && (s.web?.attentionLabel?.text === agyAttnText || s.title === agyTitle));
      if (existing?.sessionId) {
        sid = String(existing.sessionId);
        alreadyRunning = Boolean(existing.running);
      }
    }
  }

  let preTurnUserCount = 0;
  let agyAutoPolicyRotatedFrom = '';
  let agyAutoPolicyReason = '';
  if (sid && !forceNewAgySession && dispatch.action !== 'pause_branch' && dispatch.action !== 'terminate_branch') {
    let viewRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, {
      method: 'GET',
      timeoutMs: 6000,
    }).catch(() => ({ ok: false, json: null }));
    if (!viewRes.ok || viewRes.json?.loaded !== true) {
      const openRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/open`, {
        method: 'POST',
        headers: agyHeaders,
        body: { slim: true },
        timeoutMs: 25000,
      }).catch(() => ({ ok: false, json: null }));
      if (openRes.ok && openRes.json) {
        viewRes = openRes;
      }
    }
    const agyPoisonPre = viewRes.ok ? inspectAgyViewForPolicyPoison(viewRes.json) : null;
    if (agyPoisonPre?.poisoned) {
      agyAutoPolicyRotatedFrom = sid;
      agyAutoPolicyReason = agyPoisonPre.error;
      sid = null;
      alreadyRunning = false;
      preTurnUserCount = 0;
    } else {
      if (viewRes.ok && (viewRes.json?.busy || viewRes.json?.running)) {
        alreadyRunning = true;
      }
      if (viewRes.ok && Array.isArray(viewRes.json?.configOptions)) {
        configOptions = viewRes.json.configOptions;
      }
      if (viewRes.ok && Array.isArray(viewRes.json?.messages)) {
        preTurnUserCount = viewRes.json.messages.filter(m => String(m?.role || '').toLowerCase() === 'user').length;
      }
    }
  }
  if (!sid) {
    const title = agyAutoPolicyRotatedFrom
      ? `${baseAgyTitle} · P${Date.now().toString(36).slice(-4)}`
      : agyTitle;
    const createRes = await client.req('/integrations/agy/api/sessions', {
      method: 'POST',
      headers: agyHeaders,
      body: { cwd: effectiveSessionPath, title },
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    const createdSess = createRes.json?.session || createRes.json;
    const createdId = String(createdSess?.sessionId || createdSess?.id || '').trim();
    if (!createRes.ok || !createdId) {
      const reason = createRes.json?.error?.code || createRes.json?.error || createRes.error || `HTTP ${createRes.status}`;
      if (!createRes.status || createRes.status >= 500 || createRes.status === 429) {
        const gErr = new Error(`AGY /sessions gateway error (${createRes.status || 'network'}): ${reason}`);
        gErr.transientGateway = true;
        throw gErr;
      }
      return {
        ok: true,
        session_id: `agy_pending_${String(dispatch.workflow_id).slice(0, 8)}_${dispatch.branch_key}`,
        session_url: `${pubOrigin}/agy`,
        model_turn_executed: false,
        live_running: false,
        summary: `AGY 会话暂未自动启动（${reason}），交接简报已就绪，请在 AGY 界面继续`,
      };
    }
    sid = createdId;
    preTurnUserCount = 0;
    if (Array.isArray(createdSess?.configOptions)) configOptions = createdSess.configOptions;
    if (agyAutoPolicyRotatedFrom) {
      console.info(`[tuning-worker] Pre-dispatch auto-rotated poisoned AGY session ${agyAutoPolicyRotatedFrom} -> ${sid} for ${dispatch.branch_key} (${agyAutoPolicyReason.slice(0, 120)})`);
    }
  }

  const emoji = payload.extra?.oversight_mode ? '🛡️' : payload.role === 'master' ? '🎯' : payload.track === 'track_fast' ? '⚡' : '🧪';
  const attnText = (payload.extra?.oversight_mode
    ? `AM·监管·T${payload.task_number ?? '?'}`
    : `AM·T${payload.task_number ?? '?'}·${payload.branch_key}`
  ).slice(0, 24);
  await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/metadata`, {
    method: 'POST',
    headers: agyHeaders,
    body: { attentionLabel: { emoji, text: attnText } },
    timeoutMs: 8000,
  }).catch(() => {});

  const agyFallbackParts = [];
  if (payload.llm_model && !alreadyRunning) {
    const modelCfgRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/config`, {
      method: 'POST',
      headers: agyHeaders,
      body: { configId: 'model', value: String(payload.llm_model) },
      timeoutMs: 8000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!modelCfgRes.ok) {
      const errDetail = modelCfgRes.json?.error?.message || modelCfgRes.json?.error || modelCfgRes.error || `HTTP ${modelCfgRes.status}`;
      agyFallbackParts.push(`模型「${payload.llm_model}」不可用 (${String(errDetail).slice(0, 80)})`);
    }
  }
  if (payload.reasoning_effort && !alreadyRunning) {
    const effortOpt = configOptions.find(o => {
      const k = String(o?.category || o?.id || '').toLowerCase();
      return k.includes('thought') || k.includes('think') || k.includes('effort') || k.includes('reason');
    });
    const effortConfigId = String(effortOpt?.id || 'thought_level');
    const effCfgRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/config`, {
      method: 'POST',
      headers: agyHeaders,
      body: { configId: effortConfigId, value: String(payload.reasoning_effort) },
      timeoutMs: 8000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!effCfgRes.ok) {
      const errDetail = effCfgRes.json?.error?.message || effCfgRes.json?.error || effCfgRes.error || `HTTP ${effCfgRes.status}`;
      agyFallbackParts.push(`思考强度「${payload.reasoning_effort}」不可用 (${String(errDetail).slice(0, 80)})`);
    }
  }
  const modelFallbackNote = agyFallbackParts.length
    ? `目标 AGY 实例未命中指定配置（${agyFallbackParts.join('；')}），已按目标实例默认配置继续执行`
    : null;

  // Native in-place /compact right before sending the AGY turn when scheduled (keeps EXACT same session_id!)
  if (payload.extra?.native_compact_first === true && sid && !alreadyRunning) {
    const cRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      headers: agyHeaders,
      body: { prompt: '/compact' },
      timeoutMs: 20000,
    }).catch(() => ({ ok: false }));
    if (cRes.ok) {
      for (let i = 0; i < 12; i += 1) {
        await new Promise(r => setTimeout(r, 1500));
        const st = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, { method: 'GET', timeoutMs: 5000 }).catch(() => ({ ok: false, json: null }));
        if (st.ok && !st.json?.busy && !st.json?.running) break;
      }
    }
  }

  const rawPrompt = dispatch.action === 'handoff_resume'
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(
        payload.extra?.dsh_prompt
        || payload.extra?.prompt
        || (dispatch.action === 'wakeup_branch' ? (payload.extra?.question || payload.extra?.answer || '') : '')
        || (dispatch.action === 'sync_objective' ? buildSyncObjectiveFallbackPrompt(payload) : '')
        || (dispatch.action === 'spawn_session' ? payload.brief || '' : ''),
      );
  const skipDuplicateSpawn = dispatch.action === 'spawn_session' && alreadyRunning;
  let turnStarted = alreadyRunning;
  let goalHandled = false;
  let goalSyncNote = '';
  let deliveredWarningIds = [];
  let deliveredRulesVersion = null;
  const agyGoalAction = String(payload.extra?.goal_action || '').trim().toLowerCase();
  const agyGoalObjective = String(payload.extra?.goal_objective || '').trim().slice(0, 9600);

  if (agyGoalAction === 'clear') {
    await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'POST',
      headers: agyHeaders,
      body: { action: 'clear' },
      timeoutMs: 6000,
    }).catch(() => {});
    goalSyncNote = '已清除 AGY 目标模式';
  } else if (!skipDuplicateSpawn && agyGoalAction === 'set' && agyGoalObjective && !(dispatch.action === 'handoff_resume' && payload.extra?.auto_resume === false)) {
    const goalRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'POST',
      headers: agyHeaders,
      body: { action: 'set', objective: agyGoalObjective, startNow: true },
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (goalRes.ok) {
      turnStarted = true;
      goalHandled = true;
      goalSyncNote = '已开启 AGY 目标模式并启动执行';
    }
  } else if (!skipDuplicateSpawn && agyGoalAction === 'update' && agyGoalObjective) {
    let goalRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/goal`, {
      method: 'POST',
      headers: agyHeaders,
      body: { action: 'update', objective: agyGoalObjective },
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!goalRes.ok) {
      goalRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/goal`, {
        method: 'POST',
        headers: agyHeaders,
        body: { action: 'set', objective: agyGoalObjective, startNow: true },
        timeoutMs: 15000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    }
    if (goalRes.ok) {
      turnStarted = true;
      goalHandled = true;
      goalSyncNote = '已实时更新 AGY 目标模式并同步引导';
    }
  }

  if (!goalHandled && !skipDuplicateSpawn && rawPrompt.trim() && !(dispatch.action === 'handoff_resume' && payload.extra?.auto_resume === false)) {
    const effectiveAgyRaw = agyAutoPolicyRotatedFrom
      ? buildPolicyRotationRecoveryPrompt({
          taskNumber: payload.task_number,
          workflowId: dispatch.workflow_id,
          branchKey: payload.branch_key || dispatch.branch_key,
          branchTitle: payload.branch_title || payload.branch_key || dispatch.branch_key,
          fromSessionId: agyAutoPolicyRotatedFrom,
          storageRoot: payload.remote_storage_root || '',
          lastSummary: '',
          interruptedPrompts: [rawPrompt.trim()],
        })
      : rawPrompt.trim();
    const built = buildEffectivePrompt(payload, effectiveAgyRaw);
    deliveredWarningIds = built.deliveredWarningIds || [];
    deliveredRulesVersion = built.deliveredRulesVersion || null;
    const markedPrompt = built.prompt.includes(`[AM-DISPATCH:${dispatch.id}]`)
      ? built.prompt
      : `[AM-DISPATCH:${dispatch.id}]\n${built.prompt}`;
    const promptBody = {
      prompt: markedPrompt,
      ...(dispatch.action !== 'spawn_session' ? { enqueue: true } : {}),
      ...(payload.extra?.steer_now === true ? { steer: true } : {}),
    };
    let promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      headers: agyHeaders,
      body: promptBody,
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!promptRes.ok && /not\s+loaded/i.test(String(promptRes.json?.error?.message || promptRes.json?.error || promptRes.error || ''))) {
      await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/open`, {
        method: 'POST',
        headers: agyHeaders,
        body: { slim: true },
        timeoutMs: 25000,
      }).catch(() => {});
      promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/prompt`, {
        method: 'POST',
        headers: agyHeaders,
        body: promptBody,
        timeoutMs: 15000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    }
    if (promptRes.ok) {
      turnStarted = true;
    } else {
      const agyErrTxt = String(promptRes.json?.error?.message || promptRes.json?.error || promptRes.error || `HTTP ${promptRes.status}`);
      console.warn(`[tuning-worker] AGY /prompt failed for ${sid}: ${agyErrTxt}`);
      if (isSessionUsageLimitError(promptRes.json?.error?.code || '', agyErrTxt)) {
        const qErr = new Error(`AGY usage limit reached: ${agyErrTxt}`);
        qErr.quotaExhausted = true;
        qErr.sessionId = sid;
        qErr.resetHint = extractUsageLimitResetHint(agyErrTxt);
        qErr.interruptedPrompt = rawPrompt.trim();
        throw qErr;
      }
      if (!promptRes.status || promptRes.status >= 500 || promptRes.status === 429) {
        const gErr = new Error(`AGY /prompt gateway error (${promptRes.status || 'network'}): ${agyErrTxt}`);
        gErr.transientGateway = true;
        gErr.sessionId = sid;
        gErr.sessionUrl = `${pubOrigin}/agy/s/${encodeURIComponent(sid)}`;
        throw gErr;
      }
    }
  }
  return {
    ok: true,
    session_id: sid,
    session_url: `${pubOrigin}/agy/s/${encodeURIComponent(sid)}`,
    delivery_state: turnStarted ? 'executed' : 'bound',
    model_turn_executed: turnStarted,
    ...(turnStarted ? { target_user_ordinal: preTurnUserCount } : {}),
    ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
    ...(deliveredWarningIds.length ? { delivered_warning_ids: deliveredWarningIds } : {}),
    ...(deliveredRulesVersion ? { delivered_rules_version: deliveredRulesVersion } : {}),
    live_running: turnStarted,
    summary: goalSyncNote
      ? `AGY 会话 ${sid}：${goalSyncNote}`
      : turnStarted
        ? `已通过 AGY 会话 ${sid} 下发并启动执行${payload.extra?.steer_now ? '（实时插话）' : ''}`
        : `已绑定 AGY 会话 ${sid}（待命）`,
  };
}

async function claimNextNativeDispatch() {
  return transaction(async cx => {
    const supersededRows = await many(
      `UPDATE tuning_dispatches d
       SET status='superseded', updated_at=now()
       FROM tuning_branches b
       JOIN tuning_workflows w ON w.id = b.workflow_id
       WHERE d.workflow_id=b.workflow_id AND d.branch_key=b.branch_key
         AND d.status='pending'
         AND (d.target_agent_id <> 'managed-default' OR d.harness IN ('codex', 'agy'))
         AND (
           d.epoch < b.epoch
           OR (
             d.action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')
             AND (
               b.status='completed'
               OR w.status IN ('paused', 'completed')
               OR (w.status = 'waiting_review' AND COALESCE((d.payload_json->'extra'->>'allow_in_waiting_review')::boolean, false) = false AND d.action IN ('dsh_turn', 'handoff_resume', 'resume_branch'))
               OR b.status IN ('paused', 'paused_guardrail', 'quarantined', 'cancelled', 'queued')
               OR (b.track = 'track_formal' AND b.design_ready = false)
               OR COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = true
               OR COALESCE(d.objective_version, (d.payload_json->>'objective_version')::int, w.objective_version) < w.objective_version
             )
           )
         )
       RETURNING d.id, d.workflow_id, d.branch_key`,
      [],
      cx,
    );
    if (supersededRows.length) {
      await reconcileSupersededRunningBranchesTx(cx, supersededRows);
    }
    // AR09: Self-heal any session-less 'running' branch whose dispatches are already superseded/failed with zero pending/claimed/acked dispatches
    const orphanRunning = await many(
      `SELECT b.workflow_id, b.branch_key
       FROM tuning_branches b
       WHERE b.status = 'running'
         AND (COALESCE(b.session_id, '') = '' OR b.session_id LIKE 'agy_pending_%')
         AND NOT EXISTS (
           SELECT 1 FROM tuning_dispatches d
           WHERE d.workflow_id = b.workflow_id AND d.branch_key = b.branch_key
             AND d.status IN ('pending', 'claimed', 'acked')
         )
         AND EXISTS (
           SELECT 1 FROM tuning_dispatches d
           WHERE d.workflow_id = b.workflow_id AND d.branch_key = b.branch_key
             AND d.status IN ('superseded', 'failed')
         )
       LIMIT 16`,
      [],
      cx,
    );
    if (orphanRunning.length) {
      await reconcileSupersededRunningBranchesTx(cx, orphanRunning);
    }
    // AR11: Reconcile exhausted worker claims (worker_attempts >= 3 stuck > 6 min) without blindly releasing leases or restarting duplicate runs!
    const lostClaims = await many(
      `UPDATE tuning_dispatches d
       SET status='failed',
           result_json = COALESCE(d.result_json, '{}'::jsonb) || jsonb_build_object(
             'ok', false,
             'reconcile_required', true,
             'model_turn_executed', false,
             'error', 'worker_claim_exhausted_reconcile_needed',
             'reconciled_at', to_jsonb(now())
           ),
           updated_at=now()
       WHERE d.status='claimed'
         AND d.claimed_by='agentmesh-native-worker'
         AND d.updated_at < now() - interval '6 minutes'
         AND COALESCE((d.result_json->>'worker_attempts')::int, 0) >= 3
       RETURNING d.id, d.workflow_id, d.branch_key, d.action`,
      [],
      cx,
    );
    for (const lc of lostClaims) {
      const wfRow = await one(`SELECT id, task_id, created_by FROM tuning_workflows WHERE id=$1`, [lc.workflow_id], cx);
      const brRow = await one(`SELECT id, status, session_id, runtime_context_json FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`, [lc.workflow_id, lc.branch_key], cx);
      if (brRow) {
        const activeLeases = await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping')`, [lc.workflow_id, lc.branch_key], cx);
        const nextRt = {
          ...(brRow.runtime_context_json || {}),
          lost_worker_dispatch_id: lc.id,
          lost_worker_at: new Date().toISOString(),
          reconcile_required: true,
        };
        const nextStatus = activeLeases.length > 0 ? 'quarantined' : (brRow.status === 'running' ? 'idle' : brRow.status);
        const msg = activeLeases.length > 0
          ? `执行器连续 3 次认领派单 ${lc.id} 后失联；为防重复启动或误放卡，已保留 ${activeLeases.length} 张卡位隔离待核对`
          : `执行器连续 3 次认领派单 ${lc.id} (${lc.action}) 后失联，已标记失败并待对账核查`;
        await cx.query(
          `UPDATE tuning_branches SET status=$2, quarantine_reason=CASE WHEN $2='quarantined' THEN $3 ELSE quarantine_reason END, last_summary=$3, runtime_context_json=$4, updated_at=now() WHERE id=$1`,
          [brRow.id, nextStatus, msg, JSON.stringify(nextRt)],
        );
        if (wfRow) {
          await cx.query(
            `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
             VALUES($1, $2, 'dispatch_worker_lost', $3, $4, $5)`,
            [lc.workflow_id, lc.branch_key, wfRow.created_by || null, msg, JSON.stringify({ dispatch_id: lc.id, action: lc.action, active_leases: activeLeases.length, next_status: nextStatus })],
          );
          await notify(cx, wfRow.task_id, wfRow.created_by, 'tuning_human_escalation', `tuning:lost_wk:${lc.id}`, {
            workflow_id: lc.workflow_id,
            branch_key: lc.branch_key,
            dispatch_id: lc.id,
            summary: msg,
            message: msg,
            url: `/tuning/${lc.workflow_id}?focus=${encodeURIComponent(lc.branch_key)}`,
          });
        }
      }
    }
    const row = await one(
      `UPDATE tuning_dispatches
       SET status='claimed',
           claimed_by='agentmesh-native-worker',
           result_json=jsonb_set(COALESCE(result_json, '{}'::jsonb), '{worker_attempts}', to_jsonb(COALESCE((result_json->>'worker_attempts')::int, 0) + 1), true),
           updated_at=now()
        WHERE id = (
          SELECT id FROM tuning_dispatches
          WHERE (target_agent_id <> 'managed-default' OR harness IN ('codex', 'agy'))
            AND (
              (
                status = 'pending'
                AND (
                  COALESCE(result_json->>'retry_after', '') = ''
                  OR (result_json->>'retry_after')::timestamptz <= now()
                )
              )
              OR (
                status = 'claimed'
                AND claimed_by = 'agentmesh-native-worker'
                AND updated_at < now() - interval '6 minutes'
                AND COALESCE((result_json->>'worker_attempts')::int, 0) < 3
              )
            )
          ORDER BY
            CASE
              WHEN COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false) THEN 0
              WHEN action NOT IN ('cancel_trial', 'pause_branch', 'stop_workflow') THEN 1
              ELSE 2
            END ASC,
            COALESCE((result_json->>'worker_attempts')::int, 0) ASC,
            created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
       RETURNING *`,
      [],
      cx,
    );
    return row;
  });
}

async function openCodexWebSessionWithRetry(target, maxAttempts = 3) {
  let lastClient = null;
  let lastErr = null;
  const delays = [0, 1500, 3000];
  for (let i = 0; i < maxAttempts; i++) {
    if (delays[i] > 0) await new Promise(r => setTimeout(r, delays[i]));
    try {
      const client = await openCodexWebSession(target);
      if (client?.authenticated) return client;
      lastClient = client;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return lastClient || { authenticated: false };
}

function isTransientGatewayError(msg = '') {
  const s = String(msg || '');
  return /无法认证到目标 CodexWeb|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|AbortError|timeout|HTTP 50[234]|HTTP 429/i.test(s);
}

export async function runTuningDispatchCycle(signal) {
  await ensureTuningSchema();
  const dispatch = await claimNextNativeDispatch();
  if (!dispatch) return false;

  const payload = dispatch.payload_json || {};
  const wf = await one(`SELECT id, created_by, target_agent_id FROM tuning_workflows WHERE id=$1`, [dispatch.workflow_id]).catch(() => null);
  const actorId = payload.assignee_member_id || wf?.created_by || 'owner';
  const actorRow = await one(`SELECT id, name, role FROM members WHERE id=$1`, [actorId]).catch(() => null)
    || { id: actorId, name: actorId, role: 'member' };
  const actor = { ...actorRow, source: 'worker' };

  try {
    const auth = await runnerAuthorizeDispatch(actor, dispatch.id, { mid_turn: false });
    if (auth && auth.authorized === false) {
      await runnerAckDispatch(actor, dispatch.id, {
        ok: true,
        ack_epoch: Number(dispatch.epoch || 1),
        live_running: false,
        stop_status: 'stop_confirmed',
        summary: `已按控面策略跳过派发 (${auth.reason || 'paused'})`,
      });
      return true;
    }

    let target;
    if (payload.codexweb_grant_id) {
      const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1`, [payload.codexweb_grant_id]);
      target = await resolveAuthorizedCodexWebTarget(grant);
    } else {
      target = await resolveCodexWebTarget({ id: payload.target_agent_owner_id || wf?.created_by || actor.id }, dispatch.target_agent_id);
    }
    const client = await openCodexWebSessionWithRetry(target, 3);
    if (!client.authenticated) {
      const e = new Error(`无法认证到目标 CodexWeb「${target.name}」(${target.kind})`);
      e.transientGateway = true;
      throw e;
    }

    const harness = dispatch.harness || payload.harness || 'dsh';
    const isOversightDispatch = Boolean(payload.extra?.oversight_mode) || String(dispatch.branch_key || '').startsWith('oversight:');
    if (
      !isOversightDispatch
      && ['spawn_session', 'dsh_turn', 'handoff_resume', 'wakeup_branch', 'resume_branch'].includes(dispatch.action)
    ) {
      // Pre-flight zero-leak compute pool credential materialization into `<task_dir>/.am-compute/`
      // (cached by digest so unchanged pools incur zero file writes; automatically provisions existing tasks & password rotations!)
      await syncBranchComputeEnv(actor, dispatch.workflow_id, dispatch.branch_key).catch(() => {});
      // Pre-flight goal handoff attachments materialization into `<task_dir>/handoff-attachments/`
      // (cached by digest; ensures colleague-accepted, dynamically split, and retried branches ALWAYS have every uploaded file!)
      await syncBranchGoalAttachments(actor, dispatch.workflow_id, dispatch.branch_key).catch(() => {});
    }
    const siblingSids = new Set(
      (await many(
        `SELECT session_id FROM tuning_branches WHERE workflow_id=$1 AND branch_key<>$2 AND session_id IS NOT NULL`,
        [dispatch.workflow_id, dispatch.branch_key],
      )).map(r => String(r.session_id || '')).filter(Boolean),
    );
    let ackBody;
    if (harness === 'dsh') {
      ackBody = await executeDshDispatch(actor, dispatch, payload, target, client, signal);
    } else if (harness === 'codex') {
      ackBody = await executeCodexDispatch(dispatch, payload, target, client, siblingSids);
    } else {
      ackBody = await executeAgyDispatch(dispatch, payload, target, client, siblingSids);
    }

    await runnerAckDispatch(actor, dispatch.id, {
      ack_epoch: Number(dispatch.epoch || 1),
      ...(payload.extra?.oversight_mode && payload.extra?.overseer_epoch ? { overseer_epoch: Number(payload.extra.overseer_epoch) } : {}),
      ...ackBody,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isStopAct = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
    if (err?.quotaExhausted && !isStopAct && !payload.extra?.oversight_mode) {
      const brRow = await one(`SELECT id FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [dispatch.workflow_id, dispatch.branch_key]).catch(() => null);
      if (brRow) {
        const foRes = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, dispatch.workflow_id, brRow.id, {
          sessionId: String(err.sessionId || payload.session_id || ''),
          error: msg,
          resetHint: String(err.resetHint || ''),
          interruptedPrompts: err.interruptedPrompt ? [String(err.interruptedPrompt)] : [],
          triggerReason: 'dispatch_usage_limited',
          expectedEpoch: Number(dispatch.epoch || 1),
          expectedHarness: String(dispatch.harness || payload.harness || ''),
          expectedTargetAgentId: String(dispatch.target_agent_id || payload.target_agent_id || ''),
        })).catch(foErr => {
          console.error(`[tuning-worker] autoFailoverBranchOnUsageLimitTx (dispatch) failed for ${dispatch.branch_key}:`, foErr instanceof Error ? foErr.message : String(foErr));
          return { switched: false };
        });
        if (foRes?.stale) {
          await transaction(cx => cx.query(
            `UPDATE tuning_dispatches SET status='superseded', result_json=COALESCE(result_json, '{}'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1 AND status='claimed'`,
            [dispatch.id, JSON.stringify({ superseded_stale_quota_error: true, reason: 'branch_already_switched' })],
          )).catch(() => {});
          return true;
        }
        if (foRes?.switched) {
          await transaction(cx => cx.query(
            `UPDATE tuning_dispatches SET status='superseded', result_json=COALESCE(result_json, '{}'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1 AND status='claimed'`,
            [dispatch.id, JSON.stringify({ superseded_by_quota_failover: true, handoff_id: foRes.handoffId, to: foRes.toDesc })],
          )).catch(() => {});
          console.warn(`[tuning-worker] Dispatch-time quota failover succeeded for ${dispatch.branch_key}: ${foRes.fromDesc} -> ${foRes.toDesc}`);
          return true;
        }
        await transaction(cx => recordBranchUsageLimitTx(cx, dispatch.workflow_id, brRow.id, {
          sessionId: String(err.sessionId || payload.session_id || ''),
          error: msg,
          resetHint: String(err.resetHint || ''),
        })).catch(() => {});
      }
    }
    const isTransient = Boolean(err?.transientGateway) || isTransientGatewayError(msg);
    const attempts = Number(dispatch.result_json?.worker_attempts || 1);
    console.error(`[tuning-worker] dispatch ${dispatch.id} (${dispatch.branch_key}/${dispatch.action}) failed (attempt ${attempts}, transient=${isTransient}):`, msg);
    if (isTransient && !isStopAct && attempts < 3) {
      const retryAfter = new Date(Date.now() + attempts * 8000).toISOString();
      const boundSid = err?.sessionId ? String(err.sessionId) : null;
      const boundUrl = err?.sessionUrl ? String(err.sessionUrl) : null;
      await transaction(async cx => {
        if (boundSid && !payload.extra?.oversight_mode) {
          await cx.query(
            `UPDATE tuning_branches
             SET session_id=COALESCE(session_id, $3), session_url=COALESCE(session_url, $4), updated_at=now()
             WHERE workflow_id=$1 AND branch_key=$2 AND epoch=$5 AND harness=$6
               AND status NOT IN ('paused','paused_guardrail','cancelled','completed','quarantined')`,
            [dispatch.workflow_id, dispatch.branch_key, boundSid, boundUrl, Number(dispatch.epoch || 1), String(dispatch.harness || payload.harness || 'codex')],
          );
        }
        await cx.query(
          `UPDATE tuning_dispatches
           SET status='pending',
               payload_json=CASE WHEN $3::text IS NOT NULL THEN jsonb_set(COALESCE(payload_json, '{}'::jsonb), '{session_id}', to_jsonb($3::text), true) ELSE payload_json END,
               result_json=COALESCE(result_json, '{}'::jsonb) || $2::jsonb,
               updated_at=now()
           WHERE id=$1 AND status='claimed'`,
          [
            dispatch.id,
            JSON.stringify({
              retry_after: retryAfter,
              last_transient_error: msg.slice(0, 300),
              model_turn_executed: false,
              ...(boundSid && dispatch.action === 'handoff_resume' ? { handoff_target_session_id: boundSid } : {}),
            }),
            boundSid,
          ],
        );
      }).catch(() => {});
      return true;
    }
    await runnerAckDispatch(actor, dispatch.id, {
      ok: false,
      ack_epoch: Number(dispatch.epoch || 1),
      ...(payload.extra?.oversight_mode && payload.extra?.overseer_epoch ? { overseer_epoch: Number(payload.extra.overseer_epoch) } : {}),
      ...(err?.sessionId ? { session_id: String(err.sessionId) } : {}),
      ...(err?.sessionUrl ? { session_url: String(err.sessionUrl) } : {}),
      model_turn_executed: false,
      live_running: false,
      transient_gateway_error: isTransient,
      error: msg.slice(0, 480),
      summary: isTransient
        ? `网关/执行器连续 ${attempts} 次投递失败（模型未执行，未消耗自救次数）：${msg.slice(0, 260)}`
        : `执行器派发失败：${msg.slice(0, 300)}`,
    }).catch(e2 => {
      console.error(`[tuning-worker] failure ack also failed for ${dispatch.id}:`, e2 instanceof Error ? e2.message : String(e2));
    });
  }
  return true;
}

function summarizeLatestText(text, maxLen = 280) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function normalizeFullReplyText(text, maxLen = 4000) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function appendReplyHistory(rt, { text, source, at, tokens_delta = 0 }) {
  const full = normalizeFullReplyText(text, 4000);
  if (!full) return false;
  const changed = full !== String(rt.last_full_reply || '');
  rt.last_full_reply = full;
  rt.last_full_reply_at = at;
  rt.last_full_reply_source = source;
  const prev = Array.isArray(rt.reply_history) ? rt.reply_history : [];
  const lastEntry = prev[prev.length - 1];
  const entryText = full.slice(0, 2000);
  if (!lastEntry || lastEntry.text !== entryText) {
    rt.reply_history = [
      ...prev.slice(-9),
      { at, source, text: entryText, tokens_delta: Number(tokens_delta || 0) },
    ];
  } else if (tokens_delta > 0) {
    lastEntry.tokens_delta = Number(lastEntry.tokens_delta || 0) + Number(tokens_delta || 0);
    lastEntry.at = at;
  }
  return changed;
}

/**
 * Lightweight zero-token read-only sync for active AGY / Codex sessions.
 * Reflects live `running` <-> `idle` transitions, latest assistant summary,
 * and reported token usage back into `tuning_branches` without sending any LLM prompt.
 */
async function stampBranchSyncBackoff(branchId, prevRt = {}, reason = 'unreachable') {
  const nowMs = Date.now();
  const failCount = Math.min(8, Number(prevRt?.sync_fail_count || 0) + 1);
  const backoffSec = Math.min(300, 15 * (2 ** (failCount - 1)));
  const retryAfter = new Date(nowMs + backoffSec * 1000).toISOString();
  const patch = {
    last_polled_at: new Date(nowMs).toISOString(),
    sync_fail_count: failCount,
    sync_retry_after: retryAfter,
    last_sync_error: String(reason || 'unreachable').slice(0, 160),
  };
  await one(
    `UPDATE tuning_branches SET runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $2::jsonb WHERE id=$1 RETURNING id`,
    [branchId, JSON.stringify(patch)],
  ).catch(() => {});
}

export async function syncLiveAsyncSessionsCycle() {
  await ensureTuningSchema();
  const rows = await many(
    `SELECT b.id, b.workflow_id, b.branch_key, b.title, b.role, b.harness, b.llm_model, b.status, b.epoch,
            b.session_id, b.session_url, b.last_summary, b.tokens_used, b.updated_at,
            b.runtime_context_json, b.codexweb_grant_id, b.target_agent_id AS br_agent_id,
            b.target_agent_owner_id AS br_agent_owner_id,
            b.assignee_member_id, b.parent_branch_key, b.scope_contract, b.termination_criteria,
            w.task_id, w.title AS wf_title, w.created_by AS wf_created_by, w.target_agent_id AS wf_agent_id,
            w.objective_version, w.stage, w.objective_json, COALESCE(w.objective_json->>'workflow_mode', 'free_collab') AS workflow_mode, t.number AS task_number
     FROM tuning_branches b
     JOIN tuning_workflows w ON w.id = b.workflow_id
     JOIN tasks t ON t.id = w.task_id
     WHERE w.status = 'running'
       AND b.status IN ('running', 'idle')
       AND b.harness IN ('agy', 'codex')
       AND b.session_id IS NOT NULL
       AND b.session_id <> ''
       AND b.session_id NOT LIKE 'agy_pending_%'
       AND (
         COALESCE(b.runtime_context_json->>'sync_retry_after', '') = ''
         OR (b.runtime_context_json->>'sync_retry_after')::timestamptz <= now()
       )
     ORDER BY COALESCE((b.runtime_context_json->>'last_polled_at')::timestamptz, '1970-01-01'::timestamptz) ASC, b.updated_at ASC
     LIMIT 24`,
  );
  let synced = 0;
  for (const b of rows) {
    try {
      let target;
      if (b.codexweb_grant_id) {
        const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [b.codexweb_grant_id]);
        if (!grant) { await stampBranchSyncBackoff(b.id, b.runtime_context_json, 'grant_inactive'); continue; }
        target = await resolveAuthorizedCodexWebTarget(grant);
      } else {
        const agentId = b.br_agent_id || b.wf_agent_id;
        if (!agentId) { await stampBranchSyncBackoff(b.id, b.runtime_context_json, 'missing_agent_id'); continue; }
        target = await resolveCodexWebTarget({ id: b.br_agent_owner_id || b.wf_created_by }, agentId);
      }
      const client = await openCodexWebSession(target);
      if (!client.authenticated) { await stampBranchSyncBackoff(b.id, b.runtime_context_json, 'auth_failed'); continue; }

      const rt = (b.runtime_context_json && typeof b.runtime_context_json === 'object')
        ? { ...b.runtime_context_json }
        : {};
      rt.sync_fail_count = 0;
      delete rt.sync_retry_after;
      delete rt.last_sync_error;
      let isRunning = b.status === 'running';
      let latestAssistant = '';
      let latestFullText = '';
      let tokensDelta = 0;
      let stateObserved = false;
      let policyPoison = null;
      let usageLimit = null;

      if (b.harness === 'agy') {
        const view = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(b.session_id)}?slim=1`, {
          method: 'GET',
          timeoutMs: 4000,
        }).catch(() => ({ ok: false, json: null }));
        if (!view.ok || !view.json) { await stampBranchSyncBackoff(b.id, b.runtime_context_json, 'agy_view_failed'); continue; }
        const snap = view.json;
        stateObserved = true;
        isRunning = Boolean(snap.busy || snap.running);
        if (!isRunning) {
          policyPoison = inspectAgyViewForPolicyPoison(snap);
          usageLimit = inspectAgyViewForUsageLimit(snap);
        }
        const msgs = Array.isArray(snap.messages) ? snap.messages : [];
        const isDualMode = b.workflow_mode === 'dual_audit';
        if (isDualMode) {
          let lastUserIdx = -1;
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i]?.role === 'user') { lastUserIdx = i; break; }
          }
          const parts = [];
          for (let i = lastUserIdx + 1; i < msgs.length; i++) {
            const m = msgs[i];
            if (m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim()) {
              parts.push(m.text.trim());
            }
          }
          const joined = parts.join('\n\n').trim();
          if (joined) {
            latestFullText = normalizeFullReplyText(joined, 60000);
            latestAssistant = summarizeLatestText(joined, 280);
          }
        } else {
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim()) {
              latestFullText = normalizeFullReplyText(m.text, 6000);
              latestAssistant = summarizeLatestText(m.text, 280);
              break;
            }
          }
        }
        const usedNow = Number(snap.usage?.used);
        const ctxSize = Number(snap.usage?.size);
        const agyTx = await readAgyTranscriptTokens(b.session_id);
        if (agyTx && agyTx.total > 0) {
          const prevCumulative = Math.max(Number(rt.agy_cumulative_tokens_synced || 0), Number(b.tokens_used || 0));
          if (agyTx.total > prevCumulative) {
            tokensDelta = Math.round(agyTx.total - prevCumulative);
          }
          rt.agy_cumulative_tokens_synced = Math.max(prevCumulative, agyTx.total);
          rt.token_breakdown = {
            ...agyTx,
            context_used: Number.isFinite(usedNow) && usedNow > 0 ? Math.round(usedNow) : null,
            context_window: Number.isFinite(ctxSize) && ctxSize > 0 ? Math.round(ctxSize) : null,
          };
          if (Number.isFinite(usedNow) && usedNow > 0) rt.agy_last_usage_used = Math.round(usedNow);
        } else if (Number.isFinite(usedNow) && usedNow > 0) {
          // Remote AGY fallback without local transcript: track growth AND recover cleanly after context compaction drops!
          const prevUsed = Number(rt.agy_last_usage_used || 0);
          if (usedNow > prevUsed) {
            tokensDelta = Math.round(usedNow - prevUsed);
            rt.agy_last_usage_used = Math.round(usedNow);
          } else if (usedNow < prevUsed * 0.85) {
            // Compaction lowered context occupancy; reset baseline so subsequent turns keep counting
            rt.agy_last_usage_used = Math.round(usedNow);
          }
          rt.token_breakdown = {
            total: Math.max(Number(b.tokens_used || 0) + tokensDelta, Math.round(usedNow)),
            uncached_input: 0,
            cached_input: 0,
            output: 0,
            context_used: Math.round(usedNow),
            context_window: Number.isFinite(ctxSize) && ctxSize > 0 ? Math.round(ctxSize) : null,
            source: 'agy_window_est',
          };
        }
      } else if (b.harness === 'codex') {
        const view = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}`, {
          method: 'GET',
          timeoutMs: 4000,
        }).catch(() => ({ ok: false, json: null }));
        if (!view.ok || !view.json?.session) { await stampBranchSyncBackoff(b.id, b.runtime_context_json, 'codex_view_failed'); continue; }
        const sess = view.json.session;
        const turn = view.json.turn || null;
        stateObserved = true;
        isRunning = Boolean(sess.running || turn?.running);
        let turnText = typeof turn?.assistantText === 'string' && turn.assistantText.trim()
          ? turn.assistantText
          : '';
        if (!turnText && Array.isArray(turn?.items) && turn.items.length) {
          for (let i = turn.items.length - 1; i >= 0; i--) {
            const rawIt = turn.items[i];
            const inner = rawIt?.item && typeof rawIt.item === 'object' ? rawIt.item : rawIt;
            const itType = String(inner?.type || '').toLowerCase();
            if (itType === 'agentmessage' || itType === 'assistantmessage' || itType === 'message') {
              const txt = typeof inner.text === 'string'
                ? inner.text
                : (Array.isArray(inner.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
              if (txt.trim()) { turnText = txt; break; }
            }
          }
          if (!turnText) {
            // Fall back to describing latest active tool step so UI reflects real execution progress
            for (let i = turn.items.length - 1; i >= 0; i--) {
              const rawIt = turn.items[i];
              const inner = rawIt?.item && typeof rawIt.item === 'object' ? rawIt.item : rawIt;
              const itType = String(inner?.type || '').toLowerCase();
              if (itType === 'mcptoolcall' || itType === 'commandexecution' || itType === 'toolcall') {
                const desc = inner.tool || inner.command || inner.name || itType;
                const argHint = inner.arguments?.path || inner.arguments?.repository_full_name || '';
                turnText = `正在执行步骤 #${turn.items.length}：${desc}${argHint ? ` (${argHint})` : ''}`;
                break;
              }
            }
          }
        }
        // When a Codex turn finishes, GET /api/sessions/:id sets turn=null; fetch /history to extract the full final agentMessage(s) and inspect latest turnEnd for content/cybersecurity policy blocks!
        if (!turnText || !isRunning || (b.workflow_mode === 'dual_audit' && !isRunning)) {
          const hist = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}/history?limit=80`, {
            method: 'GET',
            timeoutMs: 4000,
          }).catch(() => ({ ok: false, json: null }));
          const entries = Array.isArray(hist.json?.entries) ? hist.json.entries : [];
          if (!isRunning) {
            policyPoison = inspectCodexHistoryForPolicyPoison(entries);
            usageLimit = inspectCodexHistoryForUsageLimit(entries);
          }
          if (!turnText || b.workflow_mode === 'dual_audit') {
            if (b.workflow_mode === 'dual_audit') {
              let lastUserIdx = -1;
              for (let i = entries.length - 1; i >= 0; i--) {
                if (String(entries[i]?.kind || '').toLowerCase() === 'usermessage') { lastUserIdx = i; break; }
              }
              const parts = [];
              for (let i = lastUserIdx + 1; i < entries.length; i++) {
                const e = entries[i];
                const inner = e?.data?.item && typeof e.data.item === 'object' ? e.data.item : e?.data;
                const k = String(e?.kind || inner?.type || '').toLowerCase();
                if (k === 'agentmessage' || k === 'assistantmessage' || k === 'message') {
                  const txt = typeof inner?.text === 'string'
                    ? inner.text
                    : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
                  if (txt.trim()) parts.push(txt.trim());
                }
              }
              const joined = parts.join('\n\n').trim();
              if (joined) turnText = joined;
            } else {
              for (let i = entries.length - 1; i >= 0; i--) {
                const e = entries[i];
                const inner = e?.data?.item && typeof e.data.item === 'object' ? e.data.item : e?.data;
                const k = String(e?.kind || inner?.type || '').toLowerCase();
                if (k === 'agentmessage' || k === 'assistantmessage' || k === 'message') {
                  const txt = typeof inner?.text === 'string'
                    ? inner.text
                    : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
                  if (txt.trim()) { turnText = txt; break; }
                }
              }
            }
          }
        }
        if (!turnText && b.workflow_mode !== 'dual_audit' && typeof sess.lastMessagePreview === 'string' && sess.lastMessagePreview.trim()) {
          turnText = sess.lastMessagePreview;
        }
        if (turnText) {
          latestFullText = normalizeFullReplyText(turnText, b.workflow_mode === 'dual_audit' ? 120000 : 4000);
          latestAssistant = summarizeLatestText(turnText, 280);
        }
        // Fetch authoritative cumulative billed thread tokens from stock CodexWeb `/api/sessions/:id/status`!
        const statusRes = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}/status`, {
          method: 'GET',
          timeoutMs: 4000,
        }).catch(() => ({ ok: false, json: null }));
        const codexBd = parseCodexStatusTokens(statusRes.ok ? statusRes.json : null, view.json);
        if (codexBd && codexBd.total > 0) {
          // Track cumulative tokens per session_id so context auto-rotation / handoff to a new session NEVER drops token accounting!
          const baselines = (rt.session_token_baselines && typeof rt.session_token_baselines === 'object') ? { ...rt.session_token_baselines } : {};
          const sidKey = String(b.session_id || '');
          const prevForSid = sidKey && baselines[sidKey] != null
            ? Number(baselines[sidKey] || 0)
            : (Object.keys(baselines).length === 0 ? Math.max(Number(rt.codex_total_tokens_synced || 0), Number(b.tokens_used || 0)) : 0);
          if (codexBd.total > prevForSid) {
            tokensDelta = Math.round(codexBd.total - prevForSid);
          }
          if (sidKey) baselines[sidKey] = Math.max(prevForSid, Math.round(codexBd.total));
          rt.session_token_baselines = baselines;
          rt.codex_total_tokens_synced = Object.values(baselines).reduce((acc, v) => acc + Math.max(0, Number(v || 0)), 0);
          rt.token_breakdown = codexBd;
        } else {
          const ctxUsed = Number(
            view.json?.contextUsage?.usedTokens
            ?? view.json?.contextUsage?.totalTokens
            ?? view.json?.contextUsage?.inputTokens
            ?? 0,
          );
          if (Number.isFinite(ctxUsed) && ctxUsed > 0) {
            const prevUsed = Number(rt.codex_last_usage_used || 0);
            if (ctxUsed > prevUsed) {
              tokensDelta = Math.round(ctxUsed - prevUsed);
              rt.codex_last_usage_used = Math.round(ctxUsed);
            }
          }
        }
      }

      if (!stateObserved) continue;
      // Fetch & persist subscription remaining quota (5h / weekly) for main cards (master + top-level primary subtasks, NOT split sub-shards)
      let quotaChanged = false;
      let freshQuota = null;
      if (!b.parent_branch_key) {
        const effAgentId = String(b.br_agent_id || b.wf_agent_id || target?.id || '');
        freshQuota = await fetchBranchSubscriptionQuota(client, b.harness, {
          targetAgentId: effAgentId,
          llmModel: b.llm_model || '',
        }).catch(() => null);
        if (freshQuota) {
          const prevQ = rt.subscription_quota && typeof rt.subscription_quota === 'object' ? rt.subscription_quota : null;
          const prevAgeMs = prevQ?.updated_at ? (Date.now() - Date.parse(String(prevQ.updated_at))) : Infinity;
          if (!subscriptionQuotaSemanticallySame(prevQ, freshQuota) || !Number.isFinite(prevAgeMs) || prevAgeMs > 5 * 60 * 1000) {
            rt.subscription_quota = freshQuota;
            quotaChanged = true;
          }
        }
      }
      // Detect account quota/usage limit exhaustion (reactive usage_limited OR proactive 0% remaining when ready fallbacks exist)
      const proactiveZeroQuota = Boolean(
        !isRunning
        && !usageLimit?.limited
        && freshQuota
        && freshQuota.remaining_percent === 0
        && !freshQuota.unlimited
        && Array.isArray(rt.quota_fallbacks)
        && rt.quota_fallbacks.some(f => f?.status === 'ready')
        && (Array.isArray(freshQuota.windows) && freshQuota.windows.some(w =>
          w.remaining_percent === 0 && (!w.reset_at || Date.parse(String(w.reset_at)) > Date.now()),
        )),
      );
      let usageLimitClearedNow = false;
      if ((usageLimit?.limited || proactiveZeroQuota) && !isRunning && b.session_id) {
        const zeroWin = proactiveZeroQuota
          ? (freshQuota.windows || []).find(w => w.remaining_percent === 0)
          : null;
        const effErr = usageLimit?.limited
          ? usageLimit.error
          : `订阅${zeroWin?.label ? ` (${zeroWin.label})` : ''}剩余额度已归零 (0%)`;
        const effResetHint = usageLimit?.limited
          ? usageLimit.resetHint
          : (zeroWin?.reset_at ? new Date(zeroWin.reset_at).toLocaleString('zh-CN', { hour12: false }) : '');
        const effTurnEndId = usageLimit?.limited
          ? usageLimit.turnEndId
          : `quota-zero-${zeroWin?.id || 'main'}-${zeroWin?.reset_at || Date.now()}`;
        const hasConfiguredFallbacks = Array.isArray(rt.quota_fallbacks) && rt.quota_fallbacks.some(f => f?.status === 'ready');
        if (hasConfiguredFallbacks) {
          try {
            const drainedQ = b.harness === 'codex'
              ? await drainCodexQueuedPrompts(client, b.session_id)
              : { texts: [], ids: [] };
            const carried = [
              ...(usageLimit?.lastFailedPrompt ? [usageLimit.lastFailedPrompt] : []),
              ...drainedQ.texts,
            ];
            const foRes = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, b.workflow_id, b.id, {
              sessionId: b.session_id,
              turnEndId: effTurnEndId,
              error: effErr,
              resetHint: effResetHint,
              interruptedPrompts: carried,
              triggerReason: usageLimit?.limited ? 'usage_limited' : 'quota_zero_remaining',
              expectedEpoch: Number(b.epoch || 1),
              expectedHarness: String(b.harness || ''),
              expectedTargetAgentId: String(b.br_agent_id || b.wf_agent_id || ''),
            }));
            if (foRes?.switched) {
              if (b.harness === 'codex' && drainedQ.ids.length) {
                await clearCodexQueueItems(client, b.session_id, drainedQ.ids).catch(() => {});
              }
              console.warn(`[tuning-worker] Auto-failed-over ${b.branch_key} on ${usageLimit?.limited ? 'usage_limited' : '0% quota'}: ${foRes.fromDesc} -> ${foRes.toDesc}`);
              synced += 1;
              continue;
            }
          } catch (foErr) {
            console.error(`[tuning-worker] autoFailoverBranchOnUsageLimitTx failed for ${b.branch_key}:`, foErr instanceof Error ? foErr.message : String(foErr));
          }
        }
        if (usageLimit?.limited) {
          const prevUl = rt.usage_limit_alert && typeof rt.usage_limit_alert === 'object' ? rt.usage_limit_alert : null;
          if (!prevUl?.active || String(prevUl.turn_end_id || '') !== String(usageLimit.turnEndId || '')) {
            try {
              const ulRes = await transaction(cx => recordBranchUsageLimitTx(cx, b.workflow_id, b.id, {
                sessionId: b.session_id,
                turnEndId: usageLimit.turnEndId,
                error: usageLimit.error,
                resetHint: usageLimit.resetHint,
              }));
              if (ulRes?.recorded) {
                console.warn(`[tuning-worker] Usage-limited ${b.harness} session ${b.session_id} (${b.branch_key}): ${usageLimit.resetHint || usageLimit.error.slice(0, 120)}`);
                synced += 1;
                continue;
              }
            } catch (ulErr) {
              console.error(`[tuning-worker] recordBranchUsageLimitTx failed for ${b.branch_key}:`, ulErr instanceof Error ? ulErr.message : String(ulErr));
            }
          }
        }
      } else if (rt.usage_limit_alert?.active) {
        const alertMatchesCurrent = (!rt.usage_limit_alert.session_id || String(rt.usage_limit_alert.session_id) === String(b.session_id || ''))
          && (!rt.usage_limit_alert.harness || String(rt.usage_limit_alert.harness) === String(b.harness || ''));
        if (isRunning || !alertMatchesCurrent || !usageLimit) {
          delete rt.usage_limit_alert;
          usageLimitClearedNow = true;
        }
      }
      // Auto-recover from upstream content/cybersecurity policy blocks that permanently poison the session history!
      const policyPoisonUnseen = Boolean(
        policyPoison?.poisoned
        && !isRunning
        && b.session_id
        && String(rt.policy_rotated_turn_end_id || '') !== String(policyPoison.turnEndId || ''),
      );
      if (policyPoisonUnseen) {
        try {
          const drainedQ = b.harness === 'codex'
            ? await drainCodexQueuedPrompts(client, b.session_id)
            : { texts: [], ids: [] };
          const storageRoot = String(b.objective_json?.remote_storage_root || '').trim();
          const recoveryPrompt = buildPolicyRotationRecoveryPrompt({
            taskNumber: b.task_number,
            workflowId: b.workflow_id,
            branchKey: b.branch_key,
            branchTitle: b.title || b.branch_key,
            fromSessionId: b.session_id,
            storageRoot,
            lastSummary: b.last_summary || '',
            interruptedPrompts: [
              ...(policyPoison.lastFailedPrompt ? [policyPoison.lastFailedPrompt] : []),
              ...drainedQ.texts,
            ],
          });
          const rotRes = await transaction(cx => enqueuePolicyRecoveryDispatchTx(cx, b.workflow_id, b.id, {
            fromSessionId: b.session_id,
            reason: policyPoison.error,
            turnEndId: policyPoison.turnEndId,
            recoveryPrompt,
          }));
          if (rotRes?.rotated) {
            rt.policy_rotated_turn_end_id = policyPoison.turnEndId;
            if (b.harness === 'codex' && drainedQ.ids.length > 0) {
              await clearCodexQueueItems(client, b.session_id, drainedQ.ids).catch(() => {});
            }
            console.info(`[tuning-worker] Policy-blocked ${b.harness} session ${b.session_id} (${b.branch_key}) -> enqueued clean fresh-session recovery dispatch ${rotRes.dispatch_id} (P${rotRes.rotation_index})`);
            synced += 1;
            continue;
          }
          if (rotRes?.capped) {
            rt.policy_rotated_turn_end_id = policyPoison.turnEndId;
            console.warn(`[tuning-worker] Policy rotation cap reached for ${b.branch_key} (${b.session_id})`);
          }
        } catch (polErr) {
          console.error(`[tuning-worker] Policy recovery failed for ${b.branch_key} (${b.session_id}):`, polErr instanceof Error ? polErr.message : String(polErr));
        }
      }
      const nextStatus = isRunning ? 'running' : 'idle';
      const prefix = b.harness === 'agy'
        ? (isRunning ? 'AGY 执行中：' : 'AGY 最新回复：')
        : (isRunning ? 'Codex 执行中：' : 'Codex 最新回复：');
      const nextSummary = latestAssistant ? `${prefix}${latestAssistant}` : null;
      const nowIso = new Date().toISOString();
      // Feature 2: Native in-place /compact when an idle branch's context window exceeds threshold (default 450K, ZERO new sessions!)
      let contextCompactedNow = null;
      const costGuardSync = resolveCostGuard(b.objective_json);
      const curCtxUsed = Number(rt.token_breakdown?.context_used || 0);
      // Auto-clear stale pending_context_rotation if threshold was raised above current usage
      if (rt.pending_context_rotation && !rt.pending_context_rotation.manual && curCtxUsed > 0 && curCtxUsed < costGuardSync.context_rotate_threshold) {
        delete rt.pending_context_rotation;
      }
      const lastCompactMs = rt.last_compacted_at ? (Date.parse(String(rt.last_compacted_at)) || 0) : 0;
      const compactCooldownOk = (Date.now() - lastCompactMs) > 10 * 60 * 1000;
      const wantManualCompact = Boolean(nextStatus === 'idle' && rt.pending_context_rotation?.manual);
      const wantAutoCompact = Boolean(
        nextStatus === 'idle'
        && b.workflow_mode !== 'dual_audit'
        && costGuardSync.auto_rotate_context !== false
        && costGuardSync.context_rotate_threshold > 0
        && curCtxUsed >= costGuardSync.context_rotate_threshold
        && compactCooldownOk
      );
      if ((wantManualCompact || wantAutoCompact) && b.session_id && ['codex', 'agy'].includes(String(b.harness || '').toLowerCase())) {
        let compactOk = false;
        try {
          if (b.harness === 'codex') {
            const cRes = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}/compact`, {
              method: 'POST',
              body: {},
              timeoutMs: 25000,
            });
            compactOk = Boolean(cRes.ok);
          } else if (b.harness === 'agy') {
            await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(b.session_id)}/open`, {
              method: 'POST',
              headers: { 'x-codexweb-agy': '1' },
              body: { slim: true },
              timeoutMs: 20000,
            }).catch(() => {});
            const cRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(b.session_id)}/prompt`, {
              method: 'POST',
              headers: { 'x-codexweb-agy': '1' },
              body: { prompt: '/compact' },
              timeoutMs: 20000,
            });
            compactOk = Boolean(cRes.ok);
          }
        } catch { compactOk = false; }
        if (compactOk) {
          rt.last_compacted_at = nowIso;
          rt.context_rotations_count = Number(rt.context_rotations_count || 0) + 1;
          delete rt.pending_context_rotation;
          contextCompactedNow = {
            mode: 'native_compact',
            session_id: b.session_id,
            prev_context_used: Math.round(curCtxUsed),
            threshold: costGuardSync.context_rotate_threshold,
            manual: wantManualCompact,
            compacted_at: nowIso,
          };
        }
      }
      const statusChanged = nextStatus !== b.status;
      const summaryChanged = Boolean(nextSummary && nextSummary !== b.last_summary);
      const fullChanged = Boolean(latestFullText && latestFullText !== String(rt.last_full_reply || ''));
      const hasPendingRectToFinalize = Boolean(nextStatus === 'idle' && rt.pending_rectification?.finding_ids?.length && latestFullText);
      const finishedActiveTurn = b.role !== 'master' && b.status === 'running' && nextStatus === 'idle';
      const nowMs = Date.now();
      const updatedMs = b.updated_at ? Date.parse(String(b.updated_at)) : nowMs;
      const breakdownAdded = Boolean(rt.token_breakdown && !b.runtime_context_json?.token_breakdown?.source);
      const stalledRunning = b.status === 'running' && nextStatus === 'running' && !summaryChanged && !fullChanged && tokensDelta <= 0 && (nowMs - updatedMs > 20 * 60 * 1000);
      if (!statusChanged && !summaryChanged && !fullChanged && tokensDelta <= 0 && !breakdownAdded && !stalledRunning && !contextCompactedNow && !hasPendingRectToFinalize && !usageLimitClearedNow && !quotaChanged) {
        // AR11: Always stamp last_polled_at (without bumping updated_at) so fair round-robin LRU rotates across >16 sessions!
        await one(
          `UPDATE tuning_branches SET runtime_context_json = jsonb_set(COALESCE(runtime_context_json, '{}'::jsonb), '{last_polled_at}', to_jsonb($2::text), true) WHERE id=$1 RETURNING id`,
          [b.id, nowIso],
        ).catch(() => {});
        continue;
      }
      rt.last_polled_at = nowIso;

      if (latestFullText && (fullChanged || summaryChanged || tokensDelta > 0)) {
        appendReplyHistory(rt, {
          text: latestFullText,
          source: `live_sync:${b.harness}`,
          at: nowIso,
          tokens_delta: tokensDelta,
        });
      }
      if (summaryChanged && nextSummary) {
        rt.summary_meta = {
          text: nextSummary,
          source: `live_sync:${b.harness}`,
          id: `sync_${Date.now()}`,
          objective_version: Number(b.objective_version || 1),
          branch_epoch: Number(b.epoch || 1),
          stage: String(b.stage || ''),
          at: nowIso,
        };
      }
      if (finishedActiveTurn) {
        rt.last_completed_turn_at = nowIso;
      }
      rt.live_sync_at = nowIso;

      let leadCpCandidate = '';
      if (b.role === 'master' && fullChanged && latestFullText && latestFullText.length >= 100) {
        const isGenericBind = /^(\[?(?:DSH|AGY|Codex)\]?\s*(?:交接包已就绪|会话已就绪)|已(?:通过\s+(?:AGY|Codex|DSH)\s+会话|绑定\s+(?:AGY|Codex|DSH)\s+会话|中止\s+(?:AGY|Codex|DSH)))/i.test(latestFullText);
        if (!isGenericBind) {
          const cpHash = createHash('sha256').update(latestFullText).digest('hex').slice(0, 16);
          const lastCpMs = rt.last_cp_at ? Date.parse(String(rt.last_cp_at)) : 0;
          if (rt.last_cp_hash !== cpHash && (!lastCpMs || nowMs - lastCpMs >= 45_000 || b.status === 'running' && nextStatus === 'idle')) {
            rt.last_cp_hash = cpHash;
            rt.last_cp_at = nowIso;
            leadCpCandidate = latestFullText;
          }
        }
      }

      await transaction(async cx => {
        // Re-check branch is still in running/idle so we never race with pause/quarantine/cancel
        const updated = await one(
          `UPDATE tuning_branches
           SET status=$2,
               last_summary=COALESCE($3, last_summary),
               tokens_used=tokens_used+$4,
               runtime_context_json=$5,
               updated_at=CASE WHEN ($2 <> status OR $3 IS NOT NULL OR $4 > 0) THEN now() ELSE updated_at END
           WHERE id=$1 AND status IN ('running', 'idle')
           RETURNING id`,
          [b.id, nextStatus, summaryChanged ? nextSummary : null, tokensDelta, JSON.stringify(rt)],
          cx,
        );
        if (updated && leadCpCandidate) {
          await syncTuningCheckpointToTaskTx(cx, {
            id: b.workflow_id,
            task_id: b.task_id,
            task_number: b.task_number,
            title: b.wf_title,
            created_by: b.wf_created_by,
            stage: b.stage,
            objective_version: b.objective_version,
          }, {
            memberId: b.assignee_member_id || b.wf_created_by,
            branchKey: 'lead',
            stage: `主控阶段汇报 · lead (${String(b.harness || 'agy').toUpperCase()})`,
            kind: 'progress',
            reportedState: 'working',
            summary: leadCpCandidate,
            source: 'mcp',
            collaboration: `主控 ${String(b.harness || 'agy').toUpperCase()} 实时同步`,
          });
        }
        if (updated && contextCompactedNow) {
          await cx.query(
            `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
             VALUES($1, $2, 'context_rotated', $3, $4, $5)`,
            [
              b.workflow_id,
              b.branch_key,
              b.wf_created_by || null,
              `分支 ${b.branch_key} 上下文已达 ${Math.round(contextCompactedNow.prev_context_used / 1000)}K（≥ ${Math.round(contextCompactedNow.threshold / 1000)}K），已自动执行原生原地压缩 (/compact)，保留原会话不新增临时会话`,
              JSON.stringify(contextCompactedNow),
            ],
          );
        }
        if (updated && tokensDelta > 0) {
          const tot = await one(
            `SELECT COALESCE(SUM(tokens_used), 0)::bigint AS branch_tokens FROM tuning_branches WHERE workflow_id=$1`,
            [b.workflow_id],
            cx,
          );
          await cx.query(
            `UPDATE tuning_workflows
             SET guardrail_state = jsonb_set(COALESCE(guardrail_state, '{}'::jsonb), '{total_tokens}', to_jsonb(GREATEST(COALESCE((guardrail_state->>'total_tokens')::bigint, 0), $2::bigint)), true),
                 updated_at=now()
             WHERE id=$1`,
            [b.workflow_id, Number(tot?.branch_tokens || 0)],
          );
        }
      });

      // Async A2A Rectification Capture: once Codex/AGY actually finishes its rectification turn (idle), capture the genuine reply & trigger verification_recheck!
      if (hasPendingRectToFinalize) {
        await finalizeAsyncRectificationFromWorker(b.workflow_id, b.branch_key, latestFullText).catch(() => {});
      }

      // Dual-Core Adversarial Audit: ONLY tick legacy polling loop; peer_goal_steer uses bilateral live-steer messaging (NEVER auto-relay on idle!)
      if (finishedActiveTurn && b.workflow_mode === 'dual_audit' && b.objective_json?.dual_loop?.mode !== 'peer_goal_steer') {
        await runDualAuditTickForWorkflow(b.workflow_id).catch(() => {});
      }

      // Anti-Silent-Stall Watchdog #1: When a worker finishes a real turn (running -> idle), automatically notify lead (skip if forced closeout locked!)
      if (finishedActiveTurn && b.workflow_mode !== 'dual_audit' && b.objective_json?.forced_closeout_lock?.locked !== true) {
        const digestHash = createHash('sha256').update(`${b.branch_key}:${nextSummary || b.last_summary || ''}:${Number(b.tokens_used || 0) + tokensDelta}`).digest('hex').slice(0, 12);
        if (rt.last_handback_hash !== digestHash) {
          const leadActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [b.wf_created_by]).catch(() => null)
            || { id: b.wf_created_by, name: b.wf_created_by, role: 'member' };
          const handbackPrompt = [
            `[AM·TASK-${b.task_number} · 子任务阶段完成自动回传（防忘汇报）]`,
            `子任务 ${b.branch_key}（${b.title}${b.assignee_member_id ? ` · 同事 @${b.assignee_member_id}` : ''} · ${b.harness.toUpperCase()}）刚刚结束一轮执行并回到待命状态。`,
            `最新回复摘要：${nextSummary || b.last_summary || '（无文字摘要，请用 tuning_status 复核）'}`,
            `累计用量：${Number(b.tokens_used || 0) + tokensDelta} tok${b.termination_criteria ? `｜预设终止条件：${b.termination_criteria}` : ''}`,
            `请主控发挥积极的技术总监角色评估进展并落地明确动作（严禁主控自己抢活，也严禁被动接受「不行」或静默回 idle）：`,
            `1) 若本轮产出有效进展：立即通过 \`tuning_dispatch_branch\` / \`tuning_split_branch\` 推进下一轮优化或并行拆解（务必核对 \`live_candidate_pool\` 空闲机，有空机立刻上卡实测，空白机直接建目录+传脚本+拉/传镜像开跑）；仅对动态分裂的子分片调 \`tuning_terminate_branch\` 剪枝释卡（严禁剪枝用户配置的一级主干分支）；全目标达成则推进交付收尾；`,
            `2) 若子任务遇到任何环境/容器/依赖/编译/代码/性能阻塞：**不要死板按旧套路复读，也不要轻易放弃**——主动质疑其前提假设，要求提供一手日志与同机正常样本 Diff，指派**本质不同**的修复/绕行方案，或先分裂不占卡/少卡子任务推进离线开发与洁净视角破局；`,
            `3) 仅在穷尽 ≥ 2 种本质不同自主修复与绕行方案后仍确属物理/外部权限/需求拍板边界时，才调用 \`tuning_ask(workflow_id="${b.workflow_id}", from_branch="lead", to_branch="human", kind="escalation", attempted_fixes=[...], question="...")\` 升级请求负责人确认！`,
          ].join('\n');
          await dispatchBranchFromMcp({ ...leadActor, source: 'worker' }, b.workflow_id, {
            branch_key: 'lead',
            run_label: `自动回传：${b.branch_key} 本轮执行完毕`,
            prompt: handbackPrompt,
          }).then(async () => {
            rt.last_handback_hash = digestHash;
            await one(`UPDATE tuning_branches SET runtime_context_json=$2 WHERE id=$1 RETURNING id`, [b.id, JSON.stringify(rt)]).catch(() => {});
          }).catch(() => {});
        }
      }

      // Anti-Silent-Stall Watchdog #2: Prolonged branch stall (>20 min with zero output/token delta while running — covers BOTH workers AND lead!)
      if (stalledRunning && b.workflow_mode !== 'dual_audit') {
        const lastAlertMs = rt.stall_notified_at ? Date.parse(String(rt.stall_notified_at)) : 0;
        if (!lastAlertMs || (nowMs - lastAlertMs > 30 * 60 * 1000)) {
          const leadActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [b.wf_created_by]).catch(() => null)
            || { id: b.wf_created_by, name: b.wf_created_by, role: 'member' };
          if (b.role === 'master') {
            await transaction(async cx => {
              const leadMsg = `主控 ${b.branch_key} (${String(b.harness || 'codex').toUpperCase()}) 已超过 20 分钟处于运行态但无新输出与 Token 变化，请核查原生会话状态（未强杀以避免打断在途长操作）。`;
              await cx.query(
                `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
                 VALUES($1, $2, 'lead_stall_detected', $3, $4, $5)`,
                [b.workflow_id, b.branch_key, b.wf_created_by || null, leadMsg, JSON.stringify({ session_id: b.session_id, updated_at: b.updated_at })],
              );
              await notify(cx, b.task_id, b.wf_created_by, 'tuning_human_escalation', `tuning:lead_stall:${b.id}:${Math.floor(nowMs / (30 * 60 * 1000))}`, {
                workflow_id: b.workflow_id,
                task_number: b.task_number,
                branch_key: b.branch_key,
                summary: leadMsg,
                message: leadMsg,
                url: `/tuning/${b.workflow_id}?focus=${encodeURIComponent(b.branch_key)}`,
              });
              rt.stall_notified_at = new Date().toISOString();
              await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2 WHERE id=$1`, [b.id, JSON.stringify(rt)]);
            }).catch(() => {});
          } else {
            const stallPrompt = [
              `[AM·TASK-${b.task_number} · 子任务长时间静默/疑似停摆预警]`,
              `子任务 ${b.branch_key}（${b.title}${b.assignee_member_id ? ` · @${b.assignee_member_id}` : ''}）已超过 20 分钟无新回复摘要与 Token 变化（可能因容器网络受阻、等待命令或陷入低效循环）。`,
              `请主控调用 \`tuning_status(workflow_id="${b.workflow_id}")\` 核查，并可向 ${b.branch_key} 追问状态、协助代取受限资源、分配池内空闲机器或改派其他备选执行器推进（严禁擅自剪枝用户配置的一级主干分支）。`,
            ].join('\n');
            await dispatchBranchFromMcp({ ...leadActor, source: 'worker' }, b.workflow_id, {
              branch_key: 'lead',
              run_label: `停摆预警：${b.branch_key} 超过20分钟无进展`,
              prompt: stallPrompt,
            }).then(async () => {
              rt.stall_notified_at = new Date().toISOString();
              await one(`UPDATE tuning_branches SET runtime_context_json=$2 WHERE id=$1 RETURNING id`, [b.id, JSON.stringify(rt)]).catch(() => {});
            }).catch(() => {});
          }
        }
      }
      synced += 1;
    } catch (syncErr) {
      await stampBranchSyncBackoff(b.id, b.runtime_context_json, syncErr instanceof Error ? syncErr.message : String(syncErr));
    }
  }

  // Dual-Core Adversarial Audit Loop Sweep (legacy_loop ONLY; peer_goal_steer relies on bilateral live-steer MCP tool)
  try {
    const dualWfs = await many(
      `SELECT id FROM tuning_workflows
       WHERE status = 'running'
         AND objective_json->>'workflow_mode' = 'dual_audit'
         AND COALESCE((objective_json->'dual_loop'->>'enabled')::boolean, false) = true
         AND COALESCE(objective_json->'dual_loop'->>'mode', 'legacy_loop') <> 'peer_goal_steer'
       ORDER BY updated_at ASC
       LIMIT 12`,
    );
    for (const dw of dualWfs) {
      await runDualAuditTickForWorkflow(dw.id).catch(() => {});
    }
  } catch { /* best-effort dual-audit sweep */ }

  // Anti-Silent-Stall Watchdog #2.5: Periodic Compute-Pool Availability Check & Auto-Wakeup when Cards Free Up
  // Runs for ALL active compute-pool workflows (including auto_patrol=false long tasks!) so workflows never sit idle forever waiting for cards.
  await runResourceAvailabilityWakeupGuard();

  // Anti-Silent-Stall Watchdog #3: Whole-Workflow Silence Guard with 2-Pulse No-Progress Circuit Breaker
  await runWholeWorkflowSilenceGuard();
  // Reconcile once for completed/paused branches lacking cumulative breakdown & active overseers (DSH/Codex/AGY)
  try {
    const backfillBranches = await many(
      `SELECT b.id, b.workflow_id, b.branch_key, b.harness, b.tokens_used, b.session_id,
              b.runtime_context_json, b.codexweb_grant_id, b.target_agent_id AS br_agent_id,
              b.target_agent_owner_id AS br_agent_owner_id,
              w.created_by AS wf_created_by, w.target_agent_id AS wf_agent_id
       FROM tuning_branches b
       JOIN tuning_workflows w ON w.id = b.workflow_id
       WHERE w.status IN ('running', 'paused', 'waiting_review')
         AND b.status IN ('completed', 'paused', 'signed')
         AND b.harness IN ('codex', 'agy')
         AND b.session_id IS NOT NULL AND b.session_id <> ''
         AND b.session_id NOT LIKE 'agy_pending_%'
         AND COALESCE(b.target_agent_id, w.target_agent_id, '') <> 'managed-default'
         AND COALESCE(b.runtime_context_json->'token_breakdown'->>'source', '') NOT IN ('codex_status', 'agy_transcript')
       ORDER BY b.updated_at DESC
       LIMIT 6`,
    );
    for (const bb of backfillBranches) {
      try {
        const rt = (bb.runtime_context_json && typeof bb.runtime_context_json === 'object') ? { ...bb.runtime_context_json } : {};
        let bd = null;
        if (bb.harness === 'agy') {
          bd = await readAgyTranscriptTokens(bb.session_id);
        } else if (bb.harness === 'codex') {
          let target;
          if (bb.codexweb_grant_id) {
            const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [bb.codexweb_grant_id]);
            if (!grant) continue;
            target = await resolveAuthorizedCodexWebTarget(grant);
          } else {
            const agentId = bb.br_agent_id || bb.wf_agent_id;
            if (!agentId) continue;
            target = await resolveCodexWebTarget({ id: bb.br_agent_owner_id || bb.wf_created_by }, agentId);
          }
          const client = await openCodexWebSession(target);
          if (!client.authenticated) continue;
          const stRes = await client.req(`/api/sessions/${encodeURIComponent(bb.session_id)}/status`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
          bd = parseCodexStatusTokens(stRes.ok ? stRes.json : null, null);
        }
        if (bd && bd.total > 0) {
          const prevTok = Math.max(0, Number(bb.tokens_used || 0));
          const delta = Math.max(0, bd.total - prevTok);
          rt.token_breakdown = bd;
          if (bb.harness === 'codex') rt.codex_total_tokens_synced = Math.max(prevTok, bd.total);
          if (bb.harness === 'agy') rt.agy_cumulative_tokens_synced = Math.max(prevTok, bd.total);
          await one(
            `UPDATE tuning_branches SET tokens_used = GREATEST(tokens_used, $2::bigint), runtime_context_json = $3 WHERE id=$1 RETURNING id`,
            [bb.id, Math.max(prevTok, bd.total), JSON.stringify(rt)],
          );
          if (delta > 0) synced += 1;
        }
      } catch { /* best-effort backfill */ }
    }

    const activeOverseers = await many(
      `SELECT o.id, o.workflow_id, o.overseer_member_id, o.harness, o.session_id, o.codexweb_grant_id, o.auto_state_json
       FROM tuning_overseers o
       JOIN tuning_workflows w ON w.id = o.workflow_id
       WHERE w.status = 'running'
         AND o.status = 'active'
         AND o.session_id IS NOT NULL AND o.session_id <> ''
         AND o.codexweb_grant_id IS NOT NULL
         AND (
           COALESCE(o.auto_state_json->'pending_async_review'->>'dispatch_id', '') <> ''
           OR COALESCE(o.auto_state_json->>'live_tokens_synced_at', '') = ''
           OR (o.auto_state_json->>'live_tokens_synced_at')::timestamptz <= now() - interval '25 seconds'
         )
       ORDER BY
         CASE WHEN COALESCE(o.auto_state_json->'pending_async_review'->>'dispatch_id', '') <> '' THEN 0 ELSE 1 END ASC,
         COALESCE((o.auto_state_json->>'last_poll_attempt_at')::timestamptz, (o.auto_state_json->>'live_tokens_synced_at')::timestamptz, '1970-01-01'::timestamptz) ASC,
         o.id ASC
       LIMIT 24`,
    );
    const nowOvMs = Date.now();
    for (const ov of activeOverseers) {
      try {
        const autoSt = (ov.auto_state_json && typeof ov.auto_state_json === 'object') ? { ...ov.auto_state_json } : {};
        const ovEpoch = Math.max(1, Number(autoSt.overseer_epoch || 1));
        const pendingAsync = autoSt.pending_async_review && autoSt.pending_async_review.dispatch_id ? autoSt.pending_async_review : null;
        const lastOvSyncMs = autoSt.live_tokens_synced_at ? Date.parse(String(autoSt.live_tokens_synced_at)) : 0;
        if (!pendingAsync && lastOvSyncMs && nowOvMs - lastOvSyncMs < 25_000) continue;
        const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id]);
        if (!grant) continue;
        const target = await resolveAuthorizedCodexWebTarget(grant);
        const client = await openCodexWebSession(target);
        if (!client.authenticated) continue;
        let bd = null;
        let asyncDone = false;
        let asyncRawText = '';
        if (ov.harness === 'dsh') {
          const dshRpc = await createDshProxyCaller(client);
          const proj = await dshRpc('session/projections', { request: { sessionId: ov.session_id } }, 6000).catch(() => null);
          bd = parseDshTokenBreakdown(proj?.values?.tokenUsage);
        } else if (ov.harness === 'codex') {
          const [stRes, viewRes] = await Promise.all([
            client.req(`/api/sessions/${encodeURIComponent(ov.session_id)}/status`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null })),
            pendingAsync ? client.req(`/api/sessions/${encodeURIComponent(ov.session_id)}`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null })) : Promise.resolve({ ok: false, json: null }),
          ]);
          bd = parseCodexStatusTokens(stRes.ok ? stRes.json : null, viewRes.ok ? viewRes.json : null);
          if (pendingAsync && viewRes.ok && viewRes.json?.session) {
            const isRun = Boolean(viewRes.json.session.running || viewRes.json.turn?.running);
            if (!isRun) {
              const hist = await client.req(`/api/sessions/${encodeURIComponent(ov.session_id)}/history?limit=100`, { method: 'GET', timeoutMs: 5000 }).catch(() => ({ ok: false, json: null }));
              const entries = Array.isArray(hist.json?.entries) ? hist.json.entries : [];
              asyncRawText = extractTurnBoundReply(entries, {
                dispatchId: pendingAsync.dispatch_id,
                targetUserOrdinal: pendingAsync.target_user_ordinal,
                harness: 'codex',
              });
              asyncDone = true;
            }
          }
        } else if (ov.harness === 'agy') {
          bd = await readAgyTranscriptTokens(ov.session_id);
          if (pendingAsync) {
            const viewRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(ov.session_id)}?slim=1`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
            if (viewRes.ok && viewRes.json) {
              const snap = viewRes.json;
              const isRun = Boolean(snap.busy || snap.running);
              if (!isRun) {
                const msgs = Array.isArray(snap.messages) ? snap.messages : [];
                asyncRawText = extractTurnBoundReply(msgs, {
                  dispatchId: pendingAsync.dispatch_id,
                  targetUserOrdinal: pendingAsync.target_user_ordinal,
                  harness: 'agy',
                });
                asyncDone = true;
              }
            }
          }
        }
        const sessKey = `${ov.harness}:${ov.session_id}`;
        const baselines = (autoSt.session_token_baselines && typeof autoSt.session_token_baselines === 'object')
          ? { ...autoSt.session_token_baselines }
          : {};
        if (Object.keys(baselines).length === 0 && Number(autoSt.live_tokens_used || 0) > 0 && (!bd || bd.total < Number(autoSt.live_tokens_used || 0))) {
          baselines.__legacy__ = Number(autoSt.live_tokens_used || 0);
        }
        const prevSessTok = Math.max(0, Number(baselines[sessKey] || 0));
        if (bd && bd.total > 0) {
          baselines[sessKey] = Math.max(prevSessTok, Math.round(bd.total));
          autoSt.token_breakdown = bd;
        }
        autoSt.session_token_baselines = baselines;
        const summedSessionsTok = Object.values(baselines).reduce((acc, v) => acc + Math.max(0, Number(v || 0)), 0);
        const nowPollIso = new Date().toISOString();
        autoSt.live_tokens_synced_at = nowPollIso;
        autoSt.last_poll_attempt_at = nowPollIso;
        autoSt.live_tokens_used = Math.max(Number(autoSt.live_tokens_used || 0), summedSessionsTok);
        const dispatchTokensDelta = bd && bd.total > 0
          ? Math.max(0, Math.round(bd.total) - Math.max(0, Number(pendingAsync?.start_session_tokens || 0)))
          : 0;

        const casUpdated = await one(
          `UPDATE tuning_overseers
           SET auto_state_json=$2
           WHERE id=$1
             AND harness=$3
             AND session_id=$4
             AND COALESCE((auto_state_json->>'overseer_epoch')::int, 1) = $5
           RETURNING id`,
          [ov.id, JSON.stringify(autoSt), ov.harness, ov.session_id, ovEpoch],
        );
        if (pendingAsync && asyncDone) {
          const ovActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [ov.overseer_member_id]).catch(() => null)
            || { id: ov.overseer_member_id || 'system', name: ov.overseer_member_id || 'overseer', role: 'member' };
          const extractedVerdict = asyncRawText ? extractStructuredBlock(asyncRawText, 'am-oversight-verdict') : null;
          await runnerAckDispatch(ovActor, pendingAsync.dispatch_id, {
            ok: true,
            ack_epoch: Number(pendingAsync.overseer_epoch || ovEpoch),
            overseer_epoch: Number(pendingAsync.overseer_epoch || ovEpoch),
            session_id: ov.session_id,
            model_turn_executed: true,
            async_finalized: true,
            live_running: false,
            raw_output: asyncRawText.slice(0, 60000),
            ...(extractedVerdict ? { oversight_verdict: extractedVerdict } : {}),
            summary: summarizeLatestText(asyncRawText, 500) || (asyncRawText ? `${String(ov.harness).toUpperCase()} 独立监管已完成审查` : `${String(ov.harness).toUpperCase()} 审查轮次未产出有效结论`),
            tokens_delta: dispatchTokensDelta,
          }).catch(() => {});
          synced += 1;
        } else if (casUpdated) {
          synced += 1;
        }
      } catch { /* best-effort overseer token & async review sync */ }
    }
  } catch { /* best-effort token reconciliation */ }

  return synced;
}

const SILENCE_NO_PROGRESS_MAX_PULSES = 3;

function buildProgressiveSelfHealPulsePrompt(sw, pulseStage, maxPulses) {
  if (pulseStage === 1) {
    return {
      runLabel: `自主推进与根因自愈巡检 (1/${maxPulses})`,
      prompt: [
        `[AM·TASK-${sw.task_number} · 阶段 1/${maxPulses}：自主推进与工程自愈唤醒]`,
        `系统巡检发现当前工作流全员已静默待命超过 4 分钟（且无未决提问或待执行派单）。`,
        `请主控立即调用 \`tuning_status(workflow_id="${sw.id}")\` 核对最新进展并主动推进（默认规则是安全红线而非死板流程图，红线内一切工程手段完全自主）：`,
        `1) 若子任务遇到环境/容器/依赖/编译/代码/精度/性能问题，请驱动其按「一手取证 → 对照同机正常样本 Diff → 自主修配置/打补丁/换参数/换镜像实测」亲手修通；`,
        `2) 若完整整机暂忙，优先通过 \`tuning_split_branch\` 推进不占卡（源码分析、离线编译、补丁准备、测试脚本）或少卡（4/8-Die）高价值并行工作，切勿整条工作流干等；`,
        `3) 若目标已达成，及时推进交付收尾。`,
      ].join('\n'),
    };
  }
  if (pulseStage === 2) {
    return {
      runLabel: `强制破局·推翻旧假设攻关 (2/${maxPulses})`,
      prompt: [
        `[AM·TASK-${sw.task_number} · 阶段 2/${maxPulses}：强制破局·推翻旧假设与洁净视角攻关]`,
        `⚠️ 上一轮自主唤醒后仍未产生新实测实验且再次全员静默——这说明团队大概率陷入了**错误前提假设、旧上下文定势或单一失败路径**！`,
        `本轮强制破局指令（**严禁再重复前两轮的相同命令或同维度排查**）：`,
        `1) 立刻质疑并推翻此前的阻塞假设：要求子任务提供原始报错日志与同机/同环境正常样本的逐项 Diff，从**本质不同的新维度**做最小隔离验证（如容器权限/namespace、基础镜像、依赖版本、源码补丁、替代运行路径）；`,
        `2) 若原分支上下文已陷入死胡同，请果断调用 \`tuning_split_branch\` 派发一个**全新洁净上下文分片（Clean-Room Probe）**独立验真，或先并行推进不依赖受阻资源的离线分析/算子/补丁工作；`,
        `3) 绝不允许把「第一种做法不行」当作无法推进的理由，请立即下发破局指令！`,
      ].join('\n'),
    };
  }
  return {
    runLabel: `最终自主挽救审查 (${pulseStage}/${maxPulses})`,
    prompt: [
      `[AM·TASK-${sw.task_number} · 阶段 ${pulseStage}/${maxPulses}：自动熔断前最终自主挽救审查]`,
      `⚠️ 工作流已连续 ${pulseStage - 1} 轮无新实测产出；若本轮后仍再次全员静默，系统将触发防空烧 Token 兜底熔断并挂起等待人工确认。`,
      `请主控严格区分当前卡点并做最后一次自主决断：`,
      `1) 若属于**工程/环境/容器/依赖/代码/脚本问题** → 绝不甩锅人工！请立即拿出具体修复或替代绕行方案派发子任务修通，让任务恢复实测进展；`,
      `2) 仅当已穷尽 ≥ 2 种本质不同自主修复/绕行方案，仍确属**物理全池满载无可用资源 / 外部私有权限缺失 / 需求目标拍板**等绝对无法自主越过的外部边界时，请调用 \`tuning_ask(workflow_id="${sw.id}", from_branch="lead", to_branch="human", kind="escalation", attempted_fixes=["已尝试方案1及原始报错","已尝试方案2及原始报错"], question="<事实+根因+2-3个供负责人拍板的选项>")\` 清晰挂起等待负责人确认。`,
    ].join('\n'),
  };
}

export async function runWholeWorkflowSilenceGuard({ workflowId = null, allowManagedDefault = false, cooldownMs = 12 * 60 * 1000 } = {}) {
  const results = [];
  try {
    const params = [];
    const extraFilters = [];
    if (workflowId) {
      params.push(workflowId);
      extraFilters.push(`AND w.id = $${params.length}`);
    }
    if (!allowManagedDefault) {
      extraFilters.push(`AND COALESCE(w.target_agent_id, '') <> 'managed-default'`);
    }
    const cooldownSec = Math.max(0, Math.floor(Number(cooldownMs || 0) / 1000));
    params.push(cooldownSec);
    const cooldownParamIdx = params.length;

    const silentWfs = await many(
      `SELECT w.id, w.task_id, w.title, w.created_by, w.epoch AS wf_epoch, w.objective_version,
              w.target_agent_id AS wf_agent_id,
              COALESCE((w.objective_json->>'orchestration_rules_version')::int, 1) AS rules_version,
              t.number AS task_number,
              lb.id AS lead_id, lb.epoch AS lead_epoch, lb.harness AS lead_harness, lb.target_agent_id AS lead_agent_id,
              lb.target_agent_owner_id AS lead_agent_owner_id, lb.codexweb_grant_id AS lead_grant_id,
              lb.last_summary AS lead_summary, lb.runtime_context_json AS lead_rt,
              (SELECT count(*)::int FROM tuning_branches wb WHERE wb.workflow_id = w.id AND wb.role <> 'master') AS total_workers,
              (SELECT string_agg(wb.branch_key || ': ' || COALESCE(LEFT(wb.last_summary, 110), '待命'), ' | ' ORDER BY wb.branch_key)
               FROM tuning_branches wb
               WHERE wb.workflow_id = w.id AND wb.role <> 'master' AND wb.status = 'idle') AS worker_summaries
       FROM tuning_workflows w
       JOIN tasks t ON t.id = w.task_id
       JOIN tuning_branches lb ON lb.workflow_id = w.id AND lb.branch_key = 'lead'
       WHERE w.status = 'running'
         AND COALESCE(w.objective_json->>'workflow_mode', 'free_collab') <> 'dual_audit'
         AND lb.status = 'idle'
         AND lb.session_id IS NOT NULL AND lb.session_id <> ''
         AND COALESCE((w.objective_json->>'auto_patrol')::boolean, COALESCE((w.objective_json->>'auto_kickoff')::boolean, true)) = true
         ${extraFilters.join('\n         ')}
         AND NOT EXISTS (SELECT 1 FROM tuning_branches rb WHERE rb.workflow_id = w.id AND rb.status IN ('running', 'waiting_answer', 'quarantined'))
         AND NOT EXISTS (SELECT 1 FROM tuning_dispatches d WHERE d.workflow_id = w.id AND (d.status = 'pending' OR (d.status = 'claimed' AND d.updated_at > now() - interval '15 minutes')))
         AND NOT EXISTS (SELECT 1 FROM tuning_waits tw WHERE tw.workflow_id = w.id AND tw.status = 'open')
         AND (SELECT MAX(updated_at) FROM tuning_branches ab WHERE ab.workflow_id = w.id) < now() - interval '4 minutes'
         AND (
           $${cooldownParamIdx}::int <= 0
           OR COALESCE(lb.runtime_context_json->>'workflow_silence_pulse_at', '') = ''
           OR (lb.runtime_context_json->>'workflow_silence_pulse_at')::timestamptz <= now() - ($${cooldownParamIdx}::int * interval '1 second')
         )
       ORDER BY COALESCE((lb.runtime_context_json->>'workflow_silence_pulse_at')::timestamptz, '1970-01-01'::timestamptz) ASC, w.updated_at ASC
       LIMIT 8`,
      params,
    );
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const sw of silentWfs) {
      let gatewayProbeHealthy = false;
      const preLrt = sw.lead_rt && typeof sw.lead_rt === 'object' ? sw.lead_rt : {};
      if (Number(preLrt.consecutive_silence_gateway_failures || 0) >= 3) {
        try {
          let probeTarget = null;
          if (sw.lead_grant_id) {
            const gRow = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [sw.lead_grant_id]);
            if (gRow) probeTarget = await resolveAuthorizedCodexWebTarget(gRow);
          } else {
            const aid = sw.lead_agent_id || sw.wf_agent_id;
            if (aid) probeTarget = await resolveCodexWebTarget({ id: sw.lead_agent_owner_id || sw.created_by }, aid);
          }
          if (probeTarget) {
            const probeCli = await openCodexWebSession(probeTarget);
            if (probeCli?.authenticated) {
              const probeUrl = sw.lead_harness === 'agy' ? '/integrations/agy/api/sessions' : '/api/sessions';
              const pRes = await probeCli.req(probeUrl, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false }));
              if (pRes.ok) gatewayProbeHealthy = true;
            }
          }
        } catch { /* still down */ }
      }

      const decision = await transaction(async cx => {
        const liveWf = await one(
          `SELECT w.*, t.number AS task_number
           FROM tuning_workflows w JOIN tasks t ON t.id = w.task_id
           WHERE w.id=$1 FOR UPDATE OF w`,
          [sw.id],
          cx,
        );
        if (!liveWf || liveWf.status !== 'running') return { skip: 'workflow_not_running' };
        if (liveWf.objective_json?.forced_closeout_lock?.locked === true) return { skip: 'forced_closeout_locked' };
        const liveRulesVer = Number(liveWf.objective_json?.orchestration_rules_version || 1);
        if (
          Number(liveWf.epoch) !== Number(sw.wf_epoch)
          || Number(liveWf.objective_version) !== Number(sw.objective_version)
          || liveRulesVer !== Number(sw.rules_version)
        ) {
          return { skip: 'workflow_mutated_concurrently' };
        }
        const liveBranches = await many(
          `SELECT * FROM tuning_branches WHERE workflow_id=$1 ORDER BY id FOR UPDATE`,
          [sw.id],
          cx,
        );
        const liveLead = liveBranches.find(b => b.branch_key === 'lead');
        if (!liveLead || liveLead.status !== 'idle' || Number(liveLead.epoch) !== Number(sw.lead_epoch)) {
          return { skip: 'lead_state_changed' };
        }
        if (liveBranches.some(b => ['running', 'waiting_answer', 'quarantined'].includes(b.status))) {
          return { skip: 'branch_active_or_waiting' };
        }
        const activeExtJobBranch = liveBranches.find(b => {
          const ej = inspectExternalJobState(b, nowMs);
          return ej.active && !ej.stale;
        });
        if (activeExtJobBranch) {
          return { skip: 'active_external_job', branch_key: activeExtJobBranch.branch_key };
        }
        const openWait = await one(`SELECT id FROM tuning_waits WHERE workflow_id=$1 AND status='open' LIMIT 1`, [sw.id], cx);
        if (openWait) return { skip: 'open_wait_exists' };
        const activeDisp = await one(`SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND (status = 'pending' OR (status = 'claimed' AND updated_at > now() - interval '15 minutes')) LIMIT 1`, [sw.id], cx);
        if (activeDisp) return { skip: 'active_dispatch_exists' };

        // If workflow has a compute pool and currently has ZERO available cards, let the resource watcher wait quietly at 0 token cost instead of escalating to human!
        if (Array.isArray(liveWf.candidate_resources_json) && liveWf.candidate_resources_json.length > 0) {
          const poolState = await inspectWorkflowCandidatePoolAvailability(cx, liveWf).catch(() => null);
          if (poolState?.has_pool && !poolState.has_available_cards) {
            return { skip: 'waiting_for_pool_cards' };
          }
        }

        const lrt = (liveLead.runtime_context_json && typeof liveLead.runtime_context_json === 'object') ? { ...liveLead.runtime_context_json } : {};
        const lastPulseMs = lrt.workflow_silence_pulse_at ? Date.parse(String(lrt.workflow_silence_pulse_at)) : 0;
        if (cooldownMs > 0 && lastPulseMs && nowMs - lastPulseMs < cooldownMs) {
          return { skip: 'cooldown' };
        }

        let confirmedPulses = Number(lrt.consecutive_no_progress_pulses || 0);
        let gatewayFailures = Number(lrt.consecutive_silence_gateway_failures || 0);
        if (lrt.pending_silence_pulse?.dispatch_id) {
          const prevDisp = await one(
            `SELECT status, result_json FROM tuning_dispatches WHERE id=$1`,
            [lrt.pending_silence_pulse.dispatch_id],
            cx,
          );
          if (prevDisp) {
            const didExec = prevDisp.status === 'acked'
              && prevDisp.result_json?.ok === true
              && prevDisp.result_json?.model_turn_executed === true
              && prevDisp.result_json?.queued_during_run !== true
              && prevDisp.result_json?.delivery_state !== 'queued';
            if (didExec) {
              confirmedPulses = Math.max(confirmedPulses, Number(lrt.pending_silence_pulse.stage || 1));
              gatewayFailures = 0;
            } else if (prevDisp.status === 'failed' || prevDisp.result_json?.transient_gateway_error === true || prevDisp.result_json?.ok === false) {
              gatewayFailures += 1;
            }
          }
        }
        if (gatewayFailures >= 3 && gatewayProbeHealthy) {
          gatewayFailures = 0;
          await cx.query(
            `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
             VALUES($1, 'lead', 'gateway_recovered', $2, $3, $4)`,
            [sw.id, liveWf.created_by || null, '网关健康探测已恢复，自动清除传输故障标记并恢复主控巡检', JSON.stringify({ episode_id: lrt.gateway_outage_episode_id || null })],
          );
          delete lrt.gateway_outage_episode_id;
        }

        const prog = await computeWorkflowProgressCountTx(cx, sw.id, liveWf.objective_version);
        const curProgCount = prog.total_progress;
        const prevProgCount = lrt.last_pulse_progress_count != null ? Number(lrt.last_pulse_progress_count) : null;
        const hadNewProgress = prevProgCount !== null && curProgCount > prevProgCount;
        if (hadNewProgress) {
          confirmedPulses = 0;
          gatewayFailures = 0;
        }
        const nextStage = confirmedPulses + 1;

        if (gatewayFailures >= 3 && confirmedPulses === 0) {
          const existingEpisode = lrt.gateway_outage_episode_id ? String(lrt.gateway_outage_episode_id) : '';
          const episodeId = existingEpisode || `gw-${randomUUID().slice(0, 10)}`;
          const gwMsg = `执行器/网关连续 ${gatewayFailures} 次启动主控失败（模型实际执行 0 次，未消耗工程自救机会）。请检查 CodexWeb / AGY / DSH 网关连通性，网关恢复后系统将自动探测并续跑。`;
          await cx.query(
            `UPDATE tuning_branches
             SET runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $2::jsonb
             WHERE id=$1`,
            [liveLead.id, JSON.stringify({
              workflow_silence_pulse_at: nowIso,
              consecutive_silence_gateway_failures: gatewayFailures,
              gateway_outage_episode_id: episodeId,
              last_gateway_alert_at: nowIso,
              pending_silence_pulse: null,
            })],
          );
          if (!existingEpisode) {
            await cx.query(
              `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
               VALUES($1, 'lead', 'gateway_delivery_failed', $2, $3, $4)`,
              [sw.id, liveWf.created_by || null, gwMsg, JSON.stringify({ gateway_failures: gatewayFailures, model_executions: 0, episode_id: episodeId })],
            );
            await notify(cx, liveWf.task_id, liveWf.created_by, 'tuning_human_escalation', `tuning:gw_fail:${sw.id}:${episodeId}`, {
              workflow_id: sw.id,
              task_number: liveWf.task_number,
              summary: gwMsg,
              message: gwMsg,
              url: `/tuning/${sw.id}`,
            });
          }
          return { action: 'gateway_alerted', gateway_failures: gatewayFailures, deduplicated: Boolean(existingEpisode) };
        }

        if (nextStage > SILENCE_NO_PROGRESS_MAX_PULSES) {
          const escQuestion = [
            `系统防空转熔断：工作流已历经 ${SILENCE_NO_PROGRESS_MAX_PULSES} 轮真实模型自救唤醒，仍无新增可验证工程进展或实测实验（当前有效进度 ${curProgCount} 项：实验 ${prog.eligible_experiments} / 工程证据 ${prog.engineering_milestones}）且全员再次静默回 idle。为避免继续无效消耗 Token，已自动暂停唤醒并升级请求负责人 (@${liveWf.created_by}) 人工确认决策：`,
            `- 主控最近摘要：${String(liveLead.last_summary || '无').slice(0, 260)}`,
            ...(sw.worker_summaries ? [`- 活跃子任务状态：${String(sw.worker_summaries).slice(0, 320)}`] : []),
            `- 请在下方直接回复指示；回复提交后熔断计数自动清零并立刻唤醒主控继续推进。`,
          ].join('\n');
          const waitRow = await one(
            `INSERT INTO tuning_waits(workflow_id, from_branch, to_branch, kind, metadata_json, question, created_by)
             VALUES($1, 'lead', 'human', 'auto_stall_escalation', $2, $3, $4) RETURNING *`,
            [
              sw.id,
              JSON.stringify({
                objective_version: Number(liveWf.objective_version || 1),
                escalation_target: 'human',
                owner_member_id: liveWf.created_by,
                consecutive_no_progress_pulses: nextStage,
                progress_count_at_escalation: curProgCount,
                eligible_experiments: prog.eligible_experiments,
                engineering_milestones: prog.engineering_milestones,
                triggered_at: nowIso,
              }),
              escQuestion,
              liveWf.created_by,
            ],
            cx,
          );
          const escSummary = `[防空转自动熔断·待人工确认] 连续 ${SILENCE_NO_PROGRESS_MAX_PULSES} 轮真实模型唤醒无新可验证进展，已停止自动唤醒等待负责人 (@${liveWf.created_by}) 确认指示`;
          await cx.query(
            `UPDATE tuning_branches
             SET status='waiting_answer',
                 last_summary=$2,
                 runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $3::jsonb,
                 updated_at=now()
             WHERE id=$1`,
            [
              liveLead.id,
              escSummary,
              JSON.stringify({
                consecutive_no_progress_pulses: nextStage,
                last_pulse_progress_count: curProgCount,
                last_pulse_exp_count: prog.eligible_experiments,
                auto_escalated_at: nowIso,
                auto_escalated_wait_id: waitRow.id,
                pending_silence_pulse: null,
              }),
            ],
          );
          await cx.query(
            `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
             VALUES($1, 'lead', 'stall_auto_escalated', $2, $3, $4)`,
            [
              sw.id,
              liveWf.created_by,
              `防空转自动熔断：连续 ${SILENCE_NO_PROGRESS_MAX_PULSES} 轮真实唤醒无新可验证进展，已升级待人工确认`,
              JSON.stringify({
                wait_id: waitRow.id,
                consecutive_no_progress_pulses: nextStage,
                progress_count: curProgCount,
                eligible_experiments: prog.eligible_experiments,
                engineering_milestones: prog.engineering_milestones,
                lead_summary: String(liveLead.last_summary || '').slice(0, 260),
              }),
            ],
          );
          await notify(cx, liveWf.task_id, liveWf.created_by, 'tuning_human_escalation', `tuning:stall_esc:${waitRow.id}`, {
            workflow_id: sw.id,
            task_number: liveWf.task_number,
            wait_id: waitRow.id,
            from_branch: 'lead',
            kind: 'auto_stall_escalation',
            summary: escSummary,
            message: escSummary,
            url: `/tuning/${sw.id}?tab=waits`,
          });
          return { action: 'circuit_breaker_escalated', wait_id: waitRow.id, pulses: nextStage };
        }

        const leadOnlyHint = Number(sw.total_workers || 0) === 0
          ? '\n> 当前工作流仅组装了主控节点：请直接自主执行诊断/修复/验证，或调用 `tuning_decide(action="add_branch", ...)` 创建独立执行分支推进，严禁只写计划后再次静默。'
          : '';
        const pulsePack = buildProgressiveSelfHealPulsePrompt(sw, nextStage, SILENCE_NO_PROGRESS_MAX_PULSES);
        const disp = await enqueueSilencePulseDispatchTx(cx, liveWf, liveLead, {
          prompt: `${pulsePack.prompt}${leadOnlyHint}`,
          runLabel: pulsePack.runLabel,
          stage: nextStage,
          baselineProgressCount: curProgCount,
          rulesVersion: liveRulesVer,
        });
        await cx.query(
          `UPDATE tuning_branches
           SET runtime_context_json = (COALESCE(runtime_context_json, '{}'::jsonb) - 'gateway_outage_episode_id') || $2::jsonb
           WHERE id=$1`,
          [
            liveLead.id,
            JSON.stringify({
              workflow_silence_pulse_at: nowIso,
              consecutive_no_progress_pulses: confirmedPulses,
              consecutive_silence_gateway_failures: gatewayFailures,
              last_pulse_progress_count: curProgCount,
              last_pulse_exp_count: prog.eligible_experiments,
              pending_silence_pulse: disp?.id ? {
                dispatch_id: disp.id,
                stage: nextStage,
                objective_version: Number(liveWf.objective_version || 1),
                baseline_progress_count: curProgCount,
                dispatched_at: nowIso,
              } : null,
            }),
          ],
        );
        return {
          action: 'pulsed_lead',
          stage: nextStage,
          dispatch_id: disp?.id || null,
        };
      }).catch(() => null);

      if (!decision || decision.skip) continue;
      if (decision.action === 'circuit_breaker_escalated') {
        results.push({ workflow_id: sw.id, action: 'circuit_breaker_escalated', wait_id: decision.wait_id, pulses: decision.pulses });
      } else if (decision.action === 'gateway_alerted') {
        results.push({ workflow_id: sw.id, action: 'gateway_alerted', gateway_failures: decision.gateway_failures, deduplicated: decision.deduplicated });
      } else if (decision.action === 'pulsed_lead') {
        results.push({ workflow_id: sw.id, action: 'pulsed_lead', pulses: decision.stage, stage: decision.stage, dispatch_id: decision.dispatch_id });
      }
    }
  } catch { /* best-effort silence guard */ }
  return results;
}

export async function runResourceAvailabilityWakeupGuard({
  workflowId = null,
  allowManagedDefault = false,
  minIdleMs = 4 * 60 * 1000,
  checkIntervalMs = 5 * 60 * 1000,
  wakeupCooldownMs = 10 * 60 * 1000,
} = {}) {
  const results = [];
  try {
    const params = [];
    const extraFilters = [];
    if (workflowId) {
      params.push(workflowId);
      extraFilters.push(`AND w.id = $${params.length}`);
    }
    if (!allowManagedDefault) {
      extraFilters.push(`AND COALESCE(w.target_agent_id, '') <> 'managed-default'`);
    }
    const minIdleSec = Math.max(0, Math.floor(Number(minIdleMs || 0) / 1000));
    params.push(minIdleSec);
    const minIdleParamIdx = params.length;

    const candidates = await many(
      `SELECT w.id, w.task_id, w.title, w.created_by, w.epoch AS wf_epoch, w.objective_version,
              t.number AS task_number,
              lb.id AS lead_id, lb.epoch AS lead_epoch, lb.harness AS lead_harness,
              lb.runtime_context_json AS lead_rt
       FROM tuning_workflows w
       JOIN tasks t ON t.id = w.task_id
       JOIN tuning_branches lb ON lb.workflow_id = w.id AND lb.branch_key = 'lead'
       WHERE w.status = 'running'
         AND COALESCE(w.objective_json->>'workflow_mode', 'free_collab') <> 'dual_audit'
         AND COALESCE((w.objective_json->>'auto_resource_wakeup')::boolean, true) = true
         AND jsonb_typeof(COALESCE(w.candidate_resources_json, '[]'::jsonb)) = 'array'
         AND jsonb_array_length(COALESCE(w.candidate_resources_json, '[]'::jsonb)) > 0
         AND lb.status = 'idle'
         AND lb.session_id IS NOT NULL AND lb.session_id <> ''
         ${extraFilters.join('\n         ')}
         AND NOT EXISTS (SELECT 1 FROM tuning_branches rb WHERE rb.workflow_id = w.id AND rb.status IN ('running', 'waiting_answer', 'quarantined'))
         AND NOT EXISTS (SELECT 1 FROM tuning_dispatches d WHERE d.workflow_id = w.id AND (d.status = 'pending' OR (d.status = 'claimed' AND d.updated_at > now() - interval '15 minutes')))
         AND NOT EXISTS (SELECT 1 FROM tuning_waits tw WHERE tw.workflow_id = w.id AND tw.status = 'open')
         AND (
           $${minIdleParamIdx}::int <= 0
           OR (SELECT MAX(updated_at) FROM tuning_branches ab WHERE ab.workflow_id = w.id) <= now() - ($${minIdleParamIdx}::int * interval '1 second')
         )
       ORDER BY COALESCE((lb.runtime_context_json->>'resource_watch_checked_at')::timestamptz, '1970-01-01'::timestamptz) ASC
       LIMIT 10`,
      params,
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const sw of candidates) {
      const preLrt = sw.lead_rt && typeof sw.lead_rt === 'object' ? sw.lead_rt : {};
      const lastCheckedMs = preLrt.resource_watch_checked_at ? Date.parse(String(preLrt.resource_watch_checked_at)) : 0;
      if (checkIntervalMs > 0 && lastCheckedMs && nowMs - lastCheckedMs < checkIntervalMs) {
        continue;
      }

      const outcome = await transaction(async cx => {
        const liveWf = await one(
          `SELECT w.*, t.number AS task_number
           FROM tuning_workflows w JOIN tasks t ON t.id = w.task_id
           WHERE w.id=$1 FOR UPDATE OF w`,
          [sw.id],
          cx,
        );
        if (!liveWf || liveWf.status !== 'running') return { skip: 'workflow_not_running' };
        if (liveWf.objective_json?.forced_closeout_lock?.locked === true) return { skip: 'forced_closeout_locked' };
        if (liveWf.objective_json?.auto_resource_wakeup === false) return { skip: 'disabled' };
        const liveBranches = await many(
          `SELECT * FROM tuning_branches WHERE workflow_id=$1 ORDER BY id FOR UPDATE`,
          [sw.id],
          cx,
        );
        const liveLead = liveBranches.find(b => b.branch_key === 'lead');
        if (!liveLead || liveLead.status !== 'idle' || Number(liveLead.epoch) !== Number(sw.lead_epoch)) {
          return { skip: 'lead_state_changed' };
        }
        if (liveBranches.some(b => ['running', 'waiting_answer', 'quarantined'].includes(b.status))) {
          return { skip: 'branch_active_or_waiting' };
        }
        const activeExt = liveBranches.find(b => {
          const ej = inspectExternalJobState(b, nowMs);
          return ej.active && !ej.stale;
        });
        if (activeExt) return { skip: 'active_external_job' };
        const openWait = await one(`SELECT id FROM tuning_waits WHERE workflow_id=$1 AND status='open' LIMIT 1`, [sw.id], cx);
        if (openWait) return { skip: 'open_wait_exists' };
        const activeDisp = await one(`SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND (status = 'pending' OR (status = 'claimed' AND updated_at > now() - interval '15 minutes')) LIMIT 1`, [sw.id], cx);
        if (activeDisp) return { skip: 'active_dispatch_exists' };

        const lrt = (liveLead.runtime_context_json && typeof liveLead.runtime_context_json === 'object')
          ? { ...liveLead.runtime_context_json }
          : {};
        const lCheckedMs = lrt.resource_watch_checked_at ? Date.parse(String(lrt.resource_watch_checked_at)) : 0;
        if (checkIntervalMs > 0 && lCheckedMs && nowMs - lCheckedMs < checkIntervalMs) {
          return { skip: 'check_cooldown' };
        }

        const pool = await inspectWorkflowCandidatePoolAvailability(cx, liveWf);
        // If any candidate probes are stale (>12m), enqueue fresh background resource_probe jobs (deduped)
        for (const rid of (pool.stale_resource_ids || []).slice(0, 6)) {
          await enqueueJob(cx, 'resource_probe', `res_probe_wf:${rid}:${Math.floor(nowMs / (10 * 60 * 1000))}`, { resource_id: rid }).catch(() => {});
        }

        const prog = await computeWorkflowProgressCountTx(cx, sw.id, liveWf.objective_version);
        const curProg = prog.total_progress;
        const prevWakeProg = lrt.resource_watch_last_wakeup_progress != null ? Number(lrt.resource_watch_last_wakeup_progress) : null;
        let streak = Number(lrt.resource_watch_wakeup_streak || 0);
        if (prevWakeProg !== null && curProg > prevWakeProg) {
          streak = 0;
        }

        // Case 1: Pool truly has NO free cards right now -> wait quietly (0 token cost, never interrupt human!)
        if (!pool.has_available_cards) {
          const lastWaitLogMs = lrt.resource_watch_wait_logged_at ? Date.parse(String(lrt.resource_watch_wait_logged_at)) : 0;
          const shouldEmitWaitLog = !lastWaitLogMs || (nowMs - lastWaitLogMs >= 30 * 60 * 1000);
          await cx.query(
            `UPDATE tuning_branches
             SET runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $2::jsonb
             WHERE id=$1`,
            [liveLead.id, JSON.stringify({
              resource_watch_checked_at: nowIso,
              resource_watch_state: 'waiting_for_cards',
              resource_watch_summary: pool.summary_line,
              ...(shouldEmitWaitLog ? { resource_watch_wait_logged_at: nowIso } : {}),
            })],
          );
          if (shouldEmitWaitLog) {
            await cx.query(
              `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
               VALUES($1, 'lead', 'resource_poll_waiting', $2, $3, $4)`,
              [
                sw.id,
                liveWf.created_by || null,
                `定时算力池巡检：当前无空闲卡位，工作流零 Token 静默等卡中（有卡将自动唤醒主控）`,
                JSON.stringify({ pool_summary: pool.summary_line, checked_at: nowIso }),
              ],
            );
          }
          return { action: 'waiting_for_cards', pool_summary: pool.summary_line };
        }

        // Case 2: Pool HAS available cards! Respect progressive wakeup cooldown so we never spam tokens if lead repeatedly declines to dispatch.
        const effectiveCooldownMs = streak >= 3
          ? Math.max(wakeupCooldownMs, 30 * 60 * 1000)
          : streak >= 2
            ? Math.max(wakeupCooldownMs, 20 * 60 * 1000)
            : wakeupCooldownMs;
        const lastWakeMs = lrt.resource_watch_wakeup_at ? Date.parse(String(lrt.resource_watch_wakeup_at)) : 0;
        if (effectiveCooldownMs > 0 && lastWakeMs && nowMs - lastWakeMs < effectiveCooldownMs) {
          await cx.query(
            `UPDATE tuning_branches
             SET runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $2::jsonb
             WHERE id=$1`,
            [liveLead.id, JSON.stringify({
              resource_watch_checked_at: nowIso,
              resource_watch_state: 'cards_available_cooldown',
              resource_watch_summary: pool.summary_line,
            })],
          );
          return { skip: 'wakeup_cooldown', pool_summary: pool.summary_line };
        }

        const idleWorkers = liveBranches
          .filter(b => b.role !== 'master' && b.status === 'idle')
          .map(b => `${b.branch_key}(${b.title || b.role})`);
        const nextStreak = streak + 1;
        const wakePrompt = [
          `[AM·TASK-${liveWf.task_number} · 算力池空卡定时巡检自动唤醒 (第 ${nextStreak} 次)]`,
          `系统定时巡检发现工作流全员处于待命状态，但**候选算力池此刻已有可用空闲机器/卡位**！`,
          `- 实时可用算力池快照：${pool.summary_line}`,
          ...(idleWorkers.length ? [`- 当前待命子任务分支：${idleWorkers.join('、')}`] : []),
          `请主控立即执行以下动作（严禁继续待命、严禁画地为牢、严禁再问人类协调机位）：`,
          `1) 直接从上述空闲机器中择优挑机派卡（单机挑整机全空机，双机 PD 挑任意两台全空机；若某台缺固定镜像直接从私有 DockerHub \`docker pull\`，权重在机内核查复用，切勿死守单一历史机或要求现成预装镜像）；`,
          `2) 立即调用 \`tuning_dispatch_branch\` 唤醒待命子任务并行推进实机实验与整改，禁止再发零散纯离线小单；`,
          `3) 严禁主控或子任务自造“无官方控制面审批接口即自动阻断”的软件门禁，在工作流既定授权内直接落地实测并汇报。`,
        ].join('\n');

        const disp = await enqueueSilencePulseDispatchTx(cx, liveWf, liveLead, {
          prompt: wakePrompt,
          runLabel: `有空卡自动唤醒排期 (${pool.full_idle_nodes.length}整机/${pool.near_full_idle_nodes.length}近全空)`,
          stage: nextStreak,
          baselineProgressCount: curProg,
          rulesVersion: Number(liveWf.objective_json?.orchestration_rules_version || 1),
          eventKind: 'resource_wakeup_dispatched',
          eventTitle: `算力池定时巡检检测到空卡（${pool.full_idle_nodes.length} 台整机全空），已自动唤醒主控 lead 派卡开工`,
          extraDetail: {
            pool_summary: pool.summary_line,
            full_idle_count: pool.full_idle_nodes.length,
            near_full_idle_count: pool.near_full_idle_nodes.length,
            partial_idle_count: pool.partial_idle_nodes.length,
            wakeup_streak: nextStreak,
          },
        });

        await cx.query(
          `UPDATE tuning_branches
           SET runtime_context_json = COALESCE(runtime_context_json, '{}'::jsonb) || $2::jsonb
           WHERE id=$1`,
          [liveLead.id, JSON.stringify({
            resource_watch_checked_at: nowIso,
            resource_watch_wakeup_at: nowIso,
            resource_watch_state: 'woke_lead_with_cards',
            resource_watch_summary: pool.summary_line,
            resource_watch_wakeup_streak: nextStreak,
            resource_watch_last_wakeup_progress: curProg,
          })],
        );

        return {
          action: 'woke_lead_with_cards',
          dispatch_id: disp?.id || null,
          pool_summary: pool.summary_line,
          streak: nextStreak,
        };
      }).catch(() => null);

      if (!outcome || outcome.skip) continue;
      results.push({ workflow_id: sw.id, ...outcome });
    }
  } catch { /* best-effort resource wakeup guard */ }
  return results;
}

export {
  AM_CODEX_QUEUE_MARKER_RE,
  buildEffectivePrompt,
  claimNextNativeDispatch,
  executeAgyDispatch,
  executeCodexDispatch,
  parseCodexStatusTokens,
  parseDshTokenBreakdown,
  pruneStaleAgentMeshCodexQueue,
  readAgyTranscriptTokens,
  sumDshTokens,
};
