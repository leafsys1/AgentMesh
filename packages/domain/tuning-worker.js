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
import {
  mergeCookieHeader,
  openCodexWebSession,
  resolveAuthorizedCodexWebTarget,
  resolveCodexWebTarget,
} from './codexweb-adapter.js';
import {
  dispatchBranchFromMcp,
  ensureTuningSchema,
  runnerAckDispatch,
  runnerAuthorizeDispatch,
  syncBranchComputeEnv,
  syncTuningCheckpointToTaskTx,
} from './tuning.js';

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
  return { prompt, deliveredWarningIds: warnIds };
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
  const rawPrompt = isHandoff
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(payload.extra?.dsh_prompt || payload.extra?.prompt || (isWakeup ? (payload.extra?.question || payload.extra?.answer || '') : ''));
  const shouldRunTurn = ((dispatch.action === 'dsh_turn' || isWakeup) && Boolean(rawPrompt.trim()))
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
    ...(extractedVerdict ? { oversight_verdict: extractedVerdict } : {}),
    ...(extractedRect ? { rectification_report: extractedRect } : {}),
    summary: rawText.slice(0, 1200) || (cancelConfirmed ? '⏹ 已响应控面强停并确认 DSH 中止' : '(DSH 已完成执行)'),
    ...(rawText ? { raw_output: rawText.slice(0, 15000) } : {}),
    ...(stopUnverified ? { error: cancelError || 'DSH session still running or timed out' } : {}),
  };
}

const AM_CODEX_QUEUE_MARKER_RE = /(?:^|\n)(?:\[AM·(?:TASK-|监管)|【(?:独立监管非阻断纠偏提醒|子任务整改\/三方同步简报|A2A 独立监管|主控裁决|交付收尾)|\[已合并去重)/;

async function pruneStaleAgentMeshCodexQueue(client, sid) {
  const qRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, {
    method: 'GET',
    timeoutMs: 6000,
  }).catch(() => ({ ok: false, json: null }));
  const items = Array.isArray(qRes.json?.queue) ? qRes.json.queue : [];
  let removed = 0;
  for (const it of items) {
    const itemId = String(it?.id || '').trim();
    const txt = String(it?.text || '');
    if (!itemId || !AM_CODEX_QUEUE_MARKER_RE.test(txt)) continue;
    const del = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      timeoutMs: 5000,
    }).catch(() => ({ ok: false }));
    if (del.ok) removed += 1;
  }
  return { before: items.length, removed };
}

