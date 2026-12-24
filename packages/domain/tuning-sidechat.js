import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { many, one, transaction } from '../database/index.js';
import { ensure } from './errors.js';
import {
  openCodexWebSession,
  resolveAuthorizedCodexWebTarget,
  resolveCodexWebTarget,
} from './codexweb-adapter.js';
import {
  buildSingleFileMultipart,
  cleanupStagedFiles,
  loadStagedAttachmentsForActor,
} from './tuning-attachments.js';

const AGY_HEADERS = { 'x-codexweb-agy': '1' };
const AGY_NATIVE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const AGY_MAX_NATIVE_IMAGES = 4;
const AGY_MAX_NATIVE_IMAGES_BYTES = 16 * 1024 * 1024;

function isRealCodexSessionId(sid) {
  return typeof sid === 'string' && sid.startsWith('ses_') && sid.length >= 6;
}

function isRealAgySessionId(sid) {
  return typeof sid === 'string' && sid.length >= 4 && !sid.startsWith('agy_pending_') && !sid.startsWith('ses_') && !sid.startsWith('dsh_');
}

function extractCodexEntryAttachments(inner) {
  const names = [];
  const pushName = (val) => {
    const s = String(val || '').trim();
    if (!s) return;
    const base = s.split('/').pop() || s;
    if (base && !names.includes(base)) names.push(base);
  };
  if (Array.isArray(inner?.attachments)) {
    for (const a of inner.attachments) pushName(typeof a === 'string' ? a : (a?.name || a?.path));
  }
  if (Array.isArray(inner?.content)) {
    for (const c of inner.content) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'localImage' || c.type === 'local_image' || c.type === 'image') {
        pushName(c.path || c.name || '图片');
      } else if (c.type === 'mention' && c.path) {
        pushName(c.path);
      }
    }
  }
  return names;
}

function extractCodexEntryText(entry) {
  const inner = entry?.data?.item && typeof entry.data.item === 'object' ? entry.data.item : entry?.data;
  const kind = String(entry?.kind || inner?.type || '').toLowerCase();
  if (kind === 'usermessage' || kind === 'user_message') {
    const raw = typeof inner?.text === 'string'
      ? inner.text
      : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
    const attachments = extractCodexEntryAttachments(inner);
    if (!raw.trim() && !attachments.length) return null;
    return {
      role: 'user',
      text: raw.trim(),
      ...(attachments.length ? { attachments } : {}),
      ts: entry?.ts || entry?.createdAt || null,
      id: String(entry?.id || inner?.id || ''),
    };
  }
  if (kind === 'agentmessage' || kind === 'assistantmessage' || kind === 'message') {
    const raw = typeof inner?.text === 'string'
      ? inner.text
      : (Array.isArray(inner?.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
    return raw.trim() ? { role: 'assistant', text: raw.trim(), ts: entry?.ts || entry?.createdAt || null, id: String(entry?.id || inner?.id || '') } : null;
  }
  return null;
}

function extractCodexLiveTurn(turn) {
  if (!turn) return { running: false, text: '', activity: '' };
  const running = Boolean(turn.running);
  let text = typeof turn.assistantText === 'string' ? turn.assistantText.trim() : '';
  let activity = '';
  const items = Array.isArray(turn.items) ? turn.items : [];
  if (!text && items.length) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const inner = items[i]?.item && typeof items[i].item === 'object' ? items[i].item : items[i];
      const t = String(inner?.type || '').toLowerCase();
      if (t === 'agentmessage' || t === 'assistantmessage' || t === 'message') {
        const txt = typeof inner.text === 'string'
          ? inner.text
          : (Array.isArray(inner.content) ? inner.content.map(c => c?.text || '').filter(Boolean).join('\n') : '');
        if (txt.trim()) { text = txt.trim(); break; }
      }
    }
  }
  if (running && items.length) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const inner = items[i]?.item && typeof items[i].item === 'object' ? items[i].item : items[i];
      const t = String(inner?.type || '').toLowerCase();
      if (t === 'mcptoolcall' || t === 'commandexecution' || t === 'toolcall') {
        activity = `正在查阅上下文：${inner.tool || inner.command || inner.name || t}`;
        break;
      }
    }
  }
  return { running, text, activity };
}

function extractAgyMessages(snap, baselineCount = 0) {
  const all = Array.isArray(snap?.messages) ? snap.messages : [];
  const start = Math.max(0, Math.min(all.length, Number(baselineCount || 0)));
  const out = [];
  let activity = '';
  for (let i = start; i < all.length; i += 1) {
    const m = all[i];
    if (!m) continue;
    if (m.role === 'user' && ((typeof m.text === 'string' && m.text.trim()) || (Array.isArray(m.images) && m.images.length))) {
      const imgCount = Array.isArray(m.images) ? m.images.length : 0;
      const attachments = imgCount ? Array.from({ length: imgCount }, (_, k) => `图片 #${k + 1}`) : [];
      out.push({
        id: String(m.id || `u-${i}`),
        role: 'user',
        text: typeof m.text === 'string' ? m.text.trim() : '',
        ...(attachments.length ? { attachments } : {}),
        ts: m.timestamp || null,
      });
    } else if (m.role === 'assistant' && typeof m.text === 'string' && m.text.trim()) {
      const prev = out[out.length - 1];
      if (prev && prev.role === 'assistant') {
        prev.text = `${prev.text}\n\n${m.text.trim()}`;
      } else {
        out.push({ id: String(m.id || `a-${i}`), role: 'assistant', text: m.text.trim(), ts: m.timestamp || null });
      }
    } else if (m.role === 'tool' && m.tool?.title) {
      activity = `正在查看：${m.tool.title}`;
    } else if (m.role === 'thinking') {
      activity = '正在思考整理进展…';
    }
  }
  return { messages: out, totalRaw: all.length, activity };
}

