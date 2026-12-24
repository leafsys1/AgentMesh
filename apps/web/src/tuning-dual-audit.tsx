import { useState } from 'react';
import { Badge, ErrorMessage, Field, PageHead, Panel, api, useData, type Identity, type Row } from './core';
import { MarkdownDocument } from './markdown-document';
import {
  HARNESS_LABELS,
  HarnessModelEffortPicker,
  formatEffortLabel,
  type ModelsByHarness,
} from './tuning-subtask';
import {
  GoalAttachmentsBar,
  GoalAttachmentsReadonlyList,
  normalizeGoalAttachments,
  toGoalAttachmentPayload,
  type GoalAttachmentItem,
} from './tuning-attachments';

export const DEFAULT_DUAL_AUDIT_PROMPT = [
  '请作为严格、独立的对抗审计与验收专家，核查开发方送审的阶段交付：',
  '1. 核对真实源码、实验原件、数值口径与独立复算，主动寻找逻辑漏洞、过拟合/作弊、边界遗漏、精度退化或未验证断言；',
  '2. 如发现任何阻断问题或待修复缺陷，请逐条列出证据与明确修改要求，通过 tuning_dual_send(to="dev", verdict="fix", steer=true) 实时插话反馈给开发方；',
  '3. 仅当全部核心指标与边界验证均无异议、可直接放行时，通过 tuning_dual_send(to="dev", verdict="pass", steer=true) 确认通过（兼容单独一行输出 [AUDIT_PASS]）；',
  '4. 若遇到必须由人工拍板或缺少外部权限/资源的硬阻塞，通过 tuning_dual_send(to="dev", verdict="blocked", steer=true) 标记阻塞（兼容单独一行输出 [AUDIT_BLOCKED]）。',
].join('\n');

export const DEFAULT_DUAL_FIX_PROMPT = [
  '请在不丢弃已有有效进展的前提下，根据审计方实时插话反馈的每一条问题逐项核实、修复代码或补齐真实实验证据；',
  '完成关键整改与验证后，继续调用 tuning_dual_send(to="audit", steer=true) 送审复核，无需停机空等。',
].join('\n');

const LOOP_STATE_META: Record<string, { label: string; cls: string }> = {
  collaborating: { label: '⚡ 目标模式 + 插消息协同中', cls: 'formal' },
  waiting_dev: { label: '🔄 等待开发方交付', cls: 'formal' },
  waiting_audit: { label: '🛡️ 等待对抗审计', cls: 'overlay' },
  waiting_accept: { label: '📨 待受邀同事接收审计', cls: 'warn' },
  paused: { label: '⏸️ 已暂停协同', cls: '' },
  passed: { label: '✅ 审计通过 · 可验收结项', cls: 'overlay' },
  blocked: { label: '🚫 审计标记硬阻塞', cls: 'danger' },
  max_rounds: { label: '⏹️ 已达轮次上限', cls: 'warn' },
  completed: { label: '✅ 已验收结项', cls: 'overlay' },
  error: { label: '⚠️ 执行异常', cls: 'danger' },
};

const ROUND_PRESETS = [3, 5, 10, 20, 50];

function fmtTime(iso?: string | null) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  } catch {
    return String(iso);
  }
}