async function executeCodexDispatch(dispatch, payload, target, client, siblingSids = new Set()) {
  const pubOrigin = String(target.publicUrl || '').replace(/\/+$/, '');
  const isStop = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
  const effectiveSessionPath = payload.session_project_path || payload.project_path || 'projects/AM-推理框架调优';
  let sid = (typeof payload.session_id === 'string' && payload.session_id.startsWith('ses_')) ? payload.session_id : null;
  if (dispatch.action === 'handoff_resume') sid = null;

  if (isStop) {
    let pruned = { before: 0, removed: 0 };
    if (sid) {
      pruned = await pruneStaleAgentMeshCodexQueue(client, sid).catch(() => ({ before: 0, removed: 0 }));
      await client.req(`/api/sessions/${encodeURIComponent(sid)}/interrupt`, {
        method: 'POST',
        body: {},
        timeoutMs: 8000,
      }).catch(() => {});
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
  const title = payload.branch_key && rawTitle !== payload.branch_key
    ? `[${tag}] ${rawTitle} (${payload.branch_key})`
    : `[${tag}] ${rawTitle}`;
  const legacyTitle = `[${tag}] ${rawTitle}`;

  // NEVER reuse an existing session on handoff_resume (must create a fresh session on target instance/harness)!
  // On non-handoff retries, match strictly by exact branch title (NEVER by cwd alone, avoiding lead/fw-main collision) and exclude sibling branch session IDs!
  if (!sid && dispatch.action !== 'handoff_resume') {
    const listRes = await client.req('/api/sessions', { method: 'GET', timeoutMs: 8000 }).catch(() => ({ ok: false, json: null }));
    if (listRes.ok && Array.isArray(listRes.json?.sessions)) {
      const existing = listRes.json.sessions.find(s => !s.archivedAt
        && !siblingSids.has(String(s.id || ''))
        && (s.title === title || s.title === legacyTitle));
      if (existing?.id) sid = String(existing.id);
    }
  }

  if (!sid) {
    const createRes = await client.req('/api/sessions', {
      method: 'POST',
      body: { title, folder: effectiveSessionPath },
      timeoutMs: 12000,
    });
    if (!createRes.ok || !createRes.json?.session?.id) {
      const errDetail = createRes.json?.error?.message || createRes.json?.error?.code || createRes.text?.slice(0, 160) || `HTTP ${createRes.status}`;
      throw new Error(`POST /api/sessions failed (${createRes.status}): ${errDetail}`);
    }
    sid = String(createRes.json.session.id);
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

  const rawPrompt = dispatch.action === 'handoff_resume'
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(
        payload.extra?.dsh_prompt
        || payload.extra?.prompt
        || (dispatch.action === 'wakeup_branch' ? (payload.extra?.question || payload.extra?.answer || '') : '')
        || (dispatch.action === 'spawn_session' ? payload.brief || '' : ''),
      );
  let turnStarted = false;
  let turnWarn = '';
  let deliveredWarningIds = [];
  let queuePrunedCount = 0;
  let queuedDuringRun = false;
  if (rawPrompt.trim() && !(dispatch.action === 'handoff_resume' && payload.extra?.auto_resume === false)) {
    const built = buildEffectivePrompt(payload, rawPrompt.trim());
    deliveredWarningIds = built.deliveredWarningIds || [];
    let turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
      method: 'POST',
      body: { text: built.prompt },
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (!turnRes.ok && turnRes.status === 409) {
      // Session is currently running a turn: coalesce/replace stale AgentMesh queue items so CodexWeb /queue NEVER piles up >1 stale AM wakeup!
      queuedDuringRun = true;
      const pruned = await pruneStaleAgentMeshCodexQueue(client, sid).catch(() => ({ before: 0, removed: 0 }));
      queuePrunedCount = pruned.removed;
      const coalescedNote = `[已合并去重：当前会话运行中${pruned.removed > 0 ? `，已自动清理 ${pruned.removed} 条早期 AgentMesh 排队消息` : ''}，仅保留本条最新主控/A2A 指令；若你在当前 Turn 内已通过 tuning_status 读过并执行此答复，请勿重复重跑旧步骤]`;
      turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/queue`, {
        method: 'POST',
        body: { text: `${coalescedNote}\n\n${built.prompt}` },
        timeoutMs: 12000,
      }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    }
    if (turnRes.ok) {
      turnStarted = true;
    } else {
      turnWarn = String(turnRes.json?.error?.message || turnRes.json?.error?.code || turnRes.error || `HTTP ${turnRes.status}`);
      console.warn(`[tuning-worker] Codex /turns failed for ${sid}: ${turnWarn}`);
    }
  }
  return {
    ok: true,
    session_id: sid,
    session_url: `${pubOrigin}/s/${encodeURIComponent(sid)}`,
    model_turn_executed: turnStarted,
    ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
    ...(deliveredWarningIds.length ? { delivered_warning_ids: deliveredWarningIds } : {}),
    ...(queuedDuringRun ? { queued_during_run: true, queue_pruned: queuePrunedCount } : {}),
    live_running: turnStarted,
    summary: turnStarted
      ? (queuedDuringRun
        ? `Codex 会话 ${sid} 运行中，已单槽合并入队最新指令${queuePrunedCount > 0 ? `（清理 ${queuePrunedCount} 条过期排队）` : ''}`
        : `已通过 Codex 会话 ${sid} 下发并启动执行`)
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
  if (dispatch.action === 'handoff_resume') sid = null;

  if (isStop) {
    if (sid) {
      await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/cancel`, {
        method: 'POST',
        headers: agyHeaders,
        body: {},
        timeoutMs: 8000,
      }).catch(() => {});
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
  const agyTitle = `[${agyTag}] ${payload.branch_title || payload.branch_key}`;
  const agyAttnText = (payload.extra?.oversight_mode
    ? `AM·监管·T${payload.task_number ?? '?'}`
    : `AM·T${payload.task_number ?? '?'}·${payload.branch_key}`
  ).slice(0, 24);
  let configOptions = [];
  let alreadyRunning = false;
  if (!sid && dispatch.action === 'spawn_session') {
    const listRes = await client.req('/integrations/agy/api/sessions', { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
    if (listRes.ok && Array.isArray(listRes.json?.sessions)) {
      const existing = listRes.json.sessions.find(s => !s.web?.archived
        && !siblingSids.has(String(s.sessionId || ''))
        && (s.web?.attentionLabel?.text === agyAttnText || s.title === agyTitle));
      if (existing?.sessionId) {
        sid = String(existing.sessionId);
        alreadyRunning = Boolean(existing.running);
      }
    }
  }

  if (!sid) {
    const title = agyTitle;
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
    if (Array.isArray(createdSess?.configOptions)) configOptions = createdSess.configOptions;
  } else {
    const viewRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, {
      method: 'GET',
      timeoutMs: 5000,
    }).catch(() => ({ ok: false, json: null }));
    if (viewRes.ok && Array.isArray(viewRes.json?.configOptions)) {
      configOptions = viewRes.json.configOptions;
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

  const rawPrompt = dispatch.action === 'handoff_resume'
    ? String(payload.extra?.handoff_prompt || payload.brief || '')
    : String(
        payload.extra?.dsh_prompt
        || payload.extra?.prompt
        || (dispatch.action === 'wakeup_branch' ? (payload.extra?.question || payload.extra?.answer || '') : '')
        || (dispatch.action === 'spawn_session' ? payload.brief || '' : ''),
      );
  const skipDuplicateSpawn = dispatch.action === 'spawn_session' && alreadyRunning;
  let turnStarted = alreadyRunning;
  let deliveredWarningIds = [];
  if (!skipDuplicateSpawn && rawPrompt.trim() && !(dispatch.action === 'handoff_resume' && payload.extra?.auto_resume === false)) {
    const built = buildEffectivePrompt(payload, rawPrompt.trim());
    deliveredWarningIds = built.deliveredWarningIds || [];
    const promptBody = {
      prompt: built.prompt,
      ...(dispatch.action !== 'spawn_session' ? { enqueue: true } : {}),
      ...(payload.extra?.steer_now === true ? { steer: true } : {}),
    };
    const promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      headers: agyHeaders,
      body: promptBody,
      timeoutMs: 15000,
    }).catch(e => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (promptRes.ok) {
      turnStarted = true;
    } else {
      console.warn(`[tuning-worker] AGY /prompt failed for ${sid}: ${promptRes.json?.error || promptRes.error || promptRes.status}`);
    }
  }
  return {
    ok: true,
    session_id: sid,
    session_url: `${pubOrigin}/agy/s/${encodeURIComponent(sid)}`,
    model_turn_executed: turnStarted,
    ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
    ...(deliveredWarningIds.length ? { delivered_warning_ids: deliveredWarningIds } : {}),
    live_running: turnStarted,
    summary: turnStarted ? `已通过 AGY 会话 ${sid} 下发并启动执行` : `已绑定 AGY 会话 ${sid}（待命）`,
  };
}

async function claimNextNativeDispatch() {
  return transaction(async cx => {
    await cx.query(
      `UPDATE tuning_dispatches d
       SET status='superseded', updated_at=now()
       FROM tuning_branches b
       JOIN tuning_workflows w ON w.id = b.workflow_id
       WHERE d.workflow_id=b.workflow_id AND d.branch_key=b.branch_key
         AND d.status='pending'
         AND d.target_agent_id <> 'managed-default'
         AND (
           d.epoch < b.epoch
           OR b.status='completed'
           OR (
             d.action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')
             AND (
               w.status IN ('paused', 'completed')
               OR (w.status = 'waiting_review' AND d.action IN ('dsh_turn', 'handoff_resume', 'resume_branch'))
               OR b.status IN ('paused', 'paused_guardrail', 'quarantined', 'cancelled', 'queued')
               OR (b.track = 'track_formal' AND b.design_ready = false)
               OR COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = true
               OR COALESCE(d.objective_version, (d.payload_json->>'objective_version')::int, w.objective_version) < w.objective_version
             )
           )
         )`,
    );
    const row = await one(
      `UPDATE tuning_dispatches
       SET status='claimed',
           claimed_by='agentmesh-native-worker',
           result_json=jsonb_set(COALESCE(result_json, '{}'::jsonb), '{worker_attempts}', to_jsonb(COALESCE((result_json->>'worker_attempts')::int, 0) + 1), true),
           updated_at=now()
        WHERE id = (
          SELECT id FROM tuning_dispatches
          WHERE target_agent_id <> 'managed-default'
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
          ORDER BY created_at ASC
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
      ...ackBody,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTransient = Boolean(err?.transientGateway) || isTransientGatewayError(msg);
    const attempts = Number(dispatch.result_json?.worker_attempts || 1);
    const isStopAct = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(dispatch.action);
    console.error(`[tuning-worker] dispatch ${dispatch.id} (${dispatch.branch_key}/${dispatch.action}) failed (attempt ${attempts}, transient=${isTransient}):`, msg);
    if (isTransient && !isStopAct && attempts < 3) {
      // Transient CodexWeb auth/network blip: re-queue cleanly with short backoff instead of failing/quarantining!
      const retryAfter = new Date(Date.now() + attempts * 8000).toISOString();
      await transaction(async cx => {
        await cx.query(
          `UPDATE tuning_dispatches
           SET status='pending',
               result_json=COALESCE(result_json, '{}'::jsonb) || $2::jsonb,
               updated_at=now()
           WHERE id=$1 AND status='claimed'`,
          [dispatch.id, JSON.stringify({ retry_after: retryAfter, last_transient_error: msg.slice(0, 300) })],
        );
      }).catch(() => {});
      return true;
    }
    await runnerAckDispatch(actor, dispatch.id, {
      ok: false,
      ack_epoch: Number(dispatch.epoch || 1),
      live_running: false,
      transient_gateway_error: isTransient,
      error: msg.slice(0, 480),
      summary: `执行器派发失败：${msg.slice(0, 300)}`,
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
export async function syncLiveAsyncSessionsCycle() {
  await ensureTuningSchema();
  const rows = await many(
    `SELECT b.id, b.workflow_id, b.branch_key, b.title, b.role, b.harness, b.status, b.epoch,
            b.session_id, b.session_url, b.last_summary, b.tokens_used, b.updated_at,
            b.runtime_context_json, b.codexweb_grant_id, b.target_agent_id AS br_agent_id,
            b.target_agent_owner_id AS br_agent_owner_id,
            b.assignee_member_id, b.parent_branch_key, b.scope_contract, b.termination_criteria,
            w.task_id, w.title AS wf_title, w.created_by AS wf_created_by, w.target_agent_id AS wf_agent_id,
            w.objective_version, w.stage, t.number AS task_number
     FROM tuning_branches b
     JOIN tuning_workflows w ON w.id = b.workflow_id
     JOIN tasks t ON t.id = w.task_id
     WHERE w.status = 'running'
       AND b.status IN ('running', 'idle')
       AND b.harness IN ('agy', 'codex')
       AND b.session_id IS NOT NULL
       AND b.session_id <> ''
       AND b.session_id NOT LIKE 'agy_pending_%'
       AND COALESCE(b.target_agent_id, w.target_agent_id, '') <> 'managed-default'
     ORDER BY b.updated_at DESC
     LIMIT 16`,
  );
  let synced = 0;
  for (const b of rows) {
    try {
      let target;
      if (b.codexweb_grant_id) {
        const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [b.codexweb_grant_id]);
        if (!grant) continue;
        target = await resolveAuthorizedCodexWebTarget(grant);
      } else {
        const agentId = b.br_agent_id || b.wf_agent_id;
        if (!agentId) continue;
        target = await resolveCodexWebTarget({ id: b.br_agent_owner_id || b.wf_created_by }, agentId);
      }
      const client = await openCodexWebSession(target);
      if (!client.authenticated) continue;

      const rt = (b.runtime_context_json && typeof b.runtime_context_json === 'object')
        ? { ...b.runtime_context_json }
        : {};
      let isRunning = b.status === 'running';
      let latestAssistant = '';
      let latestFullText = '';
      let tokensDelta = 0;
      let stateObserved = false;

      if (b.harness === 'agy') {
        const view = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(b.session_id)}?slim=1`, {
          method: 'GET',
          timeoutMs: 4000,
        }).catch(() => ({ ok: false, json: null }));
        if (!view.ok || !view.json) continue;
        const snap = view.json;
        stateObserved = true;
        isRunning = Boolean(snap.busy || snap.running);
        const msgs = Array.isArray(snap.messages) ? snap.messages : [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim()) {
            latestFullText = normalizeFullReplyText(m.text, 6000);
            latestAssistant = summarizeLatestText(m.text, 280);
            break;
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
        if (!view.ok || !view.json?.session) continue;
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
        // When a Codex turn finishes, GET /api/sessions/:id sets turn=null; fetch /history to extract the full final agentMessage!
        if (!turnText) {
          const hist = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}/history?limit=25`, {
            method: 'GET',
            timeoutMs: 4000,
          }).catch(() => ({ ok: false, json: null }));
          const entries = Array.isArray(hist.json?.entries) ? hist.json.entries : [];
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
        if (!turnText && typeof sess.lastMessagePreview === 'string' && sess.lastMessagePreview.trim()) {
          turnText = sess.lastMessagePreview;
        }
        if (turnText) {
          latestFullText = normalizeFullReplyText(turnText, 4000);
          latestAssistant = summarizeLatestText(turnText, 280);
        }
        // Fetch authoritative cumulative billed thread tokens from stock CodexWeb `/api/sessions/:id/status`!
        const statusRes = await client.req(`/api/sessions/${encodeURIComponent(b.session_id)}/status`, {
          method: 'GET',
          timeoutMs: 4000,
        }).catch(() => ({ ok: false, json: null }));
        const codexBd = parseCodexStatusTokens(statusRes.ok ? statusRes.json : null, view.json);
        if (codexBd && codexBd.total > 0) {
          const prevCumulative = Math.max(Number(rt.codex_total_tokens_synced || 0), Number(b.tokens_used || 0));
          if (codexBd.total > prevCumulative) {
            tokensDelta = Math.round(codexBd.total - prevCumulative);
          }
          rt.codex_total_tokens_synced = Math.max(prevCumulative, codexBd.total);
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
      const nextStatus = isRunning ? 'running' : 'idle';
      const prefix = b.harness === 'agy'
        ? (isRunning ? 'AGY 执行中：' : 'AGY 最新回复：')
        : (isRunning ? 'Codex 执行中：' : 'Codex 最新回复：');
      const nextSummary = latestAssistant ? `${prefix}${latestAssistant}` : null;
      const nowIso = new Date().toISOString();
      const statusChanged = nextStatus !== b.status;
      const summaryChanged = Boolean(nextSummary && nextSummary !== b.last_summary);
      const fullChanged = Boolean(latestFullText && latestFullText !== String(rt.last_full_reply || ''));
      const finishedActiveTurn = b.role !== 'master' && b.status === 'running' && nextStatus === 'idle';
      const nowMs = Date.now();
      const updatedMs = b.updated_at ? Date.parse(String(b.updated_at)) : nowMs;
      const breakdownAdded = Boolean(rt.token_breakdown && !b.runtime_context_json?.token_breakdown?.source);
      const stalledRunning = b.role !== 'master' && b.status === 'running' && nextStatus === 'running' && !summaryChanged && !fullChanged && tokensDelta <= 0 && (nowMs - updatedMs > 20 * 60 * 1000);
      if (!statusChanged && !summaryChanged && !fullChanged && tokensDelta <= 0 && !breakdownAdded && !stalledRunning) continue;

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

      // Anti-Silent-Stall Watchdog #1: When a worker finishes a real turn (running -> idle), automatically notify lead!
      if (finishedActiveTurn) {
        const digestHash = createHash('sha256').update(`${b.branch_key}:${nextSummary || b.last_summary || ''}:${Number(b.tokens_used || 0) + tokensDelta}`).digest('hex').slice(0, 12);
        if (rt.last_handback_hash !== digestHash) {
          const leadActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [b.wf_created_by]).catch(() => null)
            || { id: b.wf_created_by, name: b.wf_created_by, role: 'member' };
          const handbackPrompt = [
            `[AM·TASK-${b.task_number} · 子任务阶段完成自动回传（防忘汇报）]`,
            `子任务 ${b.branch_key}（${b.title}${b.assignee_member_id ? ` · 同事 @${b.assignee_member_id}` : ''} · ${b.harness.toUpperCase()}）刚刚结束一轮执行并回到待命状态。`,
            `最新回复摘要：${nextSummary || b.last_summary || '（无文字摘要，请用 tuning_status 复核）'}`,
            `累计用量：${Number(b.tokens_used || 0) + tokensDelta} tok${b.termination_criteria ? `｜预设终止条件：${b.termination_criteria}` : ''}`,
            `请主控及时评估进展并决策下一步（严禁主控自己抢活）：继续调用 \`tuning_dispatch_branch\` 派发下一轮 / 调 \`tuning_split_branch\` 并行拆解 / 若已达标或无收益调 \`tuning_terminate_branch\` 剪枝释卡 / 若全目标达成准备交付收尾。`,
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

      // Anti-Silent-Stall Watchdog #2: Prolonged worker stall (>20 min with zero output/token delta while running)
      if (stalledRunning) {
        const lastAlertMs = rt.stall_notified_at ? Date.parse(String(rt.stall_notified_at)) : 0;
        if (!lastAlertMs || (nowMs - lastAlertMs > 30 * 60 * 1000)) {
          const leadActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [b.wf_created_by]).catch(() => null)
            || { id: b.wf_created_by, name: b.wf_created_by, role: 'member' };
          const stallPrompt = [
            `[AM·TASK-${b.task_number} · 子任务长时间静默/疑似停摆预警]`,
            `子任务 ${b.branch_key}（${b.title}${b.assignee_member_id ? ` · @${b.assignee_member_id}` : ''}）已超过 20 分钟无新回复摘要与 Token 变化（可能因容器网络受阻、等待命令或陷入低效循环）。`,
            `请主控调用 \`tuning_status(workflow_id="${b.workflow_id}")\` 核查，并可向 ${b.branch_key} 追问状态、协助代取受限资源、改派其他备选执行器或调用 \`tuning_terminate_branch\` 止损。`,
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
      synced += 1;
    } catch { /* best-effort read-only sync, never breaks dispatch loop */ }
  }

  // Anti-Silent-Stall Watchdog #3: Whole-Workflow Silence Guard (running workflow where lead & all active workers stay idle > 4 min with no open waits/dispatches)
  try {
    const silentWfs = await many(
      `SELECT w.id, w.created_by, t.number AS task_number, lb.id AS lead_id, lb.runtime_context_json AS lead_rt
       FROM tuning_workflows w
       JOIN tasks t ON t.id = w.task_id
       JOIN tuning_branches lb ON lb.workflow_id = w.id AND lb.branch_key = 'lead'
       WHERE w.status = 'running'
         AND lb.status = 'idle'
         AND lb.session_id IS NOT NULL AND lb.session_id <> ''
         AND COALESCE(w.target_agent_id, '') <> 'managed-default'
         AND EXISTS (SELECT 1 FROM tuning_branches wb WHERE wb.workflow_id = w.id AND wb.role <> 'master' AND wb.status = 'idle' AND wb.delegation_status <> 'pending_acceptance')
         AND NOT EXISTS (SELECT 1 FROM tuning_branches rb WHERE rb.workflow_id = w.id AND rb.status IN ('running', 'waiting_answer', 'quarantined'))
         AND NOT EXISTS (SELECT 1 FROM tuning_dispatches d WHERE d.workflow_id = w.id AND d.status IN ('pending', 'claimed'))
         AND NOT EXISTS (SELECT 1 FROM tuning_waits tw WHERE tw.workflow_id = w.id AND tw.status = 'open')
         AND (SELECT MAX(updated_at) FROM tuning_branches ab WHERE ab.workflow_id = w.id) < now() - interval '4 minutes'
       LIMIT 4`,
    );
    const nowMs = Date.now();
    for (const sw of silentWfs) {
      const lrt = (sw.lead_rt && typeof sw.lead_rt === 'object') ? { ...sw.lead_rt } : {};
      const lastPulseMs = lrt.workflow_silence_pulse_at ? Date.parse(String(lrt.workflow_silence_pulse_at)) : 0;
      if (lastPulseMs && nowMs - lastPulseMs < 12 * 60 * 1000) continue;
      const leadActor = await one(`SELECT id, name, role FROM members WHERE id=$1`, [sw.created_by]).catch(() => null)
        || { id: sw.created_by, name: sw.created_by, role: 'member' };
      const pulsePrompt = [
        `[AM·TASK-${sw.task_number} · 全线静默防假死唤醒]`,
        `系统巡检发现当前工作流处于运行中，但主控与全部活跃子任务均已待命静默超过 4 分钟（且无未决提问或待执行派单）。`,
        `请主控立即调用 \`tuning_status(workflow_id="${sw.id}")\` 汇总各分支最新成果：若仍有未完成的子目标，请立即通过 \`tuning_dispatch_branch\` 或 \`tuning_split_branch\` 推进；若目标已达成，请及时收束进入交付收尾与验收，防止任务无故空置。`,
      ].join('\n');
      await dispatchBranchFromMcp({ ...leadActor, source: 'worker' }, sw.id, {
        branch_key: 'lead',
        run_label: '防假死巡检唤醒主控',
        prompt: pulsePrompt,
      }).then(async () => {
        lrt.workflow_silence_pulse_at = new Date().toISOString();
        await one(`UPDATE tuning_branches SET runtime_context_json=$2 WHERE id=$1 RETURNING id`, [sw.lead_id, JSON.stringify(lrt)]).catch(() => {});
      }).catch(() => {});
    }
  } catch { /* best-effort silence guard */ }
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
      `SELECT o.id, o.workflow_id, o.harness, o.session_id, o.codexweb_grant_id, o.auto_state_json
       FROM tuning_overseers o
       JOIN tuning_workflows w ON w.id = o.workflow_id
       WHERE w.status = 'running'
         AND o.status = 'active'
         AND o.session_id IS NOT NULL AND o.session_id <> ''
         AND o.codexweb_grant_id IS NOT NULL
       LIMIT 8`,
    );
    const nowOvMs = Date.now();
    for (const ov of activeOverseers) {
      try {
        const autoSt = (ov.auto_state_json && typeof ov.auto_state_json === 'object') ? { ...ov.auto_state_json } : {};
        const lastOvSyncMs = autoSt.live_tokens_synced_at ? Date.parse(String(autoSt.live_tokens_synced_at)) : 0;
        if (lastOvSyncMs && nowOvMs - lastOvSyncMs < 25_000) continue;
        const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id]);
        if (!grant) continue;
        const target = await resolveAuthorizedCodexWebTarget(grant);
        const client = await openCodexWebSession(target);
        if (!client.authenticated) continue;
        let bd = null;
        if (ov.harness === 'dsh') {
          const dshRpc = await createDshProxyCaller(client);
          const proj = await dshRpc('session/projections', { request: { sessionId: ov.session_id } }, 6000).catch(() => null);
          bd = parseDshTokenBreakdown(proj?.values?.tokenUsage);
        } else if (ov.harness === 'codex') {
          const stRes = await client.req(`/api/sessions/${encodeURIComponent(ov.session_id)}/status`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
          bd = parseCodexStatusTokens(stRes.ok ? stRes.json : null, null);
        } else if (ov.harness === 'agy') {
          bd = await readAgyTranscriptTokens(ov.session_id);
        }
        autoSt.live_tokens_synced_at = new Date().toISOString();
        if (bd && bd.total > 0) {
          autoSt.live_tokens_used = Math.max(Number(autoSt.live_tokens_used || 0), bd.total);
          autoSt.token_breakdown = bd;
          await one(`UPDATE tuning_overseers SET auto_state_json=$2 WHERE id=$1 RETURNING id`, [ov.id, JSON.stringify(autoSt)]);
        } else {
          await one(`UPDATE tuning_overseers SET auto_state_json=$2 WHERE id=$1 RETURNING id`, [ov.id, JSON.stringify(autoSt)]);
        }
      } catch { /* best-effort overseer token sync */ }
    }
  } catch { /* best-effort token reconciliation */ }

  return synced;
}

export {
  AM_CODEX_QUEUE_MARKER_RE,
  buildEffectivePrompt,
  executeCodexDispatch,
  parseCodexStatusTokens,
  parseDshTokenBreakdown,
  pruneStaleAgentMeshCodexQueue,
  readAgyTranscriptTokens,
  sumDshTokens,
};