async function resolveBranchAndTarget(actor, workflowId, branchKey, requireWorkflowAccess) {
  return transaction(async cx => {
    const wf = await requireWorkflowAccess(cx, actor, workflowId, { write: false });
    const branch = await one(
      `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`,
      [workflowId, branchKey],
      cx,
    );
    ensure(branch, 'NOT_FOUND', `未找到分支 ${branchKey}`, 404);
    const grant = branch.codexweb_grant_id
      ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [branch.codexweb_grant_id], cx)
      : null;
    // Strictly enforce side-chat send permission computed by resolveWorkflowPermission:
    // Lead, admins, delegated subtask members/backup pool, and members explicitly granted "side_chat" can send;
    // read-only members and pure overseers without side_chat grant can read history & preview files but CANNOT send.
    const canSend = Boolean(wf._permissions?.can_side_chat);
    return { workflow: wf, branch, grant, canSend };
  });
}

async function openBranchCodexWebClient(workflow, branch, grant) {
  const target = grant
    ? await resolveAuthorizedCodexWebTarget(grant)
    : await resolveCodexWebTarget(
        { id: branch.target_agent_owner_id || workflow.created_by },
        branch.target_agent_id || workflow.target_agent_id || 'managed-default',
      );
  const client = await openCodexWebSession(target);
  return { target, client };
}

async function saveBranchSideChatState(branchId, updater) {
  return transaction(async cx => {
    const cur = await one(`SELECT id, runtime_context_json FROM tuning_branches WHERE id=$1 FOR UPDATE`, [branchId], cx);
    if (!cur) return null;
    const rt = cur.runtime_context_json && typeof cur.runtime_context_json === 'object' ? { ...cur.runtime_context_json } : {};
    rt.am_side_chat = updater(rt.am_side_chat && typeof rt.am_side_chat === 'object' ? rt.am_side_chat : {});
    await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [branchId, JSON.stringify(rt)]);
    return rt.am_side_chat;
  });
}

async function readCodexSideChatTranscript(client, sideChatId, baselineCount = 0) {
  const [viewRes, histRes] = await Promise.all([
    client.req(`/api/sessions/${encodeURIComponent(sideChatId)}`, { method: 'GET', timeoutMs: 8000 }).catch(() => ({ ok: false, json: null })),
    client.req(`/api/sessions/${encodeURIComponent(sideChatId)}/history?limit=150`, { method: 'GET', timeoutMs: 8000 }).catch(() => ({ ok: false, json: null })),
  ]);
  if (!viewRes.ok && !histRes.ok) {
    return { ok: false, running: false, messages: [], activity: '', totalCount: 0 };
  }
  const sess = viewRes.json?.session || null;
  const live = extractCodexLiveTurn(viewRes.json?.turn || null);
  const entries = Array.isArray(histRes.json?.entries) ? histRes.json.entries : [];
  const allParsed = entries.map(extractCodexEntryText).filter(Boolean);
  const start = Math.max(0, Math.min(allParsed.length, Number(baselineCount || 0)));
  const messages = allParsed.slice(start);
  const running = Boolean(sess?.running || live.running);
  if (live.text) {
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant' || last.text !== live.text) {
      messages.push({ id: `live-${Date.now()}`, role: 'assistant', text: live.text, streaming: running, ts: new Date().toISOString() });
    } else if (running) {
      last.streaming = true;
    }
  }
  return {
    ok: true,
    running,
    messages,
    activity: live.activity,
    totalCount: allParsed.length,
    title: sess?.title || '',
  };
}