function fmtTok(n: number) {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function DualColleagueAcceptCard({
  wf,
  auditBranch,
  me,
  busy,
  onRunControl,
}: {
  wf: Row;
  auditBranch: Row;
  me: Identity;
  busy: boolean;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
}) {
  const instQ = useData('/tuning/codexweb/instances', true, 15000);
  const myAgents: Row[] = (instQ.data?.instances || []).filter((i: Row) => i.state === 'ready');
  const [agentId, setAgentId] = useState<string>('');
  const effectiveAgentId = agentId || String(myAgents[0]?.id || 'managed-default');
  const [harness, setHarness] = useState<'dsh' | 'codex' | 'agy'>(
    (auditBranch.harness === 'codex' || auditBranch.harness === 'agy' || auditBranch.harness === 'dsh') ? auditBranch.harness : 'codex',
  );
  const [llmProvider, setLlmProvider] = useState('');
  const [llmModel, setLlmModel] = useState('');
  const [effort, setEffort] = useState('');
  const [consent, setConsent] = useState(true);
  const catalogQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(effectiveAgentId)}&models_only=1`,
    Boolean(effectiveAgentId),
    0,
  );
  const modelsByHarness: ModelsByHarness = catalogQ.data?.models_by_harness || {};
  const delInfo: Row = auditBranch.delegation_json || {};

  return (
    <div
      className="reconcile-box"
      style={{ background: '#eff6ff', borderColor: '#93c5fd', display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="dual-audit-accept-banner"
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ color: '#1e3a8a', fontSize: '.9rem' }}>
          📨 @{delInfo.from_member_id || wf.created_by} 邀请您 (@{me.member?.id}) 担任本双核对抗审计任务的「对抗审计方」
        </strong>
        <span className="tuning-pill warn">待您接收</span>
      </div>
      {delInfo.note && <div className="muted" style={{ fontSize: '.82rem' }}>附言：{delInfo.note}</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 8 }}>
        <Field label="选择您的 CodexWeb 实例（仅用于本任务 A2A 通道，开发方不可访问您的后台）">
          <select value={effectiveAgentId} onChange={e => { setAgentId(e.target.value); setLlmModel(''); setEffort(''); }} data-testid="dual-accept-agent">
            {myAgents.map(a => (
              <option key={a.id} value={a.id}>{a.name} ({a.kind === 'managed' ? '托管' : '外部'})</option>
            ))}
            {myAgents.length === 0 && <option value="managed-default">默认托管 CodexWeb</option>}
          </select>
        </Field>
        <Field label="审计执行 Harness">
          <select
            value={harness}
            onChange={e => {
              setHarness(e.target.value as 'dsh' | 'codex' | 'agy');
              setLlmProvider('');
              setLlmModel('');
              setEffort('');
            }}
            data-testid="dual-accept-harness"
          >
            <option value="codex">Codex (GPT · 推荐审计核)</option>
            <option value="agy">Antigravity (AGY)</option>
            <option value="dsh">DSH (DeepSeek)</option>
          </select>
        </Field>
      </div>
      <HarnessModelEffortPicker
        harness={harness}
        modelsByHarness={modelsByHarness}
        model={llmModel}
        effort={effort}
        loading={catalogQ.isLoading}
        disabled={busy}
        testIdPrefix="dual-accept-picker"
        onChange={next => {
          setLlmProvider(next.llm_provider);
          setLlmModel(next.llm_model);
          setEffort(next.reasoning_effort);
        }}
      />
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.8rem' }}>
        <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} data-testid="dual-accept-consent" />
        <span>授权 AgentMesh 通过我所选 CodexWeb 自动收发本双核任务的审计指令与结果（严格隐私隔离，仅本人可打开原会话）</span>
      </label>
      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy || !consent}
          data-testid="dual-accept-submit"
          onClick={() => void onRunControl({
            action: 'accept_branch_delegation',
            branch_key: 'audit',
            agent_id: effectiveAgentId,
            harness,
            llm_provider: llmProvider,
            llm_model: llmModel,
            reasoning_effort: effort,
            project_path: String(auditBranch.project_path || 'projects/AM-独立监管审计'),
            grant_workflow_access: true,
            auto_sync_skills: true,
            overwrite_outdated: true,
          }, '已接受双核对抗审计邀请，A2A 交替通道已打通')}
        >
          ✅ 接受对抗审计邀请并接入
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          data-testid="dual-decline-submit"
          onClick={() => void onRunControl({ action: 'decline_branch_delegation', branch_key: 'audit', reason: '同事暂不接收本次审计邀请' }, '已拒绝本次审计邀请')}
        >
          暂不接收
        </button>
      </div>
    </div>
  );
}

export function DualAuditWorkbench({
  me,
  wf,
  branches,
  events,
  members,
  pool,
  busy,
  notice,
  actionErr,
  canManageWorkflow,
  canDeleteWorkflow,
  onRunControl,
  onDeleteWorkflow,
}: {
  me: Identity;
  wf: Row;
  branches: Row[];
  events: Row[];
  members: Row[];
  pool: Row[];
  busy: boolean;
  notice: string;
  actionErr: unknown;
  canManageWorkflow: boolean;
  canDeleteWorkflow: boolean;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
  onDeleteWorkflow: () => Promise<void>;
}) {
  const obj: Row = wf.objective_json || {};
  const loop: Row = obj.dual_loop || {
    enabled: false,
    state: 'paused',
    round: 1,
    max_rounds: 5,
    audit_prompt: DEFAULT_DUAL_AUDIT_PROMPT,
    fix_prompt: DEFAULT_DUAL_FIX_PROMPT,
    pass_marker: '[AUDIT_PASS]',
    blocked_marker: '[AUDIT_BLOCKED]',
    history: [],
  };
  const devBr = branches.find(b => b.branch_key === 'dev') || branches[0] || null;
  const auditBr = branches.find(b => b.branch_key === 'audit') || branches[1] || null;
  const myId = String(me.member?.id || '');
  const isDevOwner = myId === String(wf.created_by || '');
  const isAuditPendingMe = Boolean(
    auditBr
    && auditBr.delegation_status === 'pending_acceptance'
    && String(auditBr.delegation_json?.to_member_id || '') === myId,
  );
  const isAuditAcceptedMe = Boolean(
    auditBr
    && ((auditBr.delegation_status === 'accepted' && String(auditBr.assignee_member_id || '') === myId)
      || (auditBr.delegation_status === 'none' && isDevOwner)),
  );
  const canEditDev = canManageWorkflow;
  const canEditAudit = canManageWorkflow || isAuditAcceptedMe;

  const [tab, setTab] = useState<'history' | 'events' | 'pool'>('history');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<Row | null>(null);
  const [swHarness, setSwHarness] = useState<'codex' | 'agy' | 'dsh'>('codex');
  const [swProvider, setSwProvider] = useState('');
  const [swModel, setSwModel] = useState('');
  const [swEffort, setSwEffort] = useState('');
  const [swReason, setSwReason] = useState('quota_exhausted');
  const [swNote, setSwNote] = useState('');
  const [swAutoResume, setSwAutoResume] = useState(true);
  const [fullHistItems, setFullHistItems] = useState<Row[] | null>(null);
  const [histLoading, setHistLoading] = useState(false);
  const openBranchSwitch = (br: Row) => {
    const cur = (br.harness === 'codex' || br.harness === 'agy' || br.harness === 'dsh') ? br.harness : 'dsh';
    setSwHarness(cur === 'dsh' ? 'codex' : cur);
    setSwProvider(String(br.llm_provider || ''));
    setSwModel(String(br.llm_model || ''));
    setSwEffort(String(br.reasoning_effort || ''));
    setSwReason('quota_exhausted');
    setSwNote('');
    setSwAutoResume(true);
    setSwitchTarget(br);
  };
  const [expandedDev, setExpandedDev] = useState(false);
  const [expandedAudit, setExpandedAudit] = useState(false);
  const [expandedHistIdx, setExpandedHistIdx] = useState<number | null>(null);
  const [devNudge, setDevNudge] = useState('');
  const [auditNudge, setAuditNudge] = useState('');

  // Protocol settings & mid-flight goal editing drafts
  const isPeerMode = String(loop.mode || '') === 'peer_goal_steer';
  const [goalEditOpen, setGoalEditOpen] = useState(false);
  const [goalDraft, setGoalDraft] = useState<string>(String(obj.goal_prompt || ''));
  const [dualAttsDraft, setDualAttsDraft] = useState<GoalAttachmentItem[]>(() => normalizeGoalAttachments(obj.goal_attachments));
  const [dualAttUploading, setDualAttUploading] = useState(false);
  const [devGoalModeDraft, setDevGoalModeDraft] = useState<boolean>(loop.dev_goal_mode !== false);
  const [maxRoundsDraft, setMaxRoundsDraft] = useState<number>(Number(loop.max_rounds || 5));
  const [auditPromptDraft, setAuditPromptDraft] = useState<string>(String(loop.audit_prompt || DEFAULT_DUAL_AUDIT_PROMPT));
  const [fixPromptDraft, setFixPromptDraft] = useState<string>(String(loop.fix_prompt || DEFAULT_DUAL_FIX_PROMPT));
  const [passMarkerDraft, setPassMarkerDraft] = useState<string>(String(loop.pass_marker || '[AUDIT_PASS]'));
  const [blockedMarkerDraft, setBlockedMarkerDraft] = useState<string>(String(loop.blocked_marker || '[AUDIT_BLOCKED]'));

  // Re-invite / change colleague auditor drafts
  const colleagueOptions = members.filter(m => m.active !== false && String(m.id) !== String(wf.created_by));
  const [inviteMemberId, setInviteMemberId] = useState<string>(String(colleagueOptions[0]?.id || ''));
  const [inviteNote, setInviteNote] = useState<string>('');
  const [launchErr, setLaunchErr] = useState<unknown>(null);

  const loopMeta = LOOP_STATE_META[String(loop.state || 'paused')] || { label: String(loop.state || '未知'), cls: '' };
  const isLoopActive = Boolean(loop.enabled) && ['collaborating', 'waiting_dev', 'waiting_audit', 'waiting_accept'].includes(String(loop.state || ''));
  const inlineHistoryList: Row[] = Array.isArray(loop.history) ? [...loop.history].reverse() : [];
  const historyList: Row[] = fullHistItems ? [...fullHistItems].reverse() : inlineHistoryList;
  const historyTotalCount = Math.max(Number(loop.history_total_count || 0), historyList.length);
  const isColleagueAuditDeclined = Boolean(
    loop.audit_mode === 'colleague'
    && auditBr
    && auditBr.delegation_status === 'none'
    && !auditBr.assignee_member_id,
  );
  async function loadAllHistoryFromServer() {
    setHistLoading(true);
    try {
      const res = await api<Row>(`/tuning/workflows/${wf.id}/dual-history?offset=0&limit=200`);
      if (Array.isArray(res.items)) setFullHistItems(res.items);
    } catch { /* ignore */ } finally {
      setHistLoading(false);
    }
  }
  const totalTok = branches.reduce((acc, b) => acc + Number(b.tokens_used || 0), 0);

  async function openOwnCodexWeb(branchKey: string) {
    setLaunchErr(null);
    try {
      const res = await api<Row>(`/tuning/workflows/${wf.id}/codexweb/launch`, 'POST', { branch_key: branchKey });
      if (res.url) window.open(String(res.url), '_blank', 'noopener,noreferrer');
    } catch (e) {
      setLaunchErr(e);
    }
  }

  const devFullText = String(devBr?.runtime_context_json?.last_full_reply || devBr?.last_summary || '');
  const auditFullText = String(auditBr?.runtime_context_json?.last_full_reply || auditBr?.last_summary || '');
  const switchAgentId = String(switchTarget?.target_agent_id || wf.target_agent_id || 'managed-default');
  const switchCatalogQ = useData(
    switchTarget
      ? `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(switchAgentId)}&workflow_id=${encodeURIComponent(String(wf.id))}&branch_key=${encodeURIComponent(String(switchTarget.branch_key))}&models_only=1`
      : '/tuning/codexweb/catalog?models_only=1',
    Boolean(switchTarget),
    0,
  );

  return (
    <section className="tuning-detail-page" data-testid="dual-audit-workbench">
      <PageHead
        title={wf.title}
        desc={isPeerMode
          ? `⚔️ 双核对抗审计（目标模式 + 实时插消息送审/反馈，审计不耽误开发）· AM·TASK-${wf.task_number} · 归属项目 ${wf.project_name}`
          : `⚔️ 双核对抗审计模式（开发 ⇄ 审计交替闭环）· AM·TASK-${wf.task_number} · 归属项目 ${wf.project_name}`}
        action={
          <div className="row-actions">
            {canManageWorkflow && wf.status !== 'completed' && (
              <>
                {isLoopActive ? (
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    data-testid="dual-btn-pause"
                    onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'pause' }, isPeerMode ? '已暂停双核协同与目标模式' : '已暂停双核对抗审计交替闭环')}
                  >
                    {isPeerMode ? '⏸️ 暂停双核' : '⏸️ 暂停闭环'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    data-testid="dual-btn-resume"
                    onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'resume' }, isPeerMode ? '已恢复双核协同与开发目标模式' : (loop.state === 'max_rounds' ? '已自动追加 3 轮并恢复交替闭环' : '已恢复双核对抗审计闭环'))}
                  >
                    {!isPeerMode && loop.state === 'max_rounds' ? '▶️ +3 轮并继续' : '▶️ 恢复继续'}
                  </button>
                )}
                {!isPeerMode && loop.state !== 'passed' && (
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    data-testid="dual-btn-relay-now"
                    onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'relay_now', force_send: true }, '已立即向对方交接本轮结果')}
                  >
                    📨 立即交接
                  </button>
                )}
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  data-testid="dual-btn-settings"
                  onClick={() => {
                    setDevGoalModeDraft(loop.dev_goal_mode !== false);
                    setMaxRoundsDraft(Number(loop.max_rounds || 5));
                    setAuditPromptDraft(String(loop.audit_prompt || DEFAULT_DUAL_AUDIT_PROMPT));
                    setFixPromptDraft(String(loop.fix_prompt || DEFAULT_DUAL_FIX_PROMPT));
                    setPassMarkerDraft(String(loop.pass_marker || '[AUDIT_PASS]'));
                    setBlockedMarkerDraft(String(loop.blocked_marker || '[AUDIT_BLOCKED]'));
                    setSettingsOpen(v => !v);
                  }}
                >
                  ⚙️ 协议设置
                </button>
                <button
                  type="button"
                  className={`button ${loop.state === 'passed' ? 'primary' : ''}`}
                  disabled={busy}
                  data-testid="dual-btn-complete"
                  onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'complete', note: '确认双核对抗审计成果通过并验收结项' }, '双核对抗审计任务已验收结项')}
                >
                  ✅ 验收结项
                </button>
              </>
            )}
            {!canManageWorkflow && isAuditAcceptedMe && wf.status !== 'completed' && !isPeerMode && loop.state === 'waiting_audit' && (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                data-testid="dual-btn-audit-relay-now"
                onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'relay_now', direction: 'audit_to_dev' }, '已将本轮审计结论交接给开发方')}
              >
                📨 立即提交本轮审计结论
              </button>
            )}
            {canManageWorkflow && wf.status === 'completed' && (
              <button
                type="button"
                className="button"
                disabled={busy}
                data-testid="dual-btn-reopen"
                onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'reopen' }, '已显式重新打开双核对抗审计新一轮')}
              >
                🔄 重新打开新一轮
              </button>
            )}
            {canDeleteWorkflow && (
              <button type="button" className="button" disabled={busy} onClick={() => void onDeleteWorkflow()}>
                删除任务
              </button>
            )}
          </div>
        }
      />

      {notice && <div className="notice-ok" style={{ marginBottom: 10 }}>{notice}</div>}
      <ErrorMessage error={actionErr || launchErr} />

      {/* Dual-Core Status Ribbon */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
          padding: '10px 14px',
          borderRadius: 12,
          border: '1px solid #d9d0f5',
          background: loop.state === 'passed' ? '#f0fdf4' : loop.state === 'blocked' ? '#fef2f2' : '#f8f7ff',
          marginBottom: 12,
        }}
        data-testid="dual-status-ribbon"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`tuning-pill ${loopMeta.cls}`} data-testid="dual-loop-state">{loopMeta.label}</span>
          {isPeerMode ? (
            <>
              <span className="tuning-pill formal" data-testid="dual-loop-round">
                🎯 开发目标模式：{loop.dev_goal_mode !== false ? '已开启' : '未开启'}
              </span>
              <span className="tuning-pill">📨 双边互发 {Number(loop.exchange_count || historyTotalCount)} 次</span>
            </>
          ) : (
            <span className="tuning-pill formal" data-testid="dual-loop-round">第 {loop.round || 1} / {loop.max_rounds || 5} 轮</span>
          )}
          <span className="tuning-pill">Token {fmtTok(totalTok)}</span>
          <span className="tuning-pill">{loop.audit_mode === 'colleague' ? `👥 跨成员互审（开发 @${wf.created_by} ⇄ 审计 @${auditBr?.assignee_member_id || auditBr?.delegation_json?.to_member_id || loop.audit_member_id || '待定'}）` : '⚡ 同账号异构双核互审'}</span>
        </div>
        <div style={{ fontSize: '.82rem', color: '#475569' }} data-testid="dual-loop-summary">
          {loop.last_summary || '双核对抗审计已就绪'}
        </div>
      </div>

      {/* Natural Language Goal Summary + Mid-Flight Dev Goal Editor */}
      {obj.goal_prompt && (
        <div style={{ padding: '10px 14px', borderRadius: 10, border: '1px solid #e5e7eb', background: '#fff', marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <div style={{ fontSize: '.76rem', color: '#6b7280', fontWeight: 600 }}>
              🎯 任务目标与交付要求{loop.goal_updated_at ? `（更新于 ${fmtTime(loop.goal_updated_at)}）` : ''}
            </div>
            {canManageWorkflow && wf.status !== 'completed' && (
              <button
                type="button"
                className="dag-mini-btn"
                disabled={busy}
                data-testid="dual-btn-edit-goal"
                onClick={() => {
                  setGoalDraft(String(obj.goal_prompt || ''));
                  setDualAttsDraft(normalizeGoalAttachments(obj.goal_attachments));
                  setGoalEditOpen(v => !v);
                }}
              >
                {goalEditOpen ? '收起编辑' : '✏️ 修改开发目标'}
              </button>
            )}
          </div>
          {goalEditOpen ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }} data-testid="dual-goal-editor">
              <div className="goal-prompt-composer">
                <textarea
                  rows={4}
                  value={goalDraft}
                  onChange={e => setGoalDraft(e.target.value)}
                  placeholder="修改开发方任务目标，保存后将实时同步至目标模式并插话通知开发方…"
                  data-testid="dual-goal-textarea"
                />
                <GoalAttachmentsBar
                  items={dualAttsDraft}
                  onChange={setDualAttsDraft}
                  disabled={busy}
                  onUploadingChange={setDualAttUploading}
                  testIdPrefix="dual-goal-att"
                  compactHint="可补充或调整交接附件，保存后同步给开发方"
                />
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={busy || dualAttUploading || goalDraft.trim().length < 4}
                  data-testid="dual-goal-save"
                  onClick={() => void onRunControl({
                    action: 'dual_control',
                    sub_action: 'update_goal',
                    goal_prompt: goalDraft.trim(),
                    goal_attachments: toGoalAttachmentPayload(dualAttsDraft),
                  }, '已更新开发目标并实时同步至目标模式').then(() => setGoalEditOpen(false))}
                >
                  {dualAttUploading ? '附件上传中…' : '💾 保存并实时同步给开发方'}
                </button>
                <button type="button" className="button" onClick={() => setGoalEditOpen(false)}>取消</button>
              </div>
            </div>
          ) : (
            <>
              <div style={{ fontSize: '.84rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{String(obj.goal_prompt)}</div>
              <GoalAttachmentsReadonlyList raw={obj.goal_attachments} testId="dual-goal-att-readonly" />
            </>
          )}
        </div>
      )}

      {/* Colleague Auditor Acceptance Card */}
      {isAuditPendingMe && auditBr && (
        <div style={{ marginBottom: 12 }}>
          <DualColleagueAcceptCard wf={wf} auditBranch={auditBr} me={me} busy={busy} onRunControl={onRunControl} />
        </div>
      )}

      {/* Loop Protocol Settings Drawer */}
      {settingsOpen && canManageWorkflow && (
        <div className="reconcile-box" style={{ background: '#faf8ff', borderColor: '#d9d0f5', marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="dual-settings-drawer">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '.88rem' }}>{isPeerMode ? '⚙️ 双核协同协议设置（目标模式 + 插消息）' : '⚙️ 双核交替闭环协议设置'}</strong>
            <button type="button" className="dag-mini-btn" onClick={() => setSettingsOpen(false)}>收起</button>
          </div>
          {isPeerMode ? (
            <label className="checkline">
              <input type="checkbox" checked={devGoalModeDraft} onChange={e => setDevGoalModeDraft(e.target.checked)} />
              <span>🎯 开发方启用目标模式（恢复/重开或更新目标时自动同步 AGY / Codex 目标模式）</span>
            </label>
          ) : (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '.8rem', fontWeight: 600 }}>最大交替轮次：</span>
              <input
                type="number"
                min={Number(loop.round || 1)}
                max={200}
                value={maxRoundsDraft}
                onChange={e => setMaxRoundsDraft(Math.max(Number(loop.round || 1), Math.min(200, Number(e.target.value) || 5)))}
                style={{ width: 84 }}
                data-testid="dual-settings-max-rounds"
              />
              {ROUND_PRESETS.map(n => (
                <button key={n} type="button" className={`dag-mini-btn ${maxRoundsDraft === n ? 'primary' : ''}`} onClick={() => setMaxRoundsDraft(Math.max(Number(loop.round || 1), n))}>
                  {n} 轮
                </button>
              ))}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
            <Field label="兼容审计通过标记">
              <input value={passMarkerDraft} onChange={e => setPassMarkerDraft(e.target.value)} />
            </Field>
            <Field label="兼容硬阻塞标记">
              <input value={blockedMarkerDraft} onChange={e => setBlockedMarkerDraft(e.target.value)} />
            </Field>
          </div>
          <Field label="对抗审计提示词模板（开发 → 审计送审时附带）">
            <textarea rows={4} value={auditPromptDraft} onChange={e => setAuditPromptDraft(e.target.value)} />
          </Field>
          <Field label="开发整改提示词模板（审计 → 开发插话反馈时附带）">
            <textarea rows={2} value={fixPromptDraft} onChange={e => setFixPromptDraft(e.target.value)} />
          </Field>
          <div className="row-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy}
              data-testid="dual-settings-save"
              onClick={() => void onRunControl({
                action: 'dual_control',
                sub_action: 'update',
                dev_goal_mode: devGoalModeDraft,
                max_rounds: maxRoundsDraft,
                audit_prompt: auditPromptDraft,
                fix_prompt: fixPromptDraft,
                pass_marker: passMarkerDraft,
                blocked_marker: blockedMarkerDraft,
              }, '已更新双核对抗审计协议设置').then(() => setSettingsOpen(false))}
            >
              保存协议设置
            </button>
            <button type="button" className="button" onClick={() => setSettingsOpen(false)}>取消</button>
          </div>
        </div>
      )}

      {/* Re-invite / Change Colleague Auditor Drawer */}
      {inviteOpen && canManageWorkflow && auditBr && (
        <div className="reconcile-box" style={{ background: '#f5f8ff', borderColor: '#bfd4fb', marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="dual-invite-drawer">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '.86rem' }}>👥 邀请 / 更换同事担任对抗审计方</strong>
            <button type="button" className="dag-mini-btn" onClick={() => setInviteOpen(false)}>收起</button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
            <Field label="选择同事成员账号">
              <select value={inviteMemberId} onChange={e => setInviteMemberId(e.target.value)} data-testid="dual-reinvite-member">
                {colleagueOptions.map(m => (
                  <option key={m.id} value={m.id}>{m.name} (@{m.id})</option>
                ))}
              </select>
            </Field>
            <Field label="审计邀请说明（可选）">
              <input value={inviteNote} onChange={e => setInviteNote(e.target.value)} placeholder="请帮我严格核查实现边界与实测口径" />
            </Field>
          </div>
          <div className="row-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || !inviteMemberId}
              data-testid="dual-reinvite-submit"
              onClick={() => void onRunControl({
                action: 'delegate_branch',
                branch_key: 'audit',
                to_member_id: inviteMemberId,
                mode: 'assign',
                note: inviteNote.trim() || '邀请您担任本双核对抗审计任务的独立审计方',
              }, `已向同事 @${inviteMemberId} 发出对抗审计邀请`).then(() => { setInviteOpen(false); setInviteNote(''); })}
            >
              发送审计邀请
            </button>
            <button type="button" className="button" onClick={() => setInviteOpen(false)}>取消</button>
          </div>
        </div>
      )}

      {/* Main Two-Role Stage: Developer <-> Adversarial Auditor */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))', gap: 12, marginBottom: 14 }}>
        {/* Left Card: Developer (dev) */}
        {devBr && (
          <div
            style={{
              border: loop.state === 'waiting_dev' ? '2px solid #4f46e5' : '1px solid #e2e8f0',
              borderRadius: 12,
              background: '#fff',
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              minWidth: 0,
            }}
            data-testid="dual-card-dev"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="tuning-pill formal">💻 开发方</span>
                <strong>@{wf.created_by}</strong>
                <span className="tuning-pill">
                  {devBr.target_agent_name || wf.target_agent_name || '默认实例'} · {HARNESS_LABELS[devBr.harness] || devBr.harness}
                  {devBr.llm_model ? ` · ${devBr.llm_model}${devBr.reasoning_effort ? ` (${formatEffortLabel(devBr.reasoning_effort)})` : ''}` : ''}
                </span>
                <Badge value={devBr.status === 'running' ? 'in_progress' : devBr.status === 'completed' ? 'accepted' : 'open'} />
                <span className="muted" style={{ fontSize: '.76rem' }}>{fmtTok(Number(devBr.tokens_used || 0))} tok</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {canEditDev && wf.status !== 'completed' && (
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={busy}
                    data-testid="dual-dev-switch-btn"
                    onClick={() => openBranchSwitch(devBr)}
                  >
                    🔀 切换 Harness / 模型
                  </button>
                )}
                {isDevOwner && (
                  <button type="button" className="dag-mini-btn" onClick={() => void openOwnCodexWeb('dev')}>
                    打开会话 ↗
                  </button>
                )}
              </div>
            </div>

            <div style={{ fontSize: '.77rem', color: '#64748b' }}>
              目录：{devBr.runtime_context_json?.session_project_path || devBr.project_path}
              {isPeerMode && loop.state === 'collaborating' && (
                <strong style={{ color: '#4f46e5', marginLeft: 8 }}>
                  ● {loop.dev_goal_mode !== false ? '目标模式持续推进中（送审不阻塞）' : '实时协同推进中'}
                </strong>
              )}
              {!isPeerMode && loop.state === 'waiting_dev' && <strong style={{ color: '#4f46e5', marginLeft: 8 }}>● 当前执笔开发 / 整改中</strong>}
            </div>

            <div style={{ border: '1px solid #eef2f7', borderRadius: 8, padding: '10px 12px', background: '#f8fafc', maxHeight: expandedDev ? 'none' : 240, overflowY: 'auto' }}>
              {devFullText ? (
                <MarkdownDocument source={devFullText} />
              ) : (
                <div className="muted" style={{ fontSize: '.8rem' }}>等待开发方产出本轮交付内容…</div>
              )}
            </div>
            {devFullText.length > 260 && (
              <button type="button" className="dag-mini-btn" style={{ alignSelf: 'flex-start' }} onClick={() => setExpandedDev(v => !v)}>
                {expandedDev ? '收起开发输出' : '展开全部开发输出'}
              </button>
            )}

            {canEditDev && wf.status !== 'completed' && (
              <div style={{ display: 'flex', gap: 6, marginTop: 'auto', flexWrap: 'wrap' }}>
                <input
                  value={devNudge}
                  onChange={e => setDevNudge(e.target.value)}
                  placeholder={isPeerMode ? '直接给开发方实时插话，或填里程碑摘要点「插消息送审」…' : '可选：直接给开发方发送补充要求或人工决策…'}
                  style={{ flex: 1, minWidth: 160, height: 32, fontSize: '.8rem' }}
                  data-testid="dual-dev-nudge-input"
                />
                <button
                  type="button"
                  className="button"
                  style={{ height: 32, fontSize: '.78rem' }}
                  disabled={busy || devNudge.trim().length < 2}
                  data-testid="dual-dev-nudge-send"
                  onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'nudge', target: 'dev', prompt: devNudge.trim() }, '已向开发方实时插话发送指令').then(() => setDevNudge(''))}
                >
                  💬 插话给开发
                </button>
                {isPeerMode && (
                  <button
                    type="button"
                    className="button primary"
                    style={{ height: 32, fontSize: '.78rem' }}
                    disabled={busy || (devNudge.trim().length < 2 && devFullText.trim().length < 2)}
                    data-testid="dual-dev-peer-submit"
                    title="无需开发方停机，将输入框内容（或开发方最新产出）立即插消息送审给审计方"
                    onClick={() => {
                      const msg = devNudge.trim() || devFullText.trim();
                      void onRunControl({
                        action: 'dual_control',
                        sub_action: 'send_peer',
                        to: 'audit',
                        steer: true,
                        message: msg,
                      }, '已实时插消息送审给审计方（开发方继续推进不阻塞）').then(() => setDevNudge(''));
                    }}
                  >
                    📤 插消息送审
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Right Card: Adversarial Auditor (audit) */}
        {auditBr && (
          <div
            style={{
              border: loop.state === 'waiting_audit' ? '2px solid #7c3aed' : '1px solid #e2e8f0',
              borderRadius: 12,
              background: '#fff',
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              minWidth: 0,
            }}
            data-testid="dual-card-audit"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="tuning-pill overlay">🛡️ 对抗审计方</span>
                <strong>
                  {auditBr.delegation_status === 'pending_acceptance'
                    ? `待 @${auditBr.delegation_json?.to_member_id || loop.audit_member_id} 接收`
                    : isColleagueAuditDeclined
                      ? '未绑定（同事已拒绝/撤回）'
                      : auditBr.assignee_member_id
                        ? `同事 @${auditBr.assignee_member_id}`
                        : `同账号异构核 (@${wf.created_by})`}
                </strong>
                <span className="tuning-pill">
                  {auditBr.target_agent_name || (auditBr.delegation_status === 'pending_acceptance' || isColleagueAuditDeclined ? '待绑定实例' : wf.target_agent_name || '默认实例')} · {HARNESS_LABELS[auditBr.harness] || auditBr.harness}
                  {auditBr.llm_model ? ` · ${auditBr.llm_model}${auditBr.reasoning_effort ? ` (${formatEffortLabel(auditBr.reasoning_effort)})` : ''}` : ''}
                </span>
                {auditBr.delegation_status === 'pending_acceptance' ? (
                  <span className="tuning-pill warn">等待同事接收</span>
                ) : isColleagueAuditDeclined ? (
                  <span className="tuning-pill danger" data-testid="dual-audit-declined-pill">同事已拒绝·待重邀</span>
                ) : (
                  <Badge value={auditBr.status === 'running' ? 'in_progress' : auditBr.status === 'completed' ? 'accepted' : 'open'} />
                )}
                <span className="muted" style={{ fontSize: '.76rem' }}>{fmtTok(Number(auditBr.tokens_used || 0))} tok</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {canEditAudit && wf.status !== 'completed' && auditBr.delegation_status !== 'pending_acceptance' && (
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={busy}
                    data-testid="dual-audit-switch-btn"
                    onClick={() => openBranchSwitch(auditBr)}
                  >
                    🔀 切换 Harness / 模型
                  </button>
                )}
                {canManageWorkflow && wf.status !== 'completed' && (
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={busy}
                    data-testid="dual-audit-invite-btn"
                    onClick={() => setInviteOpen(v => !v)}
                  >
                    👥 {auditBr.assignee_member_id || auditBr.delegation_status === 'pending_acceptance' ? '更换审计同事' : '邀请同事审计'}
                  </button>
                )}
                {isAuditAcceptedMe && auditBr.delegation_status !== 'pending_acceptance' ? (
                  <button type="button" className="dag-mini-btn" onClick={() => void openOwnCodexWeb('audit')}>
                    打开我的会话 ↗
                  </button>
                ) : auditBr.assignee_member_id && auditBr.assignee_member_id !== myId ? (
                  <span className="tuning-pill" title="隐私保护：仅审计同事本人可进入其 CodexWeb">🔒 仅 @{auditBr.assignee_member_id} 本人可进</span>
                ) : null}
              </div>
            </div>

            <div style={{ fontSize: '.77rem', color: '#64748b' }}>
              目录：{auditBr.runtime_context_json?.session_project_path || auditBr.project_path}
              {loop.state === 'waiting_audit' && <strong style={{ color: '#7c3aed', marginLeft: 8 }}>● 当前执笔对抗审计中</strong>}
            </div>

            {isColleagueAuditDeclined && canManageWorkflow && wf.status !== 'completed' && (
              <div
                className="reconcile-box"
                style={{ background: '#fff7ed', borderColor: '#fdba74', padding: '8px 10px', fontSize: '.79rem', display: 'flex', flexDirection: 'column', gap: 6 }}
                data-testid="dual-audit-declined-banner"
              >
                <div>
                  <strong>⚠️ 审计同事已拒绝或撤回邀请</strong>（当前不会自动回落到本人默认实例以同事名义通过审计）。请选择重新邀请同事，或显式切换为「同账号双核互审」。
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="button small primary" disabled={busy} onClick={() => setInviteOpen(true)}>
                    👥 重新邀请审计同事
                  </button>
                  <button
                    type="button"
                    className="button small"
                    disabled={busy}
                    data-testid="dual-switch-self-audit-btn"
                    onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'switch_audit_mode', audit_mode: 'self' }, '已显式切换为同账号双核互审模式')}
                  >
                    🔄 显式切换为同账号互审
                  </button>
                </div>
              </div>
            )}

            <div style={{ border: '1px solid #eef2f7', borderRadius: 8, padding: '10px 12px', background: '#faf8ff', maxHeight: expandedAudit ? 'none' : 240, overflowY: 'auto' }}>
              {auditFullText ? (
                <MarkdownDocument source={auditFullText} />
              ) : (
                <div className="muted" style={{ fontSize: '.8rem' }}>
                  {auditBr.delegation_status === 'pending_acceptance'
                    ? '等待受邀同事接收审计邀请后，开发方送审的里程碑将自动送达其 CodexWeb 开始独立对抗审计（开发方持续推进不阻塞）。'
                    : isPeerMode
                      ? '等待开发方调用 tuning_dual_send(to="audit") 里程碑送审，或点击左侧「📤 插消息送审」手动触发独立审计…'
                      : '等待开发方完成本轮交付后自动转交审计…'}
                </div>
              )}
            </div>
            {auditFullText.length > 260 && (
              <button type="button" className="dag-mini-btn" style={{ alignSelf: 'flex-start' }} onClick={() => setExpandedAudit(v => !v)}>
                {expandedAudit ? '收起审计输出' : '展开全部审计输出'}
              </button>
            )}

            {canEditAudit && wf.status !== 'completed' && auditBr.delegation_status !== 'pending_acceptance' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 'auto' }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <input
                    value={auditNudge}
                    onChange={e => setAuditNudge(e.target.value)}
                    placeholder={isPeerMode ? '给审计方插话补充核查项，或输入审计意见实时发给开发方…' : '可选：向审计方追加重点核查项或对抗测试维度…'}
                    style={{ flex: 1, minWidth: 160, height: 32, fontSize: '.8rem' }}
                    data-testid="dual-audit-nudge-input"
                  />
                  <button
                    type="button"
                    className="button"
                    style={{ height: 32, fontSize: '.78rem' }}
                    disabled={busy || auditNudge.trim().length < 2}
                    data-testid="dual-audit-nudge-send"
                    onClick={() => void onRunControl({ action: 'dual_control', sub_action: 'nudge', target: 'audit', prompt: auditNudge.trim() }, '已向审计方实时插话发送指令').then(() => setAuditNudge(''))}
                  >
                    💬 插话给审计
                  </button>
                </div>
                {isPeerMode && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy || (auditNudge.trim().length < 2 && auditFullText.trim().length < 2)}
                      data-testid="dual-audit-peer-fix"
                      onClick={() => void onRunControl({
                        action: 'dual_control',
                        sub_action: 'send_peer',
                        to: 'dev',
                        verdict: 'fix',
                        steer: true,
                        message: auditNudge.trim() || auditFullText.trim(),
                      }, '已将审计整改意见实时插话发给开发方').then(() => setAuditNudge(''))}
                    >
                      🔧 插话打回开发
                    </button>
                    <button
                      type="button"
                      className="dag-mini-btn primary"
                      disabled={busy}
                      data-testid="dual-audit-peer-pass"
                      onClick={() => void onRunControl({
                        action: 'dual_control',
                        sub_action: 'send_peer',
                        to: 'dev',
                        verdict: 'pass',
                        steer: true,
                        message: auditNudge.trim() || auditFullText.trim() || '独立核查无异议，确认审计通过。',
                      }, '已登记审计通过并通知开发方收敛').then(() => setAuditNudge(''))}
                    >
                      ✅ 确认通过
                    </button>
                    <button
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy || (auditNudge.trim().length < 2 && auditFullText.trim().length < 2)}
                      data-testid="dual-audit-peer-blocked"
                      onClick={() => void onRunControl({
                        action: 'dual_control',
                        sub_action: 'send_peer',
                        to: 'dev',
                        verdict: 'blocked',
                        steer: true,
                        message: auditNudge.trim() || auditFullText.trim(),
                      }, '已标记硬阻塞并通知开发方与负责人').then(() => setAuditNudge(''))}
                    >
                      🚫 标记硬阻塞
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Inline Harness / Model switch drawer for dev or audit */}
      {switchTarget && (
        <div
          className="reconcile-box"
          style={{ background: '#f5f8ff', borderColor: '#bfd4fb', marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8 }}
          data-testid={`dual-switch-drawer-${switchTarget.branch_key}`}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '.86rem', color: '#1e3a8a' }}>
              🔀 切换「{switchTarget.branch_key === 'dev' ? '开发方' : '对抗审计方'}」Harness / 模型（无感交接上下文）
            </strong>
            <button type="button" className="dag-mini-btn" onClick={() => setSwitchTarget(null)}>收起</button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 8 }}>
            <Field label="切换至 Harness">
              <select
                value={swHarness}
                data-testid="dual-switch-harness"
                onChange={e => {
                  setSwHarness(e.target.value as 'codex' | 'agy' | 'dsh');
                  setSwProvider('');
                  setSwModel('');
                  setSwEffort('');
                }}
              >
                <option value="codex">Codex (GPT)</option>
                <option value="agy">Antigravity (AGY)</option>
                <option value="dsh">DSH (DeepSeek)</option>
              </select>
            </Field>
            <Field label="切换原因">
              <select value={swReason} onChange={e => setSwReason(e.target.value)}>
                <option value="quota_exhausted">旧 Agent 额度 / 余额不足（无感续接）</option>
                <option value="breakthrough">遇到瓶颈寻求突破（洁净视角交接）</option>
                <option value="manual">手动切换</option>
              </select>
            </Field>
          </div>
          <HarnessModelEffortPicker
            harness={swHarness}
            modelsByHarness={switchCatalogQ.data?.models_by_harness || {}}
            model={swModel}
            effort={swEffort}
            loading={switchCatalogQ.isLoading}
            sourceNote={switchCatalogQ.data?.instance?.name ? `来自「${switchCatalogQ.data.instance.name}」` : ''}
            disabled={busy}
            testIdPrefix="dual-switch-picker"
            onChange={next => {
              setSwProvider(next.llm_provider);
              setSwModel(next.llm_model);
              setSwEffort(next.reasoning_effort);
            }}
          />
          <Field label="补充交接说明（可选）">
            <input value={swNote} onChange={e => setSwNote(e.target.value)} placeholder="例如：原 DSH 余额不足，切到 Codex 继续本轮" />
          </Field>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.79rem', color: '#1f2937' }}>
            <input
              type="checkbox"
              checked={swAutoResume}
              disabled={busy || wf.status === 'paused'}
              data-testid="dual-switch-auto-resume"
              onChange={e => setSwAutoResume(e.target.checked)}
            />
            <span>切换完成后立即用新 Harness 接续当前轮次（取消勾选则会暂挂当前轮次，需手动点「恢复继续」）</span>
          </label>
          <div className="row-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy}
              data-testid="dual-switch-confirm"
              onClick={() => void onRunControl({
                action: 'handoff_harness',
                branch_key: switchTarget.branch_key,
                to_harness: swHarness,
                llm_provider: swProvider,
                llm_model: swModel,
                reasoning_effort: swEffort,
                reason_code: swReason,
                reason: swNote.trim() || (swReason === 'quota_exhausted' ? '旧 Agent 额度/余额不足，切换 Harness 无感续跑' : '手动切换 Harness / 模型'),
                auto_resume: wf.status === 'paused' ? false : swAutoResume,
              }, `已将${switchTarget.branch_key === 'dev' ? '开发方' : '对抗审计方'}切换为 ${HARNESS_LABELS[swHarness]}${swModel ? ` (${swModel})` : ''}${wf.status !== 'paused' && swAutoResume ? ' 并立即接续当前轮次' : '（当前已暂挂，点击恢复即可继续）'}`).then(() => setSwitchTarget(null))}
            >
              确认切换
            </button>
            <button type="button" className="button" onClick={() => setSwitchTarget(null)}>取消</button>
          </div>
        </div>
      )}

      {/* Bottom Tabs: Relay History / Audit Events / Optional Pool */}
      <Panel
        title={isPeerMode ? '双边插消息送审与反馈记录' : '双核交替记录与审计日志'}
        aside={
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className={`dag-mini-btn ${tab === 'history' ? 'primary' : ''}`} onClick={() => setTab('history')} data-testid="dual-tab-history">
              {isPeerMode ? `双边互发记录 (${historyTotalCount})` : `交替交接记录 (${historyTotalCount})`}
            </button>
            <button type="button" className={`dag-mini-btn ${tab === 'events' ? 'primary' : ''}`} onClick={() => setTab('events')} data-testid="dual-tab-events">
              事件日志 ({events.length})
            </button>
            {Array.isArray(wf.candidate_resources_json) && wf.candidate_resources_json.length > 0 && (
              <button type="button" className={`dag-mini-btn ${tab === 'pool' ? 'primary' : ''}`} onClick={() => setTab('pool')}>
                共享算力池 ({pool.filter(p => p.workflow_id === wf.id).length}/{pool.length})
              </button>
            )}
          </div>
        }
      >
        {tab === 'history' && (
          historyList.length === 0 ? (
            <div className="muted" style={{ fontSize: '.84rem', padding: '10px 2px' }}>
              {isPeerMode
                ? '尚无双边送审/反馈记录。开发方达到阶段里程碑调用 tuning_dual_send(to="audit") 或人工点击「📤 插消息送审」后，所有送审与实时插话反馈将按时间线完整留档。'
                : '尚无交替交接记录。开发方完成第 1 轮交付后，系统将自动在此记录每一轮「开发 → 审计」与「审计 → 整改 / 通过」完整对照。'}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="dual-history-list">
              {historyTotalCount > historyList.length && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '.78rem', padding: '6px 10px', background: '#f8fafc', borderRadius: 8 }}>
                  <span>当前展示最近 {historyList.length} 条，共 {historyTotalCount} 条完整轮次记录。</span>
                  <button type="button" className="dag-mini-btn" disabled={histLoading} data-testid="dual-load-full-history" onClick={() => void loadAllHistoryFromServer()}>
                    {histLoading ? '加载中…' : '📜 加载全部历史全文'}
                  </button>
                </div>
              )}
              {historyList.map((item, idx) => {
                const isDevToAudit = item.from === 'dev';
                const verdictPill = item.verdict === 'passed'
                  ? <span className="tuning-pill overlay">✅ 审计通过</span>
                  : item.verdict === 'blocked'
                    ? <span className="tuning-pill danger">🚫 硬阻塞</span>
                    : item.from === 'audit'
                      ? <span className="tuning-pill warn">🔧 {item.steer ? '实时插话整改' : '打回整改'}</span>
                      : <span className="tuning-pill formal">📤 {isPeerMode ? '里程碑送审' : '交付送审'}</span>;
                const isOpen = expandedHistIdx === idx;
                return (
                  <div key={`${item.entry_id || item.round}-${item.from}-${item.at || idx}`} style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: '10px 12px', background: '#fff' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="tuning-pill">{isPeerMode ? `#${item.round || idx + 1}` : `第 ${item.round} 轮`}</span>
                        <strong>{isDevToAudit ? '💻 开发方 ──▶ 🛡️ 审计方' : '🛡️ 审计方 ──▶ 💻 开发方'}</strong>
                        {verdictPill}
                        {item.steer && <span className="tuning-pill">⚡ 实时插话</span>}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="muted" style={{ fontSize: '.76rem' }}>{fmtTime(item.at)}</span>
                        {item.full_text && (
                          <button type="button" className="dag-mini-btn" onClick={() => setExpandedHistIdx(isOpen ? null : idx)}>
                            {isOpen ? '收起全文' : '展开全文'}
                          </button>
                        )}
                      </div>
                    </div>
                    {isOpen && item.full_text ? (
                      <div style={{ paddingTop: 6, borderTop: '1px solid #f1f5f9' }}>
                        <MarkdownDocument source={String(item.full_text)} />
                      </div>
                    ) : (
                      <div style={{ fontSize: '.82rem', color: '#475569', whiteSpace: 'pre-wrap' }}>{item.snippet || '（无摘要）'}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        )}

        {tab === 'events' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {events.slice(0, 60).map(ev => (
              <div key={ev.id} style={{ padding: '6px 10px', borderBottom: '1px solid #f1f5f9', fontSize: '.81rem', display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <span className="tuning-pill" style={{ marginRight: 6 }}>{ev.branch_key || 'dual'}</span>
                  <span>{ev.title}</span>
                </div>
                <span className="muted" style={{ fontSize: '.75rem' }}>{fmtTime(ev.created_at)}</span>
              </div>
            ))}
          </div>
        )}

        {tab === 'pool' && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(wf.candidate_resources_json || []).map((c: Row) => (
              <span key={c.node} className="tuning-pill formal">{c.label} ({c.node})</span>
            ))}
          </div>
        )}
      </Panel>
    </section>
  );
}
