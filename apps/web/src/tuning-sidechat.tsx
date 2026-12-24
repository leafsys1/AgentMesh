import { useEffect, useRef, useState, type CSSProperties, type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import { ErrorMessage, api, bytes, chineseDate, useData, type Row } from './core';
import { BranchMarkdownWithFileLinks } from './tuning-file-preview';
import { uploadStagedGoalAttachment } from './tuning-attachments';

const QUICK_QUESTIONS = [
  '当前做到哪一步了？',
  '目前最新指标和瓶颈是什么？',
  '有没有遇到卡点或风险？',
  '下一步计划和预计耗时是什么？',
];

const MAX_SIDECHAT_ATTACHMENTS = 12;
const SIDECHAT_FONT_STORAGE_KEY = 'am.sidechat.fontSize';
const SIDECHAT_FONT_MIN = 12;
const SIDECHAT_FONT_MAX = 28;
const SIDECHAT_FONT_DEFAULT = 15;

function loadSavedSideChatFontSize(): number {
  try {
    const raw = window.localStorage.getItem(SIDECHAT_FONT_STORAGE_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= SIDECHAT_FONT_MIN && parsed <= SIDECHAT_FONT_MAX) {
      return Math.round(parsed);
    }
  } catch { /* ignore storage error */ }
  return SIDECHAT_FONT_DEFAULT;
}

interface SideChatMessage {
  id?: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: string[];
  ts?: string | null;
  streaming?: boolean;
}

interface PendingSideAttachment {
  staging_id: string;
  filename: string;
  mime?: string;
  bytes: number;
}

async function copyMarkdownSource(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function BranchSideChatPane({
  workflowId,
  branch,
}: {
  workflowId: string;
  branch: Row;
}) {
  const branchKey = String(branch.branch_key || '');
  const [selectedSideChatId, setSelectedSideChatId] = useState<string>('');
  const [forceNewNext, setForceNewNext] = useState<boolean>(false);
  const [draft, setDraft] = useState<string>('');
  const [pendingAttachments, setPendingAttachments] = useState<PendingSideAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);
  const [sendErr, setSendErr] = useState<unknown>(null);
  const [copiedKey, setCopiedKey] = useState<string>('');
  const [optimisticMsgs, setOptimisticMsgs] = useState<SideChatMessage[]>([]);
  const [pollFast, setPollFast] = useState<boolean>(false);
  const [lastGoodData, setLastGoodData] = useState<Row | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [fontSize, setFontSize] = useState<number>(() => loadSavedSideChatFontSize());
  const listRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setLastGoodData(null);
    setSelectedSideChatId('');
    setForceNewNext(false);
    setOptimisticMsgs([]);
    setPendingAttachments([]);
    setCopiedKey('');
    setIsFullscreen(false);
  }, [workflowId, branchKey]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDECHAT_FONT_STORAGE_KEY, String(fontSize));
    } catch { /* ignore storage error */ }
  }, [fontSize]);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isFullscreen]);

  function adjustFontSize(delta: number) {
    setFontSize(prev => Math.max(SIDECHAT_FONT_MIN, Math.min(SIDECHAT_FONT_MAX, prev + delta)));
  }

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  const queryPath = `/tuning/workflows/${workflowId}/branches/${encodeURIComponent(branchKey)}/side-chat${selectedSideChatId ? `?side_chat_id=${encodeURIComponent(selectedSideChatId)}` : ''}`;
  const stateQ = useData(queryPath, Boolean(workflowId && branchKey), pollFast ? 2500 : 6000);
  const rawData: Row | undefined = stateQ.data;
  useEffect(() => {
    if (rawData?.available) {
      setLastGoodData(rawData);
    }
  }, [rawData]);

  // Prevent transient poll/auth blips from flashing the chat transcript back to "暂不可发起侧边问进展"!
  const isTransientBlip = Boolean(lastGoodData?.available && ((rawData && !rawData.available && rawData.supported !== false) || stateQ.error));
  const data: Row | undefined = isTransientBlip ? lastGoodData! : rawData;

  const isRunning = Boolean(data?.running);
  useEffect(() => {
    setPollFast(isRunning || sending);
  }, [isRunning, sending]);

  // Clear optimistic user bubble once server transcript contains it
  const remoteMessages: SideChatMessage[] = Array.isArray(data?.messages) ? data.messages : [];
  useEffect(() => {
    if (!optimisticMsgs.length) return;
    const allSynced = optimisticMsgs.every(om =>
      remoteMessages.some(rm => rm.role === om.role && rm.text.trim() === om.text.trim()),
    );
    if (allSynced) setOptimisticMsgs([]);
  }, [remoteMessages, optimisticMsgs]);

  const displayedMessages: SideChatMessage[] = forceNewNext
    ? optimisticMsgs
    : [
        ...remoteMessages,
        ...optimisticMsgs.filter(om => !remoteMessages.some(rm => rm.role === om.role && rm.text.trim() === om.text.trim())),
      ];

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [displayedMessages.length, isRunning]);

  const sideChats: Row[] = Array.isArray(data?.side_chats) ? data.side_chats : [];
  const activeSideId = forceNewNext ? '' : String(selectedSideChatId || data?.side_chat_id || '');
  const harness = String(data?.harness || branch.harness || 'dsh').toUpperCase();
  const canSend = data?.can_send !== false && Boolean(data?.available);

  async function handleCopyMessage(msgKey: string, markdownSource: string) {
    const ok = await copyMarkdownSource(markdownSource);
    if (!ok) return;
    setCopiedKey(msgKey);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(''), 2000);
  }

  async function stageSelectedFiles(files: File[]) {
    if (!files.length || sending || !canSend) return;
    setSendErr(null);
    const remaining = Math.max(0, MAX_SIDECHAT_ATTACHMENTS - pendingAttachments.length);
    if (remaining <= 0) {
      setSendErr(new Error(`单条消息最多附带 ${MAX_SIDECHAT_ATTACHMENTS} 份附件`));
      return;
    }
    const batch = files.slice(0, remaining);
    setUploadingFiles(true);
    try {
      const stagedList: PendingSideAttachment[] = [];
      for (const file of batch) {
        const res = await uploadStagedGoalAttachment(file);
        if (res?.staging_id) {
          stagedList.push({
            staging_id: String(res.staging_id),
            filename: String(res.filename || file.name),
            mime: String(res.mime || file.type || ''),
            bytes: Number(res.bytes || file.size || 0),
          });
        }
      }
      if (stagedList.length) {
        setPendingAttachments(prev => [...prev, ...stagedList]);
      }
    } catch (err) {
      setSendErr(err);
    } finally {
      setUploadingFiles(false);
    }
  }

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) void stageSelectedFiles(files);
  }

  function handlePasteFiles(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = Array.from(e.clipboardData?.files || []);
    if (!files.length && e.clipboardData?.items) {
      for (const item of Array.from(e.clipboardData.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (!files.length) return;
    e.preventDefault();
    const stamp = Date.now();
    const named = files.map((f, idx) => {
      if (f.name && f.name !== 'image.png') return f;
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'png';
      return new File([f], `pasted-${stamp}-${idx}.${ext}`, { type: f.type || 'image/png' });
    });
    void stageSelectedFiles(named);
  }

  function handleDropFiles(e: DragEvent<HTMLFormElement>) {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) void stageSelectedFiles(files);
  }

  async function removePendingAttachment(stagingId: string) {
    setPendingAttachments(prev => prev.filter(a => a.staging_id !== stagingId));
    await api(`/tuning/goal-attachments/stage/${encodeURIComponent(stagingId)}`, 'DELETE').catch(() => {});
  }

  async function doSend(textRaw: string, includeAttachments = true) {
    const clean = textRaw.trim();
    const attsToSend = includeAttachments ? pendingAttachments : [];
    if ((!clean && attsToSend.length === 0) || sending || uploadingFiles || !canSend) return;
    const displayMsg = clean || (attsToSend.length === 1 ? `请查看附件：${attsToSend[0].filename}` : `请查看这 ${attsToSend.length} 份附件`);
    setSendErr(null);
    setSending(true);
    setDraft('');
    if (includeAttachments) setPendingAttachments([]);
    setOptimisticMsgs(prev => [
      ...prev,
      {
        id: `opt-${Date.now()}`,
        role: 'user',
        text: displayMsg,
        ...(attsToSend.length ? { attachments: attsToSend.map(a => a.filename) } : {}),
        ts: new Date().toISOString(),
      },
    ]);
    try {
      const res = await api(
        `/tuning/workflows/${workflowId}/branches/${encodeURIComponent(branchKey)}/side-chat`,
        'POST',
        {
          message: clean,
          ...(attsToSend.length ? { attachments: attsToSend.map(a => ({ staging_id: a.staging_id, filename: a.filename })) } : {}),
          ...(activeSideId && !forceNewNext ? { side_chat_id: activeSideId } : {}),
          ...(forceNewNext ? { new_chat: true } : {}),
        },
      );
      setForceNewNext(false);
      if (res?.side_chat_id) {
        setSelectedSideChatId(String(res.side_chat_id));
      }
      setPollFast(true);
      await stateQ.refetch();
    } catch (err) {
      setSendErr(err);
      setDraft(clean);
      if (includeAttachments && attsToSend.length) setPendingAttachments(attsToSend);
      setOptimisticMsgs(prev => prev.filter(m => m.text !== displayMsg));
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void doSend(draft, true);
  }

  const paneStyle = { '--sidechat-font-size': `${fontSize}px` } as CSSProperties;

  return (
    <div
      className={`sidechat-pane${isFullscreen ? ' is-fullscreen' : ''}`}
      style={paneStyle}
      data-testid={`subtask-sidechat-pane-${branchKey}`}
      data-fullscreen={isFullscreen ? 'true' : 'false'}
      data-font-size={String(fontSize)}
    >
      <div className="sidechat-header">
        <div className="sidechat-header-inner">
          <div className="sidechat-header-info">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong>💬 侧边聊天问进展（不排队、不打断主会话）</strong>
              {isFullscreen && <span className="tuning-pill formal">{branchKey}</span>}
              <span className="tuning-pill overlay">{harness} 侧聊</span>
              {data?.agent_name && <span className="tuning-pill">🖥️ {String(data.agent_name)}</span>}
              {data?.is_colleague_delegated && data?.assignee_member_id && (
                <span className="tuning-pill formal">同事 @{String(data.assignee_member_id)} 授权侧聊通道</span>
              )}
              {isRunning && (
                <span className="tuning-pill fast" data-testid="sidechat-running-pill">● 侧聊回复中…</span>
              )}
              {isTransientBlip && (
                <span className="tuning-pill warn" data-testid="sidechat-blip-pill">连接波动，自动重试中…</span>
              )}
            </div>
            <small className="muted">
              消息与附件真实发送至该分支在 CodexWeb 的独立侧边聊天（继承主会话完整上下文），即时响应且绝不插入或打断正在运行的主会话。
            </small>
          </div>
          <div className="sidechat-header-actions">
            <div className="sidechat-font-ctrl" role="group" aria-label="调节对话字体大小" data-testid="sidechat-font-ctrl">
              <button
                type="button"
                className="sidechat-font-btn"
                data-testid="sidechat-font-dec"
                disabled={fontSize <= SIDECHAT_FONT_MIN}
                title="缩小对话框字体"
                onClick={() => adjustFontSize(-1)}
              >
                A-
              </button>
              <button
                type="button"
                className="sidechat-font-size-val"
                data-testid="sidechat-font-reset"
                title={`当前字号 ${fontSize}px，点击恢复默认 ${SIDECHAT_FONT_DEFAULT}px`}
                onClick={() => setFontSize(SIDECHAT_FONT_DEFAULT)}
              >
                {fontSize}px
              </button>
              <button
                type="button"
                className="sidechat-font-btn"
                data-testid="sidechat-font-inc"
                disabled={fontSize >= SIDECHAT_FONT_MAX}
                title="放大对话框字体"
                onClick={() => adjustFontSize(1)}
              >
                A+
              </button>
            </div>
            {sideChats.length > 1 && (
              <select
                aria-label="切换历史侧聊"
                className="sidechat-select"
                value={forceNewNext ? '__new__' : (activeSideId || '')}
                onChange={e => {
                  if (e.target.value === '__new__') {
                    setForceNewNext(true);
                    setOptimisticMsgs([]);
                  } else {
                    setForceNewNext(false);
                    setSelectedSideChatId(e.target.value);
                    setOptimisticMsgs([]);
                  }
                }}
              >
                {forceNewNext && <option value="__new__">✨ 新建侧聊（同步最新主会话）</option>}
                {sideChats.map((sc, idx) => (
                  <option key={String(sc.id)} value={String(sc.id)}>
                    侧聊 #{sideChats.length - idx} · {String(sc.title || sc.id).slice(0, 24)}
                  </option>
                ))}
              </select>
            )}
            {data?.available && (
              <button
                type="button"
                className="dag-mini-btn"
                data-testid="sidechat-new-btn"
                disabled={sending}
                title="基于主会话此刻最新上下文开一条全新的侧边聊天"
                onClick={() => {
                  setForceNewNext(true);
                  setOptimisticMsgs([]);
                  setSendErr(null);
                }}
              >
                + 新建侧聊
              </button>
            )}
            <button
              type="button"
              className="dag-mini-btn"
              data-testid="sidechat-refresh-btn"
              disabled={stateQ.isFetching}
              onClick={() => void stateQ.refetch()}
            >
              🔄 刷新
            </button>
            <button
              type="button"
              className={`dag-mini-btn sidechat-fullscreen-btn${isFullscreen ? ' is-active' : ''}`}
              data-testid="sidechat-fullscreen-btn"
              title={isFullscreen ? '退出全屏（快捷键 Esc）' : '全屏展开问进展对话框'}
              onClick={() => setIsFullscreen(v => !v)}
            >
              {isFullscreen ? '⤡ 退出全屏' : '⛶ 全屏'}
            </button>
          </div>
        </div>
      </div>

      {stateQ.isLoading && !data ? (
        <div className="sidechat-empty muted">正在连接目标 CodexWeb 侧边聊天通道…</div>
      ) : stateQ.error && !data ? (
        <ErrorMessage error={stateQ.error} />
      ) : !data?.available ? (
        <div className="sidechat-unavailable" data-testid="sidechat-unavailable">
          <strong>{data?.supported === false ? '当前引擎暂不支持侧边聊天' : '暂不可发起侧边问进展'}</strong>
          <p className="muted">{String(data?.reason || '该分支尚未建立运行中的 CodexWeb 主会话。')}</p>
        </div>
      ) : (
        <>
          <div className="sidechat-messages" ref={listRef} data-testid="sidechat-messages">
            <div className="sidechat-messages-inner" data-testid="sidechat-messages-inner">
              {displayedMessages.length === 0 ? (
                <div className="sidechat-empty">
                  <div style={{ fontWeight: 600, color: '#3b2d6b', marginBottom: 4 }}>
                    {forceNewNext ? '✨ 已准备好新建侧边聊天（将继承主会话此刻最新上下文）' : '可直接向正在运行的主会话侧聊提问'}
                  </div>
                  <div className="muted" style={{ fontSize: '.82em' }}>
                    点击下方快捷提问或在输入框发送消息（支持添加/粘贴/拖拽附件），系统会在 CodexWeb 为该分支创建/续接侧聊并实时返回答复，主会话不受任何打断。
                  </div>
                </div>
              ) : (
                displayedMessages.map((m, idx) => {
                  const msgKey = m.id || `${m.role}-${idx}`;
                  const isCopied = copiedKey === msgKey;
                  const hasFooter = Boolean(m.ts) || m.role === 'assistant';
                  return (
                    <div
                      key={msgKey}
                      className={`sidechat-bubble ${m.role === 'user' ? 'is-user' : 'is-assistant'}`}
                      data-testid={`sidechat-msg-${m.role}`}
                    >
                      <div className="sidechat-bubble-meta">
                        <span>{m.role === 'user' ? '我' : `${branchKey} (${harness} 侧聊)`}</span>
                      </div>
                      {Array.isArray(m.attachments) && m.attachments.length > 0 && (
                        <div className="sidechat-msg-attachments" data-testid="sidechat-msg-attachments">
                          {m.attachments.map((attName, aIdx) => (
                            <span key={`${attName}-${aIdx}`} className="sidechat-msg-att-pill">📎 {attName}</span>
                          ))}
                        </div>
                      )}
                      {m.text && (
                        <div className="sidechat-bubble-body tuning-md">
                          <BranchMarkdownWithFileLinks source={m.text} workflowId={workflowId} branchKey={branchKey} />
                        </div>
                      )}
                      {hasFooter && (
                        <div className="sidechat-bubble-footer" data-testid={`sidechat-msg-footer-${m.role}`}>
                          <span className="sidechat-bubble-ts" data-testid="sidechat-msg-ts">
                            {m.ts ? chineseDate(m.ts) : ''}
                          </span>
                          {m.role === 'assistant' && m.text && (
                            <button
                              type="button"
                              className={`sidechat-copy-btn${isCopied ? ' is-copied' : ''}`}
                              data-testid="sidechat-copy-md-btn"
                              title="复制回复的 Markdown 源码"
                              onClick={() => void handleCopyMessage(msgKey, m.text)}
                            >
                              {isCopied ? '✓ 已复制' : '📋 复制'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
              {(isRunning || sending) && (
                <div className="sidechat-typing" data-testid="sidechat-typing">
                  <span className="spinner" />
                  <span>{String(data?.activity || '侧边会话正在结合主会话上下文整理回复…')}</span>
                </div>
              )}
            </div>
          </div>

          <div className="sidechat-footer-dock">
            <div className="sidechat-footer-inner">
              <ErrorMessage error={sendErr} />

              {data?.can_send === false ? (
                <div className="tuning-pill" style={{ justifySelf: 'start' }} data-testid="sidechat-readonly-tip">
                  当前为只读权限，可查看侧聊记录与源文件预览，暂不可发起问进展提问。
                </div>
              ) : (
                <>
                  <div className="sidechat-quick-asks">
                    {QUICK_QUESTIONS.map(q => (
                      <button
                        key={q}
                        type="button"
                        className="sidechat-quick-chip"
                        disabled={sending || uploadingFiles}
                        onClick={() => void doSend(q, false)}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                  {pendingAttachments.length > 0 && (
                    <div className="sidechat-att-bar" data-testid="sidechat-att-bar">
                      {pendingAttachments.map(att => (
                        <span key={att.staging_id} className="sidechat-att-chip" data-testid="sidechat-att-chip">
                          <span>📎 {att.filename}</span>
                          <small className="muted">({bytes(att.bytes)})</small>
                          <button
                            type="button"
                            className="sidechat-att-remove"
                            aria-label={`移除附件 ${att.filename}`}
                            disabled={sending}
                            onClick={() => void removePendingAttachment(att.staging_id)}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <form
                    className={`sidechat-composer${dragOver ? ' is-drag-over' : ''}`}
                    onSubmit={handleSubmit}
                    onDragOver={e => { e.preventDefault(); if (!dragOver) setDragOver(true); }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={handleDropFiles}
                    data-testid="sidechat-composer"
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      style={{ display: 'none' }}
                      data-testid="sidechat-file-input"
                      onClick={e => e.stopPropagation()}
                      onCancel={e => e.stopPropagation()}
                      onChange={handleFileInputChange}
                    />
                    <button
                      type="button"
                      className="button secondary sidechat-attach-btn"
                      data-testid="sidechat-attach-btn"
                      disabled={sending || uploadingFiles}
                      title="添加附件（支持图片、日志、代码、文档等，也可直接粘贴或拖拽文件）"
                      onClick={e => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                    >
                      {uploadingFiles ? '上传中…' : '📎 附件'}
                    </button>
                    <textarea
                      rows={2}
                      value={draft}
                      disabled={sending}
                      data-testid="sidechat-input"
                      placeholder={`向 ${branchKey} 的 ${harness} 侧边聊天问进展（Enter 发送，Shift+Enter 换行，支持粘贴/拖拽附件）…`}
                      onChange={e => setDraft(e.target.value)}
                      onPaste={handlePasteFiles}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void doSend(draft, true);
                        }
                      }}
                    />
                    <button
                      type="submit"
                      className="button primary"
                      disabled={sending || uploadingFiles || (!draft.trim() && pendingAttachments.length === 0)}
                      data-testid="sidechat-send-btn"
                    >
                      {sending ? '发送中…' : '发送提问'}
                    </button>
                  </form>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