export async function getBranchSideChatState(actor, workflowId, branchKey, { sideChatId = '' } = {}, requireWorkflowAccess) {
  const { workflow, branch, grant, canSend } = await resolveBranchAndTarget(actor, workflowId, branchKey, requireWorkflowAccess);
  const harness = String(branch.harness || 'dsh').toLowerCase();
  const parentSid = String(branch.session_id || '').trim();
  const agentName = branch.target_agent_name || workflow.target_agent_name || 'CodexWeb';
  const isColleague = Boolean(branch.delegation_status === 'accepted' && branch.assignee_member_id && String(branch.assignee_member_id) !== String(workflow.created_by));
  const baseMeta = {
    workflow_id: workflow.id,
    branch_key: branch.branch_key,
    harness,
    parent_session_id: parentSid || null,
    agent_name: agentName,
    is_colleague_delegated: isColleague,
    assignee_member_id: branch.assignee_member_id || null,
    can_send: canSend,
  };

  if (harness !== 'codex' && harness !== 'agy') {
    return {
      ...baseMeta,
      supported: false,
      available: false,
      reason: `当前分支使用 ${harness.toUpperCase()} 引擎，暂不支持原生侧边聊天（仅 Codex 与 AGY 支持不打断主会话的侧边聊天）。如需随时侧聊问进展，建议将该分支切至 Codex 或 AGY。`,
      side_chat_id: null,
      side_chats: [],
      running: false,
      messages: [],
    };
  }

  const hasValidParent = harness === 'codex' ? isRealCodexSessionId(parentSid) : isRealAgySessionId(parentSid);
  if (!hasValidParent) {
    return {
      ...baseMeta,
      supported: true,
      available: false,
      reason: '该分支尚未建立运行中的 CodexWeb 主会话，等待主会话启动绑定后即可发起不打断主会话的侧边问进展。',
      side_chat_id: null,
      side_chats: [],
      running: false,
      messages: [],
    };
  }

  const rt = branch.runtime_context_json && typeof branch.runtime_context_json === 'object' ? branch.runtime_context_json : {};
  const saved = rt.am_side_chat && typeof rt.am_side_chat === 'object' ? rt.am_side_chat : null;
  const savedMatchesParent = Boolean(saved && saved.parent_session_id === parentSid && saved.harness === harness);
  const savedChats = savedMatchesParent && Array.isArray(saved.chats) ? saved.chats : [];
  const requestedId = String(sideChatId || '').trim();
  const activeSideId = requestedId || (savedMatchesParent ? String(saved.active_id || '') : '');

  let target;
  let client;
  try {
    ({ target, client } = await openBranchCodexWebClient(workflow, branch, grant));
  } catch (err) {
    return {
      ...baseMeta,
      supported: true,
      available: false,
      reason: `暂无法连接到目标 CodexWeb (${agentName})：${err instanceof Error ? err.message : String(err)}`,
      side_chat_id: activeSideId || null,
      side_chats: savedChats,
      running: false,
      messages: [],
    };
  }

  if (!client.authenticated) {
    return {
      ...baseMeta,
      supported: true,
      available: false,
      transient_error: true,
      reason: `无法通过已授权通道认证到 ${target.name}，请检查该 CodexWeb 实例在线状态与密钥。`,
      side_chat_id: activeSideId || null,
      side_chats: savedChats,
      running: false,
      messages: [],
    };
  }

  if (harness === 'codex') {
    const listRes = await client.req(`/api/sessions/${encodeURIComponent(parentSid)}/side-chats`, {
      method: 'GET',
      timeoutMs: 8000,
    }).catch(() => ({ ok: false, json: null }));
    const remoteChats = Array.isArray(listRes.json?.sessions)
      ? listRes.json.sessions.map(s => ({
          id: String(s.id),
          title: String(s.title || '侧边问进展'),
          running: Boolean(s.running),
          created_at: s.createdAt ? new Date(s.createdAt).toISOString() : null,
        }))
      : [];
    const chosenId = activeSideId && (remoteChats.some(c => c.id === activeSideId) || savedChats.some(c => c.id === activeSideId))
      ? activeSideId
      : (remoteChats[0]?.id || '');
    if (!chosenId) {
      return {
        ...baseMeta,
        agent_name: target.name || agentName,
        supported: true,
        available: true,
        side_chat_id: null,
        side_chats: remoteChats,
        running: false,
        messages: [],
        activity: '',
      };
    }
    const chatRec = savedChats.find(c => c.id === chosenId);
    const baseline = Number(chatRec?.baseline_count ?? 0);
    const transcript = await readCodexSideChatTranscript(client, chosenId, baseline);
    return {
      ...baseMeta,
      agent_name: target.name || agentName,
      supported: true,
      available: true,
      side_chat_id: chosenId,
      side_chats: remoteChats.length ? remoteChats : savedChats,
      running: transcript.running,
      messages: transcript.messages,
      activity: transcript.activity,
    };
  }

  // AGY harness
  const listRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(parentSid)}/side-chats`, {
    method: 'GET',
    headers: AGY_HEADERS,
    timeoutMs: 8000,
  }).catch(() => ({ ok: false, json: null }));
  const rawRemote = Array.isArray(listRes.json?.sessions) ? listRes.json.sessions : (Array.isArray(listRes.json) ? listRes.json : []);
  const remoteChats = rawRemote
    .map(s => ({
      id: String(s.sessionId || s.id || ''),
      title: String(s.web?.title || s.title || '侧边问进展'),
      running: Boolean(s.running || s.busy),
      created_at: s.updatedAt || null,
    }))
    .filter(c => c.id);
  const mergedChats = remoteChats.length ? remoteChats : savedChats;
  const chosenId = activeSideId && mergedChats.some(c => c.id === activeSideId)
    ? activeSideId
    : (activeSideId || mergedChats[0]?.id || '');

  if (!chosenId) {
    return {
      ...baseMeta,
      agent_name: target.name || agentName,
      supported: true,
      available: true,
      side_chat_id: null,
      side_chats: mergedChats,
      running: false,
      messages: [],
      activity: '',
    };
  }

  const snapRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(chosenId)}?slim=1`, {
    method: 'GET',
    headers: AGY_HEADERS,
    timeoutMs: 8000,
  }).catch(() => ({ ok: false, json: null }));
  const chatRec = savedChats.find(c => c.id === chosenId);
  const baseline = Number(chatRec?.baseline_count ?? 0);
  if (!snapRes.ok || !snapRes.json) {
    return {
      ...baseMeta,
      agent_name: target.name || agentName,
      supported: true,
      available: true,
      side_chat_id: chosenId,
      side_chats: mergedChats,
      running: false,
      messages: [],
      activity: '',
    };
  }
  const snap = snapRes.json;
  const parsed = extractAgyMessages(snap, baseline);
  return {
    ...baseMeta,
    agent_name: target.name || agentName,
    supported: true,
    available: true,
    side_chat_id: chosenId,
    side_chats: mergedChats,
    running: Boolean(snap.busy || snap.running),
    messages: parsed.messages,
    activity: parsed.activity,
  };
}

async function uploadFilesToCodexWebDir(client, destDir, files, { sessionId = '' } = {}) {
  const uploadedPaths = [];
  const baseDir = String(destDir || '').replace(/^\/+|\/+$/g, '');
  const qs = new URLSearchParams();
  if (baseDir) qs.set('path', baseDir);
  if (sessionId) qs.set('session', sessionId);
  qs.set('overwrite', '1');
  for (const f of files) {
    const mp = buildSingleFileMultipart(f.filename, f.mime, f.buffer);
    const up = await client.rawReq(`/api/files/upload?${qs.toString()}`, {
      method: 'POST',
      headers: { 'content-type': mp.contentType },
      rawBody: mp.body,
      timeoutMs: 30000,
    });
    ensure(
      up.ok,
      'SIDE_CHAT_UPLOAD_FAILED',
      up.json?.error?.message || `向 CodexWeb 上传侧聊附件「${f.filename}」失败 (HTTP ${up.status || 0})`,
      502,
    );
    const first = Array.isArray(up.json?.files) ? up.json.files[0] : null;
    const savedPath = String(first?.path || (baseDir ? `${baseDir}/${f.filename}` : f.filename));
    uploadedPaths.push(savedPath);
  }
  return uploadedPaths;
}

export async function sendBranchSideChatMessage(actor, workflowId, branchKey, {
  message = '',
  sideChatId = '',
  newChat = false,
  attachments = [],
} = {}, requireWorkflowAccess) {
  const rawMsg = String(message || '').trim();
  const stagedFiles = Array.isArray(attachments) && attachments.length
    ? await loadStagedAttachmentsForActor(actor, attachments)
    : [];
  ensure(
    (rawMsg.length >= 1 && rawMsg.length <= 16000) || (rawMsg.length === 0 && stagedFiles.length > 0),
    'INVALID_INPUT',
    '请输入要询问的内容（1～16000 字）或添加附件后再发送',
    400,
  );
  const cleanMsg = rawMsg || (stagedFiles.length === 1 ? `请查看附件：${stagedFiles[0].filename}` : `请查看这 ${stagedFiles.length} 份附件`);
  const attachmentNames = stagedFiles.map(f => f.filename);
  const cleanupPaths = stagedFiles.flatMap(f => f.cleanup_paths || []);

  const { workflow, branch, grant, canSend } = await resolveBranchAndTarget(actor, workflowId, branchKey, requireWorkflowAccess);
  ensure(canSend, 'FORBIDDEN', '当前只读访客身份暂不可发起侧边问进展', 403);

  const harness = String(branch.harness || 'dsh').toLowerCase();
  ensure(harness === 'codex' || harness === 'agy', 'UNSUPPORTED_HARNESS', `当前分支引擎 ${harness.toUpperCase()} 暂不支持原生侧边聊天（仅 Codex 与 AGY 支持）`, 400);

  const parentSid = String(branch.session_id || '').trim();
  const hasValidParent = harness === 'codex' ? isRealCodexSessionId(parentSid) : isRealAgySessionId(parentSid);
  ensure(hasValidParent, 'SESSION_NOT_READY', '该分支尚未绑定运行中的 CodexWeb 主会话，暂无法发起侧边聊天', 409);

  const { target, client } = await openBranchCodexWebClient(workflow, branch, grant);
  ensure(client.authenticated, 'CODEXWEB_UNREACHABLE', `无法通过授权通道连接到目标 CodexWeb (${target.name})`, 502);

  const rt = branch.runtime_context_json && typeof branch.runtime_context_json === 'object' ? branch.runtime_context_json : {};
  const saved = rt.am_side_chat && typeof rt.am_side_chat === 'object' ? rt.am_side_chat : {};
  const savedMatchesParent = saved.parent_session_id === parentSid && saved.harness === harness;
  const savedChats = savedMatchesParent && Array.isArray(saved.chats) ? saved.chats : [];
  const sessionProjectPath = String(rt.session_project_path || branch.project_path || '').replace(/^\/+|\/+$/g, '');

  let activeId = newChat ? '' : (String(sideChatId || '').trim() || (savedMatchesParent ? String(saved.active_id || '') : ''));

  if (harness === 'codex') {
    let baselineCount = Number(savedChats.find(c => c.id === activeId)?.baseline_count ?? 0);
    if (!activeId) {
      let createRes = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        createRes = await client.req(`/api/sessions/${encodeURIComponent(parentSid)}/side-chat`, {
          method: 'POST',
          body: { newChatId: randomUUID() },
          timeoutMs: 15000,
        });
        if (createRes.ok && createRes.json?.session?.id) break;
        if (createRes.status === 409 && attempt < 3) {
          await new Promise(r => setTimeout(r, 1200));
          continue;
        }
        break;
      }
      ensure(createRes?.ok && createRes.json?.session?.id, 'SIDE_CHAT_CREATE_FAILED',
        createRes?.json?.error?.message || `在 ${target.name} 创建 Codex 侧边聊天失败 (HTTP ${createRes?.status || 0})`, 502);
      activeId = String(createRes.json.session.id);

      // Capture inherited parent history length so UI shows ONLY the side-chat Q&A!
      const preHist = await client.req(`/api/sessions/${encodeURIComponent(activeId)}/history?limit=150`, {
        method: 'GET',
        timeoutMs: 6000,
      }).catch(() => ({ ok: false, json: null }));
      const preEntries = Array.isArray(preHist.json?.entries) ? preHist.json.entries : [];
      baselineCount = preEntries.map(extractCodexEntryText).filter(Boolean).length;

      await saveBranchSideChatState(branch.id, prev => {
        const list = prev.parent_session_id === parentSid && Array.isArray(prev.chats) ? prev.chats : [];
        const entry = {
          id: activeId,
          title: cleanMsg.slice(0, 36),
          baseline_count: baselineCount,
          created_at: new Date().toISOString(),
        };
        return {
          parent_session_id: parentSid,
          harness,
          active_id: activeId,
          chats: [entry, ...list.filter(c => c.id !== activeId)].slice(0, 12),
        };
      });
    }

    let uploadedPaths = [];
    if (stagedFiles.length > 0) {
      // Resolve side-chat workspacePath (matches CodexWeb native sideChatDraft.ts: [workspacePath, 'uploads', '.side-chats', id])
      const sessView = await client.req(`/api/sessions/${encodeURIComponent(activeId)}`, { method: 'GET', timeoutMs: 6000 }).catch(() => ({ ok: false, json: null }));
      const wsPath = String(sessView.json?.session?.workspacePath ?? sessionProjectPath ?? '').replace(/^\/+|\/+$/g, '');
      const uploadDir = [wsPath, 'uploads', '.side-chats', activeId].filter(Boolean).join('/');
      uploadedPaths = await uploadFilesToCodexWebDir(client, uploadDir, stagedFiles, { sessionId: activeId });
    }

    const turnBody = uploadedPaths.length > 0
      ? { text: cleanMsg, attachments: uploadedPaths }
      : { text: cleanMsg };

    let turnRes = await client.req(`/api/sessions/${encodeURIComponent(activeId)}/turns`, {
      method: 'POST',
      body: turnBody,
      timeoutMs: 15000,
    });
    if (!turnRes.ok && turnRes.status === 409) {
      // Side chat itself is still streaming a previous reply -> try queue/steer on the SIDE chat only (NEVER main!)
      turnRes = await client.req(`/api/sessions/${encodeURIComponent(activeId)}/queue`, {
        method: 'POST',
        body: turnBody,
        timeoutMs: 12000,
      });
      if (!turnRes.ok) {
        turnRes = await client.req(`/api/sessions/${encodeURIComponent(activeId)}/steer`, {
          method: 'POST',
          body: turnBody,
          timeoutMs: 12000,
        });
      }
    }
    ensure(turnRes.ok, 'SIDE_CHAT_SEND_FAILED',
      turnRes.json?.error?.message || `侧边聊天发送失败 (HTTP ${turnRes.status || 0})`, 502);

    if (cleanupPaths.length) void cleanupStagedFiles(cleanupPaths).catch(() => {});

    const transcript = await readCodexSideChatTranscript(client, activeId, baselineCount);
    const msgs = [...transcript.messages];
    if (!msgs.some(m => m.role === 'user' && m.text === cleanMsg)) {
      msgs.push({
        id: `opt-${Date.now()}`,
        role: 'user',
        text: cleanMsg,
        ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
        ts: new Date().toISOString(),
      });
    }
    return {
      ok: true,
      supported: true,
      available: true,
      harness,
      parent_session_id: parentSid,
      side_chat_id: activeId,
      agent_name: target.name,
      running: true,
      uploaded_attachments: uploadedPaths,
      messages: msgs,
      activity: transcript.activity || '侧边会话正在回复…',
    };
  }

  // AGY harness
  const agyImages = [];
  const agyWorkspaceFiles = [];
  let agyImageBytes = 0;
  for (const f of stagedFiles) {
    if (
      AGY_NATIVE_IMAGE_MIMES.has(f.mime.toLowerCase())
      && agyImages.length < AGY_MAX_NATIVE_IMAGES
      && agyImageBytes + f.bytes <= AGY_MAX_NATIVE_IMAGES_BYTES
    ) {
      agyImages.push({ mimeType: f.mime, data: f.buffer.toString('base64') });
      agyImageBytes += f.bytes;
    } else {
      agyWorkspaceFiles.push(f);
    }
  }
  let agyUploadedPaths = [];
  if (agyWorkspaceFiles.length > 0) {
    const uploadDir = [sessionProjectPath, 'uploads'].filter(Boolean).join('/');
    agyUploadedPaths = await uploadFilesToCodexWebDir(client, uploadDir, agyWorkspaceFiles);
  }
  const agyPromptText = agyUploadedPaths.length > 0
    ? [cleanMsg, agyUploadedPaths.map(p => `@${p}`).join('\n')].filter(Boolean).join('\n\n')
    : cleanMsg;

  let baselineCount = Number(savedChats.find(c => c.id === activeId)?.baseline_count ?? 0);
  let snap = null;
  if (!activeId) {
    // Ensure parent AGY session is loaded in memory (e.g. after antigravity-web restart) before creating side chat
    await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(parentSid)}/open`, {
      method: 'POST',
      headers: AGY_HEADERS,
      body: { slim: true },
      timeoutMs: 25000,
    }).catch(() => {});
    // AGY native side-chat creation accepts `prompt` directly — if native images are attached, create then send prompt with images
    const createBody = agyImages.length > 0 ? {} : { prompt: agyPromptText };
    const createRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(parentSid)}/side-chats`, {
      method: 'POST',
      headers: AGY_HEADERS,
      body: createBody,
      timeoutMs: 20000,
    });
    ensure(createRes.ok && createRes.json?.sessionId, 'SIDE_CHAT_CREATE_FAILED',
      createRes.json?.error?.message || createRes.json?.error || `在 ${target.name} 创建 AGY 侧边聊天失败 (HTTP ${createRes.status || 0})`, 502);
    snap = createRes.json;
    activeId = String(snap.sessionId);
    const rawMsgs = Array.isArray(snap.messages) ? snap.messages : [];
    let firstSideIdx = rawMsgs.length;
    if (agyImages.length === 0) {
      for (let i = rawMsgs.length - 1; i >= 0; i -= 1) {
        if (rawMsgs[i]?.role === 'user' && String(rawMsgs[i]?.text || '').trim() === agyPromptText) {
          firstSideIdx = i;
          break;
        }
      }
    }
    baselineCount = firstSideIdx;

    await saveBranchSideChatState(branch.id, prev => {
      const list = prev.parent_session_id === parentSid && Array.isArray(prev.chats) ? prev.chats : [];
      const entry = {
        id: activeId,
        title: cleanMsg.slice(0, 36),
        baseline_count: baselineCount,
        created_at: new Date().toISOString(),
      };
      return {
        parent_session_id: parentSid,
        harness,
        active_id: activeId,
        chats: [entry, ...list.filter(c => c.id !== activeId)].slice(0, 12),
      };
    });

    if (agyImages.length > 0) {
      const promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}/prompt`, {
        method: 'POST',
        headers: AGY_HEADERS,
        body: { prompt: agyPromptText, images: agyImages, enqueue: true },
        timeoutMs: 20000,
      });
      ensure(promptRes.ok, 'SIDE_CHAT_SEND_FAILED',
        promptRes.json?.error?.message || promptRes.json?.error || `AGY 侧边聊天附带图片发送失败 (HTTP ${promptRes.status || 0})`, 502);
      const snapRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}?slim=1`, {
        method: 'GET',
        headers: AGY_HEADERS,
        timeoutMs: 8000,
      }).catch(() => ({ ok: false, json: null }));
      if (snapRes.ok && snapRes.json) snap = snapRes.json;
    }
  } else {
    const promptBody = {
      prompt: agyPromptText,
      ...(agyImages.length > 0 ? { images: agyImages } : {}),
      enqueue: true,
    };
    let promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}/prompt`, {
      method: 'POST',
      headers: AGY_HEADERS,
      body: promptBody,
      timeoutMs: 20000,
    });
    if (!promptRes.ok && /not\s+loaded/i.test(String(promptRes.json?.error?.message || promptRes.json?.error || ''))) {
      await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}/open`, {
        method: 'POST',
        headers: AGY_HEADERS,
        body: { slim: true },
        timeoutMs: 25000,
      }).catch(() => {});
      promptRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}/prompt`, {
        method: 'POST',
        headers: AGY_HEADERS,
        body: promptBody,
        timeoutMs: 20000,
      });
    }
    ensure(promptRes.ok, 'SIDE_CHAT_SEND_FAILED',
      promptRes.json?.error?.message || promptRes.json?.error || `AGY 侧边聊天发送失败 (HTTP ${promptRes.status || 0})`, 502);
    const snapRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(activeId)}?slim=1`, {
      method: 'GET',
      headers: AGY_HEADERS,
      timeoutMs: 8000,
    }).catch(() => ({ ok: false, json: null }));
    snap = snapRes.ok ? snapRes.json : null;
  }

  if (cleanupPaths.length) void cleanupStagedFiles(cleanupPaths).catch(() => {});

  const parsed = snap ? extractAgyMessages(snap, baselineCount) : { messages: [], activity: '' };
  const msgs = [...parsed.messages];
  if (!msgs.some(m => m.role === 'user' && (m.text === agyPromptText || m.text === cleanMsg))) {
    msgs.push({
      id: `opt-${Date.now()}`,
      role: 'user',
      text: cleanMsg,
      ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
      ts: new Date().toISOString(),
    });
  }
  return {
    ok: true,
    supported: true,
    available: true,
    harness,
    parent_session_id: parentSid,
    side_chat_id: activeId,
    agent_name: target.name,
    running: snap ? Boolean(snap.busy || snap.running || true) : true,
    uploaded_attachments: agyUploadedPaths,
    messages: msgs,
    activity: parsed.activity || 'AGY 侧边会话正在回复…',
  };
}

const IMAGE_PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);

function sanitizeWorkspaceRelHref(rawHref) {
  let s = String(rawHref || '').trim();
  ensure(s.length >= 1 && s.length <= 2048, 'INVALID_PATH', '无效的文件路径', 400);
  // Strip hash/line anchor (#L10-L20) and query (?...)
  s = s.split('#')[0].split('?')[0].trim();
  try { s = decodeURIComponent(s); } catch { /* keep raw */ }
  ensure(!/^https?:\/\//i.test(s) && !/^javascript:/i.test(s) && !/^data:/i.test(s), 'INVALID_PATH', '外部 URL 不通过本地文件预览接口读取', 400);
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
  }
  // If path is an absolute container/host path containing /workspace/projects/..., strip prefix
  const wsMatch = s.match(/\/workspace\/(projects\/.+)$/);
  if (wsMatch) {
    s = wsMatch[1];
  } else if (/^\/projects\//.test(s)) {
    s = s.slice(1);
  }
  s = s.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(s);
  ensure(
    normalized && normalized !== '.' && !normalized.startsWith('..') && !normalized.includes('/../'),
    'FORBIDDEN_PATH',
    '文件路径越界，已拒绝访问',
    400,
  );
  return normalized;
}

function buildCandidateWorkspacePaths(cleanHref, sessionProjectPath, branchProjectPath) {
  const candidates = [];
  const add = (p) => {
    const norm = path.posix.normalize(String(p || '').replace(/^\/+|\/+$/g, ''));
    if (!norm || norm === '.' || norm.startsWith('..')) return;
    if (!candidates.includes(norm)) candidates.push(norm);
  };
  const sessBase = String(sessionProjectPath || '').replace(/^\/+|\/+$/g, '');
  const projBase = String(branchProjectPath || '').replace(/^\/+|\/+$/g, '');
  if (cleanHref.startsWith('projects/')) {
    add(cleanHref);
  } else {
    if (sessBase) add(`${sessBase}/${cleanHref}`);
    if (projBase && projBase !== sessBase) add(`${projBase}/${cleanHref}`);
    add(cleanHref);
  }
  return candidates;
}

async function resolveBranchFileClients(actor, workflowId, branchKey, cleanHref, requireWorkflowAccess) {
  const { workflow, branch, grant } = await resolveBranchAndTarget(actor, workflowId, branchKey, requireWorkflowAccess);
  const entries = [{ branch, grant }];
  // If the relative path starts with a sibling branch_key (e.g. "fw-1/B-44/README.md" referenced from lead),
  // also check that sibling branch's CodexWeb instance as fallback!
  const firstSeg = cleanHref.split('/')[0] || '';
  if (firstSeg && firstSeg !== branch.branch_key) {
    const sibling = await transaction(async cx => {
      const sb = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, firstSeg], cx);
      if (!sb) return null;
      const sg = sb.codexweb_grant_id
        ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [sb.codexweb_grant_id], cx)
        : null;
      return { branch: sb, grant: sg };
    });
    if (sibling) entries.push(sibling);
  }
  return { workflow, primaryBranch: branch, entries };
}

export async function previewBranchWorkspaceFile(actor, workflowId, branchKey, rawHref, requireWorkflowAccess) {
  const cleanHref = sanitizeWorkspaceRelHref(rawHref);
  const { workflow, entries } = await resolveBranchFileClients(actor, workflowId, branchKey, cleanHref, requireWorkflowAccess);

  let lastStatus = 404;
  let lastError = '未在工作区找到对应源文件';
  const triedPaths = [];

  for (const { branch, grant } of entries) {
    let client;
    let target;
    try {
      ({ target, client } = await openBranchCodexWebClient(workflow, branch, grant));
    } catch (err) {
      lastError = `无法连接到 ${branch.target_agent_name || 'CodexWeb'}：${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    if (!client.authenticated) {
      lastError = `无法通过已授权通道认证到 ${target.name}`;
      continue;
    }
    const rt = branch.runtime_context_json && typeof branch.runtime_context_json === 'object' ? branch.runtime_context_json : {};
    const sessProj = String(rt.session_project_path || branch.project_path || '');
    const candidates = buildCandidateWorkspacePaths(cleanHref, sessProj, branch.project_path);
    const sid = String(branch.session_id || '').trim();
    const sessionQs = isRealCodexSessionId(sid) ? `&session=${encodeURIComponent(sid)}` : '';

    for (const candPath of candidates) {
      triedPaths.push(candPath);
      const res = await client.req(`/api/files/text?path=${encodeURIComponent(candPath)}${sessionQs}`, {
        method: 'GET',
        timeoutMs: 12000,
      }).catch(() => ({ ok: false, status: 502, json: null }));

      const filename = path.posix.basename(candPath);
      const ext = path.posix.extname(filename).toLowerCase();
      const dlUrl = `/api/v1/tuning/workflows/${workflowId}/branches/${encodeURIComponent(branchKey)}/file-download?path=${encodeURIComponent(rawHref)}`;

      if (res.ok && typeof res.json?.text === 'string') {
        const text = res.json.text;
        return {
          ok: true,
          kind: 'text',
          filename,
          path: String(res.json.path || candPath),
          source_branch: branch.branch_key,
          agent_name: target.name,
          ext,
          is_markdown: MARKDOWN_EXTS.has(ext),
          is_csv: ext === '.csv',
          bytes: Buffer.byteLength(text, 'utf8'),
          text,
          download_url: dlUrl,
        };
      }

      // If /api/files/text rejected because file is binary (e.g. image/pdf/zip/excel), verify existence via /api/files/view
      if (res.status && res.status !== 404) {
        const headCheck = await client.rawReq(`/api/files/download?path=${encodeURIComponent(candPath)}${sessionQs}`, {
          method: 'HEAD',
          timeoutMs: 8000,
        }).catch(() => ({ ok: false, status: 0, headers: {} }));
        if (headCheck.ok) {
          return {
            ok: true,
            kind: 'binary',
            filename,
            path: candPath,
            source_branch: branch.branch_key,
            agent_name: target.name,
            ext,
            is_image: IMAGE_PREVIEW_EXTS.has(ext),
            bytes: Number(headCheck.headers?.['content-length'] || 0),
            content_type: String(headCheck.headers?.['content-type'] || 'application/octet-stream'),
            download_url: dlUrl,
            view_url: `${dlUrl}&inline=1`,
          };
        }
        lastStatus = res.status;
        lastError = res.json?.error?.message || res.json?.message || `读取文件失败 (HTTP ${res.status})`;
      }
    }
  }

  ensure(false, 'FILE_NOT_FOUND', `${lastError}（已检索：${cleanHref}）`, lastStatus === 404 ? 404 : 502, { tried_paths: triedPaths.slice(0, 6) });
}

export async function downloadBranchWorkspaceFile(actor, workflowId, branchKey, rawHref, requireWorkflowAccess) {
  const cleanHref = sanitizeWorkspaceRelHref(rawHref);
  const { workflow, entries } = await resolveBranchFileClients(actor, workflowId, branchKey, cleanHref, requireWorkflowAccess);

  let lastError = '未在工作区找到对应源文件';
  for (const { branch, grant } of entries) {
    let client;
    let target;
    try {
      ({ target, client } = await openBranchCodexWebClient(workflow, branch, grant));
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (!client.authenticated) {
      lastError = `无法通过已授权通道认证到 ${target.name}`;
      continue;
    }
    const rt = branch.runtime_context_json && typeof branch.runtime_context_json === 'object' ? branch.runtime_context_json : {};
    const sessProj = String(rt.session_project_path || branch.project_path || '');
    const candidates = buildCandidateWorkspacePaths(cleanHref, sessProj, branch.project_path);
    const sid = String(branch.session_id || '').trim();
    const sessionQs = isRealCodexSessionId(sid) ? `&session=${encodeURIComponent(sid)}` : '';

    for (const candPath of candidates) {
      const res = await client.rawReq(`/api/files/download?path=${encodeURIComponent(candPath)}${sessionQs}`, {
        method: 'GET',
        timeoutMs: 30000,
      }).catch(() => ({ ok: false, status: 502 }));
      if (res.ok && res.buffer) {
        const filename = path.posix.basename(candPath);
        const contentType = String(res.headers?.['content-type'] || 'application/octet-stream');
        return {
          filename,
          path: candPath,
          contentType,
          buffer: res.buffer,
        };
      }
    }
  }
  ensure(false, 'FILE_NOT_FOUND', `${lastError}（${cleanHref}）`, 404);
}
