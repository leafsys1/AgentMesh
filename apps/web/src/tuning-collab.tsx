import { useEffect, useState, type FormEvent } from 'react';
import { ErrorMessage, Field, api, useData, type Identity, type Row } from './core';
import { HARNESS_LABELS, HarnessModelEffortPicker, formatEffortLabel, type ModelsByHarness } from './tuning-subtask';
import { MarkdownDocument } from './markdown-document';

const AM_CATEGORY_PATHS = {
  inference: 'projects/AM-推理框架调优',
  operator: 'projects/AM-算子调优',
  oversight: 'projects/AM-独立监管审计',
};

function inferAmCategoryPath(role?: string, track?: string, kind?: string): string {
  if (kind === 'oversight' || role === 'overseer') return AM_CATEGORY_PATHS.oversight;
  if (role === 'operator' || track === 'track_fast' || track === 'standalone_op') return AM_CATEGORY_PATHS.operator;
  return AM_CATEGORY_PATHS.inference;
}

function buildTaskSubdirPreview(taskNumber?: number | string | null, workflowTitle?: string): string {
  const num = taskNumber != null && Number.isFinite(Number(taskNumber)) ? `TASK-${Number(taskNumber)}` : 'TASK';
  const cleaned = String(workflowTitle || '')
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.\s]+|[-.\s]+$/g, '');
  const slug = Array.from(cleaned).slice(0, 36).join('').replace(/[-.\s]+$/g, '');
  return slug ? `${num}-${slug}` : num;
}

const DEFAULT_OVERSIGHT_SKILLS = [
  'agent-led-inference-tuner',
  'inference-reproduction',
  'inference-request-trace',
  'inference-kb',
];

const FOCUS_LABELS: Record<string, string> = {
  plan_critique: '目标与计划批判',
  efficiency_correction: '低效/钻牛角尖纠偏',
  evidence_audit: '成果真实性与严谨性核查',
  adversarial_test: '边界条件与稳定性对抗测试',
};

const SEVERITY_LABELS: Record<string, { label: string; cls: string }> = {
  blocker: { label: '阻断级 · 拦截送审', cls: 'danger' },
  warning: { label: '纠偏警告', cls: 'warn' },
  advice: { label: '改进建议', cls: 'formal' },
};

const FINDING_STATUS_LABELS: Record<string, string> = {
  open: '待主控回应',
  acknowledged: '主控已回应 · 待监管复核',
  resolved: '监管已闭环',
  dismissed: '监管已撤回',
};

const OVERSEER_SWITCH_REASONS = [
  { value: 'quota_exhausted', label: '旧 Agent 额度 / 余额不足（无感续接上下文）' },
  { value: 'breakthrough', label: '遇到瓶颈寻求突破（洁净视角交接，防旧定势污染）' },
  { value: 'gateway_error', label: '原 Harness 连接或执行异常' },
  { value: 'manual', label: '手动切换 Harness / 模型' },
];

function SwitchOverseerRuntimeBox({
  wfId,
  workflowStatus,
  ov,
  isOwnOverseer,
  myAgents,
  busy,
  onSubmit,
  onClose,
}: {
  wfId: string;
  workflowStatus: string;
  ov: Row;
  isOwnOverseer: boolean;
  myAgents: Row[];
  busy: boolean;
  onSubmit: (body: Record<string, unknown>, okMsg: string) => Promise<void>;
  onClose: () => void;
}) {
  const isWorkflowPaused = workflowStatus === 'paused';
  const autoState: Row = ov.auto_state_json || {};
  const receipt: Row = ov.last_review_receipt_json || {};
  const curHarness = (ov.harness === 'codex' || ov.harness === 'agy' || ov.harness === 'dsh') ? ov.harness : 'dsh';
  const defaultNextHarness: 'dsh' | 'codex' | 'agy' = curHarness === 'dsh' ? 'codex' : curHarness;
  const [agentId, setAgentId] = useState<string>(String(ov.agent_id || ''));
  const [harness, setHarness] = useState<'dsh' | 'codex' | 'agy'>(defaultNextHarness);
  const [llmProvider, setLlmProvider] = useState<string>(String(autoState.llm_provider || ''));
  const [llmModel, setLlmModel] = useState<string>(String(autoState.llm_model || ''));
  const [effort, setEffort] = useState<string>(String(autoState.reasoning_effort || ''));
  const [reason, setReason] = useState<string>('quota_exhausted');
  const [note, setNote] = useState<string>('');
  const [triggerNow, setTriggerNow] = useState<boolean>(() => !isWorkflowPaused && Boolean(receipt.verdict_missing || Number(receipt.tokens_delta || 0) === 0));
  const effectiveTriggerNow = isWorkflowPaused ? false : triggerNow;

  const targetAgentForModels = agentId || String(ov.agent_id || '');
  const catalogQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(targetAgentForModels)}&workflow_id=${encodeURIComponent(wfId)}&overseer_id=${encodeURIComponent(String(ov.id))}&models_only=1`,
    Boolean(targetAgentForModels),
    0,
  );
  const modelsByHarness: ModelsByHarness = catalogQ.data?.models_by_harness || {};

  return (
    <div
      className="reconcile-box"
      style={{ background: '#f5f8ff', borderColor: '#bfd4fb', display: 'flex', flexDirection: 'column', gap: 8 }}
      data-testid={`overseer-switch-panel-${ov.id}`}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '.84rem', color: '#1e3a8a' }}>
          🔀 无感切换监管 Harness / 模型 · @{ov.overseer_member_id}（免解绑，保留全部历史审查记录）
        </strong>
        <button type="button" className="dag-mini-btn" onClick={onClose}>收起</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 8 }}>
        <Field
          label="目标 CodexWeb 实例"
          hint={isOwnOverseer ? '可切换您名下其他托管/外部 CodexWeb 实例' : `隐私授权边界：仅在 @${ov.overseer_member_id} 已授权的当前实例内切换 Harness/模型`}
        >
          {isOwnOverseer && myAgents.length > 0 ? (
            <select
              aria-label="目标 CodexWeb 实例"
              data-testid={`overseer-switch-agent-${ov.id}`}
              value={agentId}
              onChange={e => {
                setAgentId(e.target.value);
                setLlmModel('');
                setEffort('');
              }}
            >
              {myAgents.map(a => (
                <option key={a.id} value={a.id}>{a.name} ({a.kind === 'managed' ? '托管' : '外部'})</option>
              ))}
            </select>
          ) : (
            <input readOnly value={`${ov.agent_name}（${ov.agent_kind === 'managed' ? '托管' : '外部'} · 已授权）`} />
          )}
        </Field>
        <Field label="切换至 Harness" hint={`当前：${HARNESS_LABELS[curHarness] || curHarness}`}>
          <select
            aria-label="切换至 Harness"
            data-testid={`overseer-switch-harness-${ov.id}`}
            value={harness}
            onChange={e => {
              const nextH = e.target.value as 'dsh' | 'codex' | 'agy';
              setHarness(nextH);
              setLlmProvider('');
              setLlmModel('');
              setEffort('');
            }}
          >
            <option value="codex">Codex（推荐·独立代码与实测审计）</option>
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
        sourceNote={catalogQ.data?.instance?.name ? `来自「${catalogQ.data.instance.name}」` : ''}
        disabled={busy}
        testIdPrefix={`overseer-switch-picker-${ov.id}`}
        onChange={next => {
          setLlmProvider(next.llm_provider);
          setLlmModel(next.llm_model);
          setEffort(next.reasoning_effort);
        }}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
        <Field label="切换原因（决定交接上下文策略）">
          <select
            aria-label="切换原因"
            data-testid={`overseer-switch-reason-${ov.id}`}
            value={reason}
            onChange={e => setReason(e.target.value)}
          >
            {OVERSEER_SWITCH_REASONS.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </Field>
        <Field label="补充交接说明（可选）">
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="例如：DSH 余额不足，切到 Codex 继续核查 64K 性能证据"
          />
        </Field>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.79rem', color: isWorkflowPaused ? '#64748b' : '#1f2937' }}>
        <input
          type="checkbox"
          checked={effectiveTriggerNow}
          disabled={busy || isWorkflowPaused}
          data-testid={`overseer-switch-trigger-now-${ov.id}`}
          onChange={e => setTriggerNow(e.target.checked)}
        />
        <span>
          {isWorkflowPaused
            ? '切换完成后暂不派发审查（工作流当前已暂停，恢复运行后生效）'
            : '切换完成后立即用新 Harness 补跑一轮独立审查'}
        </span>
      </label>

      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy}
          data-testid={`overseer-switch-submit-${ov.id}`}
          onClick={() => void onSubmit(
            {
              action: 'switch_overseer_runtime',
              overseer_id: ov.id,
              harness,
              ...(isOwnOverseer && agentId ? { agent_id: agentId } : {}),
              llm_provider: llmProvider,
              llm_model: llmModel,
              reasoning_effort: effort,
              switch_reason: reason,
              switch_note: note.trim(),
              trigger_review_now: effectiveTriggerNow,
            },
            `已将 @${ov.overseer_member_id} 的监管通道切换为 ${HARNESS_LABELS[harness]}${llmModel ? ` (${llmModel})` : ''}${effectiveTriggerNow ? ' 并已唤起新一轮审查' : isWorkflowPaused ? '（工作流已暂停，暂未派发新审查，恢复运行后生效）' : ''}`,
          )}
        >
          确认切换并交接
        </button>
        <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
      </div>
    </div>
  );
}

/**
 * Live CodexWeb Project selector + Skill freshness preflight checker for colleague acceptance.
 * Shows existing projects on the colleague's chosen CodexWeb, allows creating/binding a target Project,
 * and previews which missing/outdated Skills will be auto-installed / auto-overwritten upon accept.
 */
function ProjectSkillReadinessPicker({
  agentId,
  defaultProjectPath,
  taskSubdir = '',
  requiredSkills,
  projectPath,
  onProjectPathChange,
  disabled,
  testIdPrefix,
}: {
  agentId: string;
  defaultProjectPath: string;
  taskSubdir?: string;
  requiredSkills: string[];
  projectPath: string;
  onProjectPathChange: (nextPath: string) => void;
  disabled: boolean;
  testIdPrefix: string;
}) {
  const [customMode, setCustomMode] = useState(false);
  const [readiness, setReadiness] = useState<Row | null>(null);
  const [loading, setLoading] = useState(false);
  const skillsCsv = requiredSkills.filter(Boolean).join(',');
  const effectivePath = (projectPath || defaultProjectPath || AM_CATEGORY_PATHS.inference).trim();
  const isAmTarget = effectivePath.startsWith('projects/AM-') || effectivePath.startsWith('AM-');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const qs = new URLSearchParams({
      agent_id: agentId || 'managed-default',
      project_path: effectivePath,
      skills: skillsCsv,
      ...(taskSubdir && isAmTarget ? { task_subdir: taskSubdir } : {}),
    });
    api<Row>(`/tuning/codexweb/readiness?${qs.toString()}`)
      .then(res => { if (alive) setReadiness(res); })
      .catch(() => { if (alive) setReadiness(null); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [agentId, effectivePath, skillsCsv, taskSubdir, isAmTarget]);

  const projects: Row[] = Array.isArray(readiness?.projects) ? readiness.projects : [];
  const hasRecommended = projects.some(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === defaultProjectPath);
  const hasEffective = projects.some(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === effectivePath);
  const missingSkills: string[] = Array.isArray(readiness?.missing_skills) ? readiness.missing_skills : [];
  const outdatedSkills: string[] = Array.isArray(readiness?.outdated_skills) ? readiness.outdated_skills : [];
  const readyCount = Number(readiness?.ready_count || 0);
  const totalSkills = requiredSkills.length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid={`${testIdPrefix}-readiness-box`}>
      <div style={{ display: 'grid', gridTemplateColumns: customMode ? '1fr 1.2fr' : '1fr', gap: 8 }}>
        <Field label="关联 CodexWeb 大类 Project（同名 AM- 自动复用，并在其下建任务子目录）">
          <select
            name="accept_project_path"
            data-testid={`${testIdPrefix}-project-select`}
            value={customMode ? '__custom__' : effectivePath}
            disabled={disabled}
            onChange={e => {
              const v = e.target.value;
              if (v === '__custom__') {
                setCustomMode(true);
              } else {
                setCustomMode(false);
                onProjectPathChange(v);
              }
            }}
          >
            {!hasRecommended && (
              <option value={defaultProjectPath}>
                ✨ 自动新建/复用统一大类 Project：{defaultProjectPath}
              </option>
            )}
            {!hasEffective && effectivePath !== defaultProjectPath && (
              <option value={effectivePath}>✨ 自动新建 Project：{effectivePath}</option>
            )}
            {projects.map(p => (
              <option key={p.id || p.path} value={p.path}>
                📁 {p.name} ({p.path})
              </option>
            ))}
            <option value="__custom__">✏️ 自定义新建 Project 路径…</option>
          </select>
        </Field>
        {customMode && (
          <Field label="自定义新 Project 相对路径">
            <input
              value={projectPath}
              disabled={disabled}
              data-testid={`${testIdPrefix}-project-custom-input`}
              onChange={e => onProjectPathChange(e.target.value)}
              placeholder="例如：projects/AM-推理框架调优"
            />
          </Field>
        )}
      </div>

      <div
        style={{
          fontSize: '.76rem',
          padding: '6px 9px',
          borderRadius: 8,
          background: !readiness
            ? '#f6f5fa'
            : !readiness.reachable
              ? '#fff8ed'
              : readiness.needs_bootstrap
                ? '#f4f0ff'
                : '#eefaf3',
          border: `1px solid ${!readiness ? '#e3dfef' : !readiness.reachable ? '#f0d7a0' : readiness.needs_bootstrap ? '#cbbdf5' : '#bce6cb'}`,
          color: '#2c2444',
        }}
        data-testid={`${testIdPrefix}-skill-readiness`}
      >
        {loading && !readiness ? (
          <span>正在探测目标 CodexWeb 的 Project 与 Skill 版本…</span>
        ) : !readiness || !readiness.reachable ? (
          <span>🛰️ 远端 CodexWeb 暂不可直连探测；接收后将自动注入首轮 A2A 环境自举指令，指挥该 CodexWeb 复用/创建 <code>{effectivePath}</code>{isAmTarget && taskSubdir ? <> 及任务子目录 <code>{taskSubdir}</code></> : null} 并安装/覆盖升级 {totalSkills} 个必需 Skill。</span>
        ) : !readiness.needs_bootstrap ? (
          <span>✅ 大类 Project <code>{effectivePath}</code>{isAmTarget && taskSubdir ? <>（任务子目录 <code>{taskSubdir}</code>）</> : null} 已就绪 · 全部必需 Skill 已为最新版本（{readyCount}/{totalSkills}）</span>
        ) : (
          <span>
            ⚡ <b>接收后自动环境自举（0 Token 直推，自动覆盖旧版）：</b>
            {!readiness.project_exists ? ` 自动新建大类 Project「${effectivePath}」` : ` 复用已有大类 Project「${effectivePath}」`}
            {isAmTarget && taskSubdir ? (readiness.task_subdir_exists ? ` · 复用任务子目录「${taskSubdir}」` : ` · 自动建任务子目录「${taskSubdir}」`) : ''}
            {missingSkills.length > 0 ? ` · 自动安装缺失 Skill (${missingSkills.join('、')})` : ''}
            {outdatedSkills.length > 0 ? ` · 自动覆盖升级旧版 Skill (${outdatedSkills.join('、')})` : ''}
            {readyCount > 0 ? ` · 已最新 ${readyCount}/${totalSkills}` : ''}
          </span>
        )}
      </div>
    </div>
  );
}

function BootstrapStatusStrip({ bootstrap }: { bootstrap?: Row | null }) {
  if (!bootstrap || typeof bootstrap !== 'object') return null;
  const inst = Array.isArray(bootstrap.skills_installed) ? bootstrap.skills_installed.length : 0;
  const over = Array.isArray(bootstrap.skills_overwritten) ? bootstrap.skills_overwritten.length : 0;
  const up = Array.isArray(bootstrap.skills_up_to_date) ? bootstrap.skills_up_to_date.length : 0;
  const modeLabel = bootstrap.mode === 'direct_api'
    ? '原生 API 自动自举'
    : bootstrap.mode === 'partial_fallback'
      ? '部分 API + A2A 自举兜底'
      : bootstrap.mode === 'agent_fallback'
        ? 'A2A 首轮自举指令已注入'
        : '环境检查完成';
  return (
    <span className={`tuning-pill ${bootstrap.fallback_needed ? 'warn' : 'overlay'}`} style={{ fontSize: '.72rem' }}>
      {bootstrap.project_action === 'created' ? '✨ 已自动建 Project' : '📁 Project 已绑定'} · {modeLabel}（新装 {inst} / 升级覆盖 {over} / 最新 {up}）
    </span>
  );
}

/**
 * Cross-Member Subtask Delegation & Authorized CodexWeb Credential Grant Drawer.
 * Rendered inside SubtaskProgressModal for non-master branches.
 */
export function BranchDelegationDrawer({
  wf,
  branch,
  me,
  members,
  canManageWorkflow,
  busy,
  open,
  onToggle,
  onRunControl,
}: {
  wf: Row;
  branch: Row;
  me: Identity;
  members: Row[];
  canManageWorkflow?: boolean;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
}) {
  const myId = me.member.id;
  const myRole = me.member.role;
  const isMaster = branch.role === 'master' || branch.track === 'lead';
  const delStatus = String(branch.delegation_status || 'none');
  const delInfo: Row = branch.delegation_json || {};
  const grant: Row | null = branch.delegation_grant || null;
  const isInvitedColleague = delStatus === 'pending_acceptance' && String(delInfo.to_member_id || '') === myId;
  const isAssignee = Boolean(branch.assignee_member_id && String(branch.assignee_member_id) === myId);
  const isWorkflowManager = canManageWorkflow !== undefined
    ? canManageWorkflow
    : (myId === String(wf.created_by || '') || myRole === 'admin' || myRole === 'owner');
  const canManage = isWorkflowManager || isAssignee;

  const colleagues = members.filter(m => String(m.id) !== myId);
  const myAgentsQ = useData('/tuning/codexweb/instances', open || isInvitedColleague, 5000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];

  const [targetMemberId, setTargetMemberId] = useState<string>(() => colleagues[0]?.id || '');
  const [mode, setMode] = useState<'assign' | 'transfer'>('assign');
  const [note, setNote] = useState('');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  useEffect(() => {
    if (!myAgents.length) return;
    if (!selectedAgentId || !myAgents.some(a => String(a.id) === selectedAgentId)) {
      const firstReady = myAgents.find(a => a.state === 'ready') || myAgents[0];
      if (firstReady?.id) setSelectedAgentId(String(firstReady.id));
    }
  }, [myAgents, selectedAgentId]);
  const [selectedHarness, setSelectedHarness] = useState<'dsh' | 'codex' | 'agy'>((branch.harness || 'dsh') as 'dsh' | 'codex' | 'agy');
  const defaultBranchAmPath = String(
    branch.project_path && String(branch.project_path).startsWith('projects/AM-')
      ? branch.project_path
      : inferAmCategoryPath(branch.role, branch.track),
  );
  const taskSubdirPreview = buildTaskSubdirPreview(wf.task_number, wf.title);
  const [selectedProjectPath, setSelectedProjectPath] = useState<string>(defaultBranchAmPath);
  const [grantConsent, setGrantConsent] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [launchNotice, setLaunchNotice] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const branchSkills: string[] = Array.isArray(branch.skills_json) && branch.skills_json.length
    ? branch.skills_json.map(String)
    : [String(branch.skill_ref || 'agent-led-inference-tuner')];
  const branchBootstrap: Row | null = branch.runtime_context_json?.bootstrap || null;

  if (isMaster) return null;

  async function submitDelegate(e?: FormEvent) {
    e?.preventDefault();
    const toId = targetMemberId || colleagues[0]?.id || '';
    if (!toId) return;
    setLocalBusy(true);
    setErr(null);
    try {
      await onRunControl(
        { action: 'delegate_branch', branch_key: branch.branch_key, to_member_id: toId, mode, note: note.trim() },
        `已向同事 @${toId} 发出子任务${mode === 'transfer' ? '转让' : '派发'}邀请`,
      );
      setNote('');
    } catch (e2) {
      setErr(e2);
    } finally {
      setLocalBusy(false);
    }
  }

  async function submitAccept(e?: FormEvent) {
    e?.preventDefault();
    if (!grantConsent) return;
    setLocalBusy(true);
    setErr(null);
    try {
      const aid = selectedAgentId || myAgents[0]?.id || 'managed-default';
      await onRunControl(
        {
          action: 'accept_branch_delegation',
          branch_key: branch.branch_key,
          agent_id: aid,
          harness: selectedHarness,
          project_path: selectedProjectPath.trim() || defaultBranchAmPath,
          auto_sync_skills: true,
          overwrite_outdated: true,
          grant_workflow_access: true,
        },
        '已接收子任务、自动同步 Project/Skill 并打通 A2A 协同',
      );
      setGrantConsent(false);
    } catch (e2) {
      setErr(e2);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleDelegatedLaunch() {
    setLocalBusy(true);
    setErr(null);
    setLaunchNotice('');
    try {
      const res = await api<Row>(`/tuning/workflows/${wf.id}/codexweb/launch`, 'POST', { branch_key: branch.branch_key });
      setLaunchNotice(`已打开我授权的「${res.agent_name}」CodexWeb 会话（仅本人可直达）`);
      if (res.url) window.open(String(res.url), '_blank', 'noopener,noreferrer');
    } catch (e2) {
      setErr(e2);
    } finally {
      setLocalBusy(false);
    }
  }

  const showBody = open || isInvitedColleague;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-testid={`branch-delegation-panel-${branch.branch_key}`}>
      {/* Compact active / pending delegation status strip */}
      {delStatus === 'accepted' && grant && (() => {
        const isDelegationOwner = String(myId || '') === String(grant.grantor_member_id || '') && branch.can_open_codexweb !== false;
        return (
        <div
          className="co-status-banner"
          style={{ padding: '8px 12px', background: '#f4f8ff', border: '1px solid #c7dafc', borderRadius: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          data-testid={`branch-delegation-active-${branch.branch_key}`}
        >
          <div style={{ fontSize: '.82rem', color: '#1f3668', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div>
              <b>🤝 跨成员 A2A 已打通</b> · 执行同事 <b>{branch.assignee_member_name || branch.assignee_member_id}</b> (@{branch.assignee_member_id}) ·
              已授权服务端 A2A 通道接入其 {grant.agent_kind === 'managed' ? '托管容器' : '外部'} CodexWeb <b>「{grant.agent_name}」</b>
              （会话目录：<code>{branch.runtime_context_json?.session_project_path || branch.project_path}</code> · 服务端 A2A 代理{grant.auth_verified ? ' · 通道已核验' : ''}）
            </div>
            {branchBootstrap && <div><BootstrapStatusStrip bootstrap={branchBootstrap} /></div>}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {isDelegationOwner ? (
              <button
                type="button"
                className="button primary"
                style={{ height: 28, fontSize: '.76rem' }}
                disabled={busy || localBusy}
                onClick={() => void handleDelegatedLaunch()}
                data-testid={`branch-delegated-launch-${branch.branch_key}`}
              >
                打开我的 CodexWeb ↗
              </button>
            ) : (
              <span
                className="tuning-pill"
                style={{ fontSize: '.74rem' }}
                data-testid={`branch-delegated-privacy-shield-${branch.branch_key}`}
                title={`隐私隔离：仅同事 @${grant.grantor_member_id} 本人可交互式打开其 CodexWeb；主控与其他协作者仅通过 AgentMesh A2A 下发指令与查看任务进展`}
              >
                🔒 仅 @{grant.grantor_member_id} 本人可进其 CodexWeb（A2A 已隔离）
              </span>
            )}
            {canManage && (
              <button
                type="button"
                className="button"
                style={{ height: 28, fontSize: '.76rem' }}
                disabled={busy || localBusy}
                onClick={() => void onRunControl(
                  { action: 'sync_bootstrap', branch_key: branch.branch_key },
                  '已重新检查并覆盖同步最新 Skill 到同事 CodexWeb',
                )}
                data-testid={`branch-bootstrap-resync-${branch.branch_key}`}
              >
                🔄 同步最新 Skill
              </button>
            )}
            {canManage && (
              <button
                type="button"
                className="button"
                style={{ height: 28, fontSize: '.76rem' }}
                disabled={busy || localBusy}
                onClick={() => void onRunControl(
                  { action: 'revoke_branch_delegation', branch_key: branch.branch_key, reason: '撤销授权并交回工作流主控' },
                  '已撤销同事 CodexWeb 授权并交回主控',
                )}
                data-testid={`branch-delegation-revoke-${branch.branch_key}`}
              >
                撤销授权并交回
              </button>
            )}
          </div>
        </div>
        );
      })()}

      {launchNotice && <div className="notice-ok" style={{ fontSize: '.78rem' }}>{launchNotice}</div>}

      {/* Pending acceptance banner for invited colleague */}
      {isInvitedColleague && (
        <div
          className="reconcile-box"
          style={{ background: '#f8f5ff', borderColor: '#cbbdf5' }}
          data-testid={`branch-delegation-accept-form-${branch.branch_key}`}
        >
          <strong style={{ fontSize: '.86rem', color: '#3b2478' }}>
            📩 同事 @{delInfo.from_member_id} 向您{delInfo.mode === 'transfer' ? '转让' : '派发'}了子任务「{branch.branch_key}」
          </strong>
          {delInfo.note && <div className="muted" style={{ fontSize: '.79rem' }}>委派说明：{delInfo.note}</div>}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
            <Field label="选择您名下的托管或外部 CodexWeb 实例">
              <select
                name="accept_agent_id"
                value={selectedAgentId}
                onChange={e => setSelectedAgentId(e.target.value)}
                disabled={busy || localBusy}
              >
                {myAgents.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.kind === 'managed' ? '托管容器' : '外部自建'} · {a.state})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="执行 Harness">
              <select
                name="accept_harness"
                value={selectedHarness}
                onChange={e => setSelectedHarness(e.target.value as 'dsh' | 'codex' | 'agy')}
                disabled={busy || localBusy}
              >
                <option value="dsh">DSH</option>
                <option value="codex">Codex</option>
                <option value="agy">AGY</option>
              </select>
            </Field>
          </div>
          <ProjectSkillReadinessPicker
            agentId={selectedAgentId}
            defaultProjectPath={defaultBranchAmPath}
            taskSubdir={taskSubdirPreview}
            requiredSkills={branchSkills}
            projectPath={selectedProjectPath}
            onProjectPathChange={setSelectedProjectPath}
            disabled={busy || localBusy}
            testIdPrefix={`branch-accept-${branch.branch_key}`}
          />
          <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
            <input
              type="checkbox"
              name="grant_workflow_access"
              checked={grantConsent}
              onChange={e => setGrantConsent(e.target.checked)}
              disabled={busy || localBusy}
            />
            <span>同意接收该子任务，并授权 AgentMesh 服务端通过受限 A2A 通道接入我所选 CodexWeb 执行本任务协作（仅服务端 A2A 编排，其他成员含主控均不可免登录或直跳浏览我的 CodexWeb，随时可一键撤销）</span>
          </label>
          <div className="row-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || localBusy || !grantConsent}
              onClick={() => void submitAccept()}
              data-testid={`branch-delegation-accept-btn-${branch.branch_key}`}
            >
              接收并打通 A2A 协同
            </button>
            <button
              type="button"
              className="button"
              disabled={busy || localBusy}
              onClick={() => void onRunControl(
                { action: 'decline_branch_delegation', branch_key: branch.branch_key, reason: '暂不接收本次委派' },
                '已拒绝该子任务委派邀请',
              )}
            >
              暂不接收
            </button>
          </div>
          <ErrorMessage error={err} />
        </div>
      )}

      {/* Pending status visible to delegator / lead */}
      {delStatus === 'pending_acceptance' && !isInvitedColleague && (
        <div
          style={{ padding: '7px 11px', background: '#fff9ed', border: '1px solid #f0d7a0', borderRadius: 9, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: '.8rem' }}
          data-testid={`branch-delegation-pending-${branch.branch_key}`}
        >
          <span>
            ⏳ 已向同事 <b>{delInfo.to_member_name || delInfo.to_member_id}</b> (@{delInfo.to_member_id}) 发出{delInfo.mode === 'transfer' ? '转让' : '派发'}邀请，等待对方接收并授权其 CodexWeb 凭证
          </span>
          {isWorkflowManager && (
            <button
              type="button"
              className="dag-mini-btn"
              disabled={busy || localBusy}
              onClick={() => void onRunControl(
                { action: 'decline_branch_delegation', branch_key: branch.branch_key, reason: '主控撤回待接收委派邀请' },
                '已撤回委派邀请',
              )}
            >
              撤回邀请
            </button>
          )}
        </div>
      )}

      {/* Lead / owner drawer to delegate/transfer branch to a colleague */}
      {isWorkflowManager && showBody && !isInvitedColleague && delStatus !== 'pending_acceptance' && (
        <div className="reconcile-box" style={{ background: '#faf8ff', borderColor: '#dfd8f7' }} data-testid={`branch-delegate-form-${branch.branch_key}`}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '.84rem', color: '#3b2478' }}>转让或派发子任务给同事（A2A 跨成员协作）</strong>
            <button type="button" className="dag-mini-btn" onClick={onToggle}>收起</button>
          </div>
          <div className="muted" style={{ fontSize: '.77rem' }}>
            发出邀请后需由目标同事亲自接收并选择其托管或外部 CodexWeb，系统才签发服务端 A2A 代理权限（隐私隔离：他人不可直跳进入其 CodexWeb，仅通过 A2A 接活与同步进展）。
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 8 }}>
            <Field label="目标同事成员账号">
              <select
                name="to_member_id"
                value={targetMemberId || colleagues[0]?.id || ''}
                onChange={e => setTargetMemberId(e.target.value)}
                disabled={busy || localBusy}
              >
                {colleagues.map(m => (
                  <option key={m.id} value={m.id}>{m.name} (@{m.id})</option>
                ))}
              </select>
            </Field>
            <Field label="协作方式">
              <select name="delegation_mode" value={mode} onChange={e => setMode(e.target.value as 'assign' | 'transfer')} disabled={busy || localBusy}>
                <option value="assign">派发执行（主控持续协同）</option>
                <option value="transfer">转让子任务负责权</option>
              </select>
            </Field>
          </div>
          <Field label="委派交接说明（可选）">
            <input
              name="delegation_note"
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="例如：请用你的 910B 算子环境协助冲刺 ClampedSwiGLU 融合核并直接汇报给主控"
              disabled={busy || localBusy}
            />
          </Field>
          <div className="row-actions">
            <button type="button" className="button primary" disabled={busy || localBusy || colleagues.length === 0} onClick={() => void submitDelegate()} data-testid={`branch-delegate-submit-${branch.branch_key}`}>
              发出委派邀请
            </button>
          </div>
          <ErrorMessage error={err} />
        </div>
      )}
    </div>
  );
}

/**
 * Independent Colleague Oversight & Adversarial Audit Panel (mounted in Layer 2 bottom tab).
 * Strictly enforces that overseers MUST be colleagues (never the workflow creator / lead).
 */
export function OversightPanel({
  wf,
  branches,
  overseers,
  findings,
  members,
  me,
  permissions,
  busy,
  onRunControl,
}: {
  wf: Row;
  branches: Row[];
  overseers: Row[];
  findings: Row[];
  members: Row[];
  me: Identity;
  permissions?: Row;
  busy: boolean;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
}) {
  const myId = me.member.id;
  const isCreator = myId === String(wf.created_by || '');
  const canManage = permissions ? permissions.can_manage_workflow === true : (isCreator || me.member.role === 'admin' || me.member.role === 'owner');
  const colleagueCandidates = members.filter(m => String(m.id) !== String(wf.created_by || ''));
  const myAgentsQ = useData('/tuning/codexweb/instances', true, 5000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];

  // Invite form state (for workflow owner/lead)
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteMemberId, setInviteMemberId] = useState<string>(() => colleagueCandidates[0]?.id || '');
  const [inviteScope, setInviteScope] = useState<string>('workflow');
  const [inviteNote, setInviteNote] = useState('');

  // Accept / Self-attach state (for colleague) — unified AM-独立监管审计 category + TASK-<num>-<title> subdir
  const defaultOvProj = AM_CATEGORY_PATHS.oversight;
  const ovTaskSubdirPreview = buildTaskSubdirPreview(wf.task_number, wf.title);
  const [attachOpen, setAttachOpen] = useState(false);
  const [ovAgentId, setOvAgentId] = useState<string>('');
  useEffect(() => {
    if (!myAgents.length) return;
    if (!ovAgentId || !myAgents.some(a => String(a.id) === ovAgentId)) {
      const firstReady = myAgents.find(a => a.state === 'ready') || myAgents[0];
      if (firstReady?.id) setOvAgentId(String(firstReady.id));
    }
  }, [myAgents, ovAgentId]);
  const [ovHarness, setOvHarness] = useState<'dsh' | 'codex' | 'agy'>('dsh');
  const [ovProjectPath, setOvProjectPath] = useState<string>(defaultOvProj);
  const [ovAutoMode, setOvAutoMode] = useState<boolean>(true);
  const [ovMaxDebate, setOvMaxDebate] = useState<number>(3);
  const [ovScope, setOvScope] = useState<string>('workflow');
  const [ovConsent, setOvConsent] = useState(false);
  const [ovNote, setOvNote] = useState('');

  // Trigger review focus per overseer
  const [reviewFocus, setReviewFocus] = useState<string>('adversarial_test');
  const [reviewCustomNote, setReviewCustomNote] = useState('');
  // Review prompts are questions, never attestations. Bind drafts to the reviewed revision.
  const [overrideReasons, setOverrideReasons] = useState<Record<string, string>>({});

  // Submit finding form (for active colleague overseer)
  const myActiveOverseer = overseers.find(o => o.status === 'active' && String(o.overseer_member_id) === myId) || null;
  const [findingOpen, setFindingOpen] = useState(false);
  const [switchingOvId, setSwitchingOvId] = useState<string | null>(null);
  const [fScope, setFScope] = useState<string>('workflow');
  const [fCategory, setFCategory] = useState<string>('efficiency_correction');
  const [fSeverity, setFSeverity] = useState<string>('warning');
  const [fTitle, setFTitle] = useState('');
  const [fCritique, setFCritique] = useState('');
  const [fAction, setFAction] = useState('');
  const [fEvidence, setFEvidence] = useState('');

  // Respond / Arbitrate / Resolve draft texts keyed by finding id
  const [respDrafts, setRespDrafts] = useState<Record<string, string>>({});
  const [arbBranchDrafts, setArbBranchDrafts] = useState<Record<string, string>>({});
  const [arbInstDrafts, setArbInstDrafts] = useState<Record<string, string>>({});
  const [resDrafts, setResDrafts] = useState<Record<string, string>>({});
  const executableSubBranches = branches.filter(b => b.role !== 'master' && !['cancelled', 'completed'].includes(String(b.status || '')));
  const isLeadArbiter = canManage;
  const [localBusy, setLocalBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState<unknown>(null);

  const curVer = Number(wf.objective_version || 1);
  const activeOverseers = overseers.filter(o => o.status === 'active');
  const pendingOverseers = overseers.filter(o => o.status === 'pending_acceptance');
  const curCoOv = wf.closeout_json?.status === 'completed'
    && Number(wf.closeout_json?.oversight_review?.objective_version || 0) === curVer
    && Number(wf.closeout_json?.oversight_review?.closeout_revision || 0) === Number(wf.closeout_json?.revision || 0)
    ? wf.closeout_json.oversight_review
    : null;
  const previousReviews = Object.entries(curCoOv?.reviews || {}) as [string, Row][];
  const isReviewResolvedUi = (rev: Row) => {
    if (rev?.status === 'passed') return true;
    if (rev?.status !== 'manual_override') return false;
    const why = String(rev.override_reason || '').trim();
    return why.length >= 6
      && why !== 'overseer_switched_to_manual_mode'
      && why !== `监管同事 @${rev.overseer_member_id} 已人工核查复现包与稳态数据，确认放行当前收尾`;
  };
  const needsReplacement = Boolean(curCoOv) && previousReviews.some(([id, review]) =>
    !activeOverseers.some(o => String(o.id) === id) && !isReviewResolvedUi(review));
  const openBlockers = findings.filter(f => Number(f.objective_version) === curVer && f.severity === 'blocker' && ['open', 'acknowledged'].includes(f.status));

  async function runAction(body: Record<string, unknown>, okMsg: string, onDone?: () => void) {
    setLocalBusy(true);
    setErr(null);
    setMsg('');
    try {
      const res = await onRunControl(body, okMsg) as Row | undefined;
      if (body.action === 'switch_overseer_runtime' && res && typeof res === 'object') {
        const triggered = Boolean(res.review_triggered);
        const deferredReason = String(res.review_deferred_reason || '');
        const targetH = HARNESS_LABELS[String(body.harness || '')] || String(body.harness || '');
        const modelSuffix = body.llm_model ? ` (${String(body.llm_model)})` : '';
        if (triggered) {
          setMsg(`已切换监管通道为 ${targetH}${modelSuffix} 并已唤起新一轮审查`);
        } else if (deferredReason === 'workflow_paused' || wf.status === 'paused') {
          setMsg(`已切换监管通道为 ${targetH}${modelSuffix}（工作流已暂停，暂未派发新审查，恢复运行后生效）`);
        } else if (deferredReason) {
          setMsg(`已切换监管通道为 ${targetH}${modelSuffix}（当前未立即派发审查：${deferredReason}）`);
        } else {
          setMsg(`已切换监管通道为 ${targetH}${modelSuffix}`);
        }
      } else {
        setMsg(okMsg);
      }
      onDone?.();
    } catch (e2) {
      setErr(e2);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleOverseerLaunch(overseerId: string) {
    setLocalBusy(true);
    setErr(null);
    try {
      const res = await api<Row>(`/tuning/workflows/${wf.id}/codexweb/launch`, 'POST', { overseer_id: overseerId });
      setMsg(`已打开我的监管 CodexWeb「${res.agent_name}」（仅本人可直达）`);
      if (res.url) window.open(String(res.url), '_blank', 'noopener,noreferrer');
    } catch (e2) {
      setErr(e2);
    } finally {
      setLocalBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="oversight-panel">
      {needsReplacement && wf.status !== 'completed' && (
        <div role="alert" style={{ background: '#fffbeb', padding: '10px 12px', borderRadius: 8, color: '#854d0e' }}>
          原监管已退出，收尾仍待复核。请确认同范围的接替人已接入，再重新提交收尾，交由接替人复核。
        </div>
      )}
      {/* Header summary & actions */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '.9rem' }}>🛡️ 独立同事监管与对抗审计</strong>
          <span className="tuning-pill">活跃监管 {activeOverseers.length}</span>
          <span className="tuning-pill overlay" data-testid="oversight-lead-first-badge" title="所有阻断级与紧急质疑一律先交主控 lead 统一裁决，严禁绕过主控直接改写子任务方向">
            🧭 先主控裁决防互踩
          </span>
          {openBlockers.length > 0 && (
            <span className="tuning-pill danger" data-testid="oversight-open-blockers-badge">
              🔴 未闭环阻断 {openBlockers.length}（拦截送审）
            </span>
          )}
          <small className="muted">仅允许同事账户的托管/外部 CodexWeb 接入，默认全自主 A2A 批判、纠偏、对抗与复核闭环（人工随时可选介入）</small>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {canManage && wf.status !== 'completed' && (
            <button
              type="button"
              className="button"
              style={{ height: 30, fontSize: '.79rem' }}
              onClick={() => setInviteOpen(v => !v)}
              data-testid="oversight-invite-toggle"
            >
              + 邀请同事监管
            </button>
          )}
          {canManage && !isCreator && wf.status !== 'completed' && !myActiveOverseer && (
            <button
              type="button"
              className="button primary"
              style={{ height: 30, fontSize: '.79rem' }}
              onClick={() => setAttachOpen(v => !v)}
              data-testid="oversight-attach-toggle"
            >
              🛡️ 我作为同事接入监管
            </button>
          )}
          {myActiveOverseer && wf.status !== 'completed' && (
            <button
              type="button"
              className="button primary"
              style={{ height: 30, fontSize: '.79rem' }}
              onClick={() => setFindingOpen(v => !v)}
              data-testid="oversight-new-finding-toggle"
            >
              + 发送监管消息 / 对抗发现
            </button>
          )}
        </div>
      </div>

      {msg && <div className="notice-ok" style={{ fontSize: '.8rem' }}>{msg}</div>}
      <ErrorMessage error={err} />

      {/* Invite colleague overseer form */}
      {canManage && inviteOpen && (
        <form
          className="reconcile-box"
          style={{ background: '#faf8ff', borderColor: '#d9d0f5' }}
          data-testid="oversight-invite-form"
          onSubmit={e => {
            e.preventDefault();
            const targetId = inviteMemberId || colleagueCandidates[0]?.id || '';
            void runAction(
              { action: 'invite_overseer', overseer_member_id: targetId, scope: inviteScope, note: inviteNote.trim() },
              `已邀请同事 @${targetId} 接入独立监管 Agent`,
              () => { setInviteOpen(false); setInviteNote(''); },
            );
          }}
        >
          <strong style={{ fontSize: '.84rem', color: '#3b2478' }}>邀请同事接入独立监管 Agent（严格排除工作流创建者本人）</strong>
          <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1.2fr 1.8fr', gap: 8 }}>
            <Field label="监管同事账号">
              <select name="overseer_member_id" value={inviteMemberId || colleagueCandidates[0]?.id || ''} onChange={e => setInviteMemberId(e.target.value)}>
                {colleagueCandidates.map(m => (
                  <option key={m.id} value={m.id}>{m.name} (@{m.id})</option>
                ))}
              </select>
            </Field>
            <Field label="监管范围">
              <select name="overseer_scope" value={inviteScope} onChange={e => setInviteScope(e.target.value)}>
                <option value="workflow">整体工作流（目标 + 全分支）</option>
                {branches.map(b => <option key={b.branch_key} value={b.branch_key}>子任务 · {b.branch_key}</option>)}
              </select>
            </Field>
            <Field label="重点监管要求（可选）">
              <input value={inviteNote} onChange={e => setInviteNote(e.target.value)} placeholder="例如：重点核查是否钻牛角尖与整模精度口径" />
            </Field>
          </div>
          <div className="row-actions">
            <button type="submit" className="button primary" disabled={busy || localBusy || colleagueCandidates.length === 0} data-testid="oversight-invite-submit">
              发送监管邀请
            </button>
            <button type="button" className="button" onClick={() => setInviteOpen(false)}>取消</button>
          </div>
        </form>
      )}

      {/* Colleague direct self-attach form */}
      {canManage && attachOpen && !isCreator && (
        <form
          className="reconcile-box"
          style={{ background: '#f4f8ff', borderColor: '#c7dafc' }}
          data-testid="oversight-attach-form"
          onSubmit={e => {
            e.preventDefault();
            if (!ovConsent) return;
            void runAction(
              {
                action: 'attach_overseer',
                scope: ovScope,
                agent_id: ovAgentId || myAgents[0]?.id || 'managed-default',
                harness: ovHarness,
                project_path: ovProjectPath.trim() || defaultOvProj,
                auto_mode: ovAutoMode,
                max_auto_debate_rounds: ovMaxDebate,
                auto_sync_skills: true,
                overwrite_outdated: true,
                grant_workflow_access: true,
                note: ovNote.trim(),
              },
              '已以独立同事身份接入监管 Agent 并完成环境自举',
              () => { setAttachOpen(false); setOvConsent(false); setOvNote(''); },
            );
          }}
        >
          <strong style={{ fontSize: '.84rem', color: '#1f3668' }}>以独立同事身份接入监管 Agent 并授权我的 CodexWeb</strong>
          <div style={{ display: 'grid', gridTemplateColumns: '1.6fr 1fr 1fr', gap: 8 }}>
            <Field label="选择我名下的托管/外部 CodexWeb">
              <select value={ovAgentId} onChange={e => setOvAgentId(e.target.value)}>
                {myAgents.map(a => <option key={a.id} value={a.id}>{a.name} ({a.kind === 'managed' ? '托管' : '外部'})</option>)}
              </select>
            </Field>
            <Field label="Harness">
              <select value={ovHarness} onChange={e => setOvHarness(e.target.value as 'dsh' | 'codex' | 'agy')}>
                <option value="dsh">DSH</option>
                <option value="codex">Codex</option>
                <option value="agy">AGY</option>
              </select>
            </Field>
            <Field label="监管范围">
              <select value={ovScope} onChange={e => setOvScope(e.target.value)}>
                <option value="workflow">整体工作流</option>
                {branches.filter(b => String(b.assignee_member_id || '') !== myId).map(b => (
                  <option key={b.branch_key} value={b.branch_key}>子任务 · {b.branch_key}</option>
                ))}
              </select>
            </Field>
          </div>
          <ProjectSkillReadinessPicker
            agentId={ovAgentId}
            defaultProjectPath={defaultOvProj}
            taskSubdir={ovTaskSubdirPreview}
            requiredSkills={DEFAULT_OVERSIGHT_SKILLS}
            projectPath={ovProjectPath}
            onProjectPathChange={setOvProjectPath}
            disabled={busy || localBusy}
            testIdPrefix="overseer-attach"
          />
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', fontSize: '.8rem' }}>
            <label className="checkline" style={{ margin: 0 }}>
              <input type="checkbox" checked={ovAutoMode} onChange={e => setOvAutoMode(e.target.checked)} />
              <span>🤖 开启全自主 A2A 监管（事件自动审查、自主登记、自动发起纠偏与自主复核闭环）</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="muted">最大自主交锋轮数</span>
              <input
                type="number"
                min={1}
                max={8}
                value={ovMaxDebate}
                onChange={e => setOvMaxDebate(Math.min(8, Math.max(1, Number(e.target.value || 3))))}
                style={{ width: 52, height: 26, fontSize: '.78rem' }}
              />
            </label>
          </div>
          <Field label="监管关注说明（可选）">
            <input value={ovNote} onChange={e => setOvNote(e.target.value)} placeholder="例如：负责对抗测试与防低效内耗纠偏" />
          </Field>
          <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
            <input type="checkbox" checked={ovConsent} onChange={e => setOvConsent(e.target.checked)} />
            <span>确认授权本工作流服务端通过受限 A2A 通道调用我所选 CodexWeb 开展独立审查与对抗测试（隐私隔离：不暴露明文凭证，其他成员含主控均不可进入或浏览我的 CodexWeb，随时可撤回）</span>
          </label>
          <div className="row-actions">
            <button type="submit" className="button primary" disabled={busy || localBusy || !ovConsent} data-testid="oversight-attach-submit">
              确认接入监管 Agent
            </button>
            <button type="button" className="button" onClick={() => setAttachOpen(false)}>取消</button>
          </div>
        </form>
      )}

      {/* Pending colleague oversight invitations */}
      {pendingOverseers.map(ov => {
        const isMe = String(ov.overseer_member_id) === myId;
        return (
          <div
            key={ov.id}
            className="reconcile-box"
            style={{ background: isMe ? '#f8f5ff' : '#fff9ed', borderColor: isMe ? '#cbbdf5' : '#f0d7a0' }}
            data-testid={`overseer-pending-${ov.id}`}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: '.82rem' }}>
                <b>📩 监管邀请（待接受）</b> · 受邀同事 <b>{ov.overseer_member_name || ov.overseer_member_id}</b> (@{ov.overseer_member_id}) · 范围：{ov.scope === 'workflow' ? '整体工作流' : ov.scope}
                {ov.note ? ` · 说明：${ov.note}` : ''}
              </span>
              {!isMe && canManage && (
                <button
                  type="button"
                  className="dag-mini-btn"
                  disabled={busy || localBusy}
                  onClick={() => void runAction({ action: 'decline_overseer', overseer_id: ov.id }, '已撤回监管邀请')}
                >
                  撤回邀请
                </button>
              )}
            </div>
            {isMe && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
                  <Field label="绑定您名下的托管或外部 CodexWeb">
                    <select value={ovAgentId} onChange={e => setOvAgentId(e.target.value)}>
                      {myAgents.map(a => <option key={a.id} value={a.id}>{a.name} ({a.kind === 'managed' ? '托管' : '外部'})</option>)}
                    </select>
                  </Field>
                  <Field label="执行 Harness">
                    <select value={ovHarness} onChange={e => setOvHarness(e.target.value as 'dsh' | 'codex' | 'agy')}>
                      <option value="dsh">DSH</option>
                      <option value="codex">Codex</option>
                      <option value="agy">AGY</option>
                    </select>
                  </Field>
                </div>
                <ProjectSkillReadinessPicker
                  agentId={ovAgentId}
                  defaultProjectPath={String(ov.project_path && String(ov.project_path).startsWith('projects/AM-') ? ov.project_path : defaultOvProj)}
                  taskSubdir={ovTaskSubdirPreview}
                  requiredSkills={Array.isArray(ov.skills_json) && ov.skills_json.length ? ov.skills_json.map(String) : DEFAULT_OVERSIGHT_SKILLS}
                  projectPath={ovProjectPath}
                  onProjectPathChange={setOvProjectPath}
                  disabled={busy || localBusy}
                  testIdPrefix={`overseer-accept-${ov.id}`}
                />
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', fontSize: '.79rem' }}>
                  <label className="checkline" style={{ margin: 0 }}>
                    <input type="checkbox" checked={ovAutoMode} onChange={e => setOvAutoMode(e.target.checked)} />
                    <span>🤖 开启全自主 A2A 监管（事件自动批判/纠偏/对抗与自主复核闭环，人工随时可选介入）</span>
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span className="muted">最大自主交锋</span>
                    <input
                      type="number"
                      min={1}
                      max={8}
                      value={ovMaxDebate}
                      onChange={e => setOvMaxDebate(Math.min(8, Math.max(1, Number(e.target.value || 3))))}
                      style={{ width: 48, height: 25, fontSize: '.76rem' }}
                    />
                    <span className="muted">轮（超限转 🔔 人工裁决）</span>
                  </label>
                </div>
                <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                  <input type="checkbox" name="overseer_grant_consent" checked={ovConsent} onChange={e => setOvConsent(e.target.checked)} />
                  <span>接受监管邀请，并授权 AgentMesh 服务端通过受限 A2A 通道接入我所选 CodexWeb（自动建 Project / 同步覆盖最新 Skill）开展独立批判、纠偏与对抗测试（隐私隔离：其他成员含主控均不可访问或进入我的 CodexWeb）</span>
                </label>
                <div className="row-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy || localBusy || !ovConsent}
                    data-testid={`overseer-accept-btn-${ov.id}`}
                    onClick={() => void runAction(
                      {
                        action: 'accept_overseer',
                        overseer_id: ov.id,
                        agent_id: ovAgentId || myAgents[0]?.id || 'managed-default',
                        harness: ovHarness,
                        project_path: ovProjectPath.trim() || defaultOvProj,
                        auto_mode: ovAutoMode,
                        max_auto_debate_rounds: ovMaxDebate,
                        auto_sync_skills: true,
                        overwrite_outdated: true,
                        grant_workflow_access: true,
                      },
                      '已接受监管邀请、同步 Project/Skill 并接入您的 CodexWeb',
                      () => setOvConsent(false),
                    )}
                  >
                    接受监管并授权 CodexWeb
                  </button>
                  <button
                    type="button"
                    className="button"
                    disabled={busy || localBusy}
                    onClick={() => void runAction({ action: 'decline_overseer', overseer_id: ov.id }, '已拒绝监管邀请')}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {/* Active independent colleague overseers */}
      {activeOverseers.length > 0 ? (
        <div style={{ display: 'grid', gap: 8 }}>
          {activeOverseers.map(ov => {
            const receipt: Row = ov.last_review_receipt_json || {};
            const autoState: Row = ov.auto_state_json || {};
            const ovBootstrap: Row | null = autoState.bootstrap || null;
            const autoEnabled = ov.auto_mode !== false;
            const triggerPolicy = String(autoState.trigger_policy || 'key_inflections');
            const queuedCount = Array.isArray(autoState.pending_triggers) ? autoState.pending_triggers.length : 0;
            const digestCount = Array.isArray(autoState.pending_digest) ? autoState.pending_digest.length : 0;
            const coOvRoot: Row | null = wf.closeout_json?.status === 'completed'
              && Number(wf.closeout_json?.oversight_review?.objective_version || 0) === Number(wf.objective_version)
              && Number(wf.closeout_json?.oversight_review?.closeout_revision || 0) === Number(wf.closeout_json?.revision || 0)
              ? wf.closeout_json.oversight_review
              : null;
            const coOvRec: Row | null = coOvRoot?.reviews?.[ov.id] || null;
            const priorAutoText = coOvRec?.override_reason === 'overseer_switched_to_manual_mode'
              || coOvRec?.override_reason === `监管同事 @${ov.overseer_member_id} 已人工核查复现包与稳态数据，确认放行当前收尾`;
            const coOvStatus = coOvRec?.status === 'manual_override' && priorAutoText
              ? 'manual_required' : String(coOvRec?.status || '');
            const reasonKey = [wf.id, curVer, wf.closeout_json?.revision, ov.id].join('/');
            const overrideReason = overrideReasons[reasonKey] || '';
            const coOvInvalid = ['manual_required', 'failed', 'verdict_missing', 'verdict_invalid', 'scope_violation', 'blocked'].includes(coOvStatus);
            const isOwnOverseer = String(myId || '') === String(ov.overseer_member_id || '');
            return (
              <div
                key={ov.id}
                style={{ padding: '10px 12px', border: '1px solid #d9d0f5', borderRadius: 10, background: '#fcfbff', display: 'flex', flexDirection: 'column', gap: 6 }}
                data-testid={`overseer-active-${ov.id}`}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="tuning-pill overlay">🛡️ 活跃监管</span>
                    <strong>{ov.overseer_member_name || ov.overseer_member_id} (@{ov.overseer_member_id})</strong>
                    <span className="tuning-pill formal">
                      {ov.agent_name} · {ov.agent_kind === 'managed' ? '托管' : '外部'} · {HARNESS_LABELS[ov.harness] || ov.harness}
                      {autoState.llm_model ? ` · ${autoState.llm_model}${autoState.reasoning_effort ? ` (${formatEffortLabel(autoState.reasoning_effort)})` : ''}` : ''}
                    </span>
                    {receipt.in_flight === true
                      && (!receipt.harness || String(receipt.harness) === String(ov.harness))
                      && Boolean(autoState.pending_async_review?.dispatch_id) && (
                      <span className="tuning-pill warn" data-testid={`overseer-inflight-badge-${ov.id}`}>
                        ⏳ {HARNESS_LABELS[ov.harness] || ov.harness} 异步审查执行中…
                      </span>
                    )}
                    <span className="tuning-pill">目录: {autoState.session_project_path || ov.project_path || defaultOvProj}</span>
                    <span className="tuning-pill">范围：{ov.scope === 'workflow' ? '整体工作流' : ov.scope}</span>
                    <span className={`tuning-pill ${autoEnabled ? 'overlay' : ''}`} data-testid={`overseer-automode-badge-${ov.id}`}>
                      {autoEnabled
                        ? `🤖 自主 A2A 开启（${triggerPolicy === 'every_best' ? '每次新最优' : '仅关键拐点·省Token'} · 交锋≤${ov.max_auto_debate_rounds || 3}轮${Number(autoState.auto_triggers_count || 0) > 0 ? ` · 已巡检 ${autoState.auto_triggers_count} 次` : ''}）`
                        : '🖐️ 仅手动模式'}
                    </span>
                    {queuedCount > 0 && (
                      <span className="tuning-pill warn" data-testid={`overseer-queued-badge-${ov.id}`}>
                        ⏳ 待补审队列 {queuedCount} 项
                      </span>
                    )}
                    {digestCount > 0 && (
                      <span className="tuning-pill" title="已自动合并的常规微调记录，待下次关键拐点一并审阅以节省 Token">
                        📋 合并待审 {digestCount} 项
                      </span>
                    )}
                    {ov.grant?.auth_verified && <span className="tuning-pill overlay">A2A 通道已核验</span>}
                    {!isOwnOverseer && (
                      <span
                        className="tuning-pill"
                        data-testid={`overseer-privacy-shield-${ov.id}`}
                        title={`隐私保护：仅监管同事 @${ov.overseer_member_id} 本人可交互式打开其 CodexWeb，主控与其他协作者不可免登录跳转访问`}
                      >
                        🔒 仅 @{ov.overseer_member_id} 本人可进其 CodexWeb
                      </span>
                    )}
                    {coOvRec && (
                      <span
                        className={`tuning-pill ${coOvStatus === 'passed' || coOvStatus === 'manual_override' ? 'overlay' : coOvInvalid ? 'danger' : 'warn'}`}
                        data-testid={`overseer-closeout-review-${ov.id}`}
                      >
                        {coOvStatus === 'passed'
                          ? '✅ 收尾审查已通过'
                          : coOvStatus === 'manual_override'
                            ? '✍️ 收尾审查已人工放行'
                            : coOvStatus === 'in_flight'
                              ? '⏳ 收尾审查执行中'
                              : coOvStatus === 'queued'
                                ? '🕒 收尾审查排队中'
                                : coOvStatus === 'manual_required' ? '收尾待复核' : `🚫 收尾审查未通过 (${coOvStatus})`}
                      </span>
                    )}
                    {receipt.scope_violation === true && (
                      <span className="tuning-pill danger" data-testid={`overseer-scope-violation-${ov.id}`}>
                        🚫 跨任务隔离违规拦截
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {(canManage || isOwnOverseer) && wf.status !== 'completed' && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        data-testid={`overseer-switch-btn-${ov.id}`}
                        title="免解绑直接切换 Codex / AGY / DSH 与模型（自动交接历史监管上下文）"
                        onClick={() => setSwitchingOvId(prev => prev === ov.id ? null : ov.id)}
                      >
                        🔀 切换 Harness / 模型
                      </button>
                    )}
                    {(canManage || isOwnOverseer) && wf.status !== 'completed' && autoEnabled && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        data-testid={`overseer-policy-toggle-${ov.id}`}
                        title="切换自动巡检触发密度：仅关键拐点（默认省 Token）或每次新最优都审"
                        onClick={() => void runAction(
                          { action: 'configure_overseer', overseer_id: ov.id, trigger_policy: triggerPolicy === 'every_best' ? 'key_inflections' : 'every_best' },
                          triggerPolicy === 'every_best' ? '已切换为「仅关键拐点触发（省 Token）」策略' : '已切换为「每次新最优触发」策略',
                        )}
                      >
                        {triggerPolicy === 'every_best' ? '改仅关键拐点' : '切每次新最优'}
                      </button>
                    )}
                    {(canManage || isOwnOverseer) && wf.status !== 'completed' && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        data-testid={`overseer-automode-toggle-${ov.id}`}
                        onClick={() => void runAction(
                          { action: 'configure_overseer', overseer_id: ov.id, auto_mode: !autoEnabled },
                          !autoEnabled ? '已开启该监管 Agent 的全自主 A2A 巡检与对抗闭环' : '已暂停自动巡检，尚未完成的收尾仍需复核',
                        )}
                      >
                        {autoEnabled ? '暂停自动巡检' : '开启自主 A2A'}
                      </button>
                    )}
                    {(canManage || isOwnOverseer) && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        data-testid={`overseer-bootstrap-resync-${ov.id}`}
                        onClick={() => void runAction(
                          { action: 'sync_bootstrap', overseer_id: ov.id },
                          '已重新检查并覆盖同步最新监管 Skill',
                        )}
                      >
                        🔄 同步 Skill
                      </button>
                    )}
                    {isOwnOverseer && ov.can_open_codexweb !== false && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        onClick={() => void handleOverseerLaunch(ov.id)}
                        data-testid={`overseer-self-launch-${ov.id}`}
                      >
                        打开我的监管 CodexWeb ↗
                      </button>
                    )}
                    {(canManage || isOwnOverseer) && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        disabled={busy || localBusy}
                        onClick={() => void runAction({ action: 'revoke_overseer', overseer_id: ov.id }, '已解绑监管 Agent 并撤销授权')}
                        data-testid={`overseer-revoke-btn-${ov.id}`}
                      >
                        解绑
                      </button>
                    )}
                  </div>
                </div>

                {switchingOvId === ov.id && (
                  <SwitchOverseerRuntimeBox
                    wfId={wf.id}
                    workflowStatus={String(wf.status || 'running')}
                    ov={ov}
                    isOwnOverseer={isOwnOverseer}
                    myAgents={myAgents}
                    busy={busy || localBusy}
                    onSubmit={async (body, okMsg) => {
                      await runAction(body, okMsg, () => setSwitchingOvId(null));
                    }}
                    onClose={() => setSwitchingOvId(null)}
                  />
                )}

                {ovBootstrap && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <BootstrapStatusStrip bootstrap={ovBootstrap} />
                  </div>
                )}

                {/* Optional manual trigger for on-demand A2A oversight critique / adversarial test */}
                {(canManage || isOwnOverseer) && wf.status !== 'completed' && wf.status !== 'paused' && (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      aria-label="监管审查维度"
                      value={reviewFocus}
                      onChange={e => setReviewFocus(e.target.value)}
                      style={{ height: 30, fontSize: '.79rem', padding: '0 8px' }}
                    >
                      {Object.entries(FOCUS_LABELS).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
                    </select>
                    <input
                      value={reviewCustomNote}
                      onChange={e => setReviewCustomNote(e.target.value)}
                      placeholder="可选人工追加定向质疑或对抗测试指令（留空按事件自主运行）"
                      style={{ flex: 1, minWidth: 180, height: 30, fontSize: '.79rem' }}
                    />
                    <button
                      type="button"
                      className="button primary"
                      style={{ height: 30, fontSize: '.78rem' }}
                      disabled={busy || localBusy}
                      data-testid={`overseer-trigger-btn-${ov.id}`}
                      onClick={() => void runAction(
                        {
                          action: 'trigger_oversight_review',
                          overseer_id: ov.id,
                          focus: reviewFocus,
                          target_scope: ov.scope || 'workflow',
                          note: reviewCustomNote.trim(),
                          auto_dispatch_challenge: true,
                        },
                        `已唤起同事 @${ov.overseer_member_id} 的监管 Agent 执行「${FOCUS_LABELS[reviewFocus]}」`,
                        () => setReviewCustomNote(''),
                      )}
                    >
                      ⚡ 立即唤起监管审查 / 对抗测试
                    </button>
                  </div>
                )}

                {coOvInvalid && isOwnOverseer && wf.status !== 'completed' && (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: '6px 9px', background: '#fff5f5', border: '1px solid #f5b5b5', borderRadius: 7 }}>
                    <span style={{ fontSize: '.78rem', color: '#8a1f1f' }}>
                      收尾第 {wf.closeout_json?.revision} 版尚未通过复核。请重新审查，或核对复现包和稳态数据后填写放行依据。
                    </span>
                    <input
                      aria-label="人工复核放行依据"
                      data-testid={`closeout-reason-${ov.id}`}
                      style={{ flex: '1 1 300px', minWidth: 0 }}
                      placeholder="请填写已核对的证据和结论，至少 6 个字"
                      maxLength={600}
                      value={overrideReason}
                      onChange={e => {
                        const value = e.currentTarget.value;
                        setOverrideReasons(prev => ({ ...prev, [reasonKey]: value }));
                      }}
                    />
                    <button
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy || localBusy || overrideReason.trim().length < 6}
                      data-testid={`overseer-override-closeout-btn-${ov.id}`}
                      onClick={() => void runAction(
                        {
                          action: 'override_closeout_oversight',
                          overseer_id: ov.id,
                          expected_objective_version: Number(wf.objective_version),
                          expected_closeout_revision: Number(wf.closeout_json?.revision || 0),
                          reason: overrideReason.trim(),
                        },
                        '已完成人工复核放行',
                        () => setOverrideReasons(prev => ({ ...prev, [reasonKey]: '' })),
                      )}
                    >
                      ✍️ 监管本人人工放行收尾
                    </button>
                  </div>
                )}

                {ov.last_review_summary && (
                  <div className="tuning-md" style={{ fontSize: '.79rem', background: receipt.verdict_missing ? '#fffbeb' : '#f5f2fd', border: receipt.verdict_missing ? '1px solid #f59e0b' : undefined, padding: '7px 10px', borderRadius: 7, color: '#332659' }}>
                    <div style={{ marginBottom: 4 }}>
                      <b>{coOvRec && receipt.dispatch_id !== coOvRec.dispatch_id
                        ? '历史监管回执（不代表本次收尾结论）'
                        : receipt.auto_triggered ? '🤖 自主监管回执' : '最新监管回执'}</b>
                      {receipt.model_turn_executed ? `（实测执行 · ${receipt.tokens_delta || 0} tok${receipt.verdict ? ` · 判定 ${receipt.verdict}` : ''}）` : ''}
                      {receipt.verdict_missing && (
                        <span className="tuning-pill warn" data-testid={`overseer-verdict-missing-${ov.id}`} style={{ marginLeft: 6 }}>
                          ⚠️ 未解析出结构化判定（可点击上方立即重审或人工登记）
                        </span>
                      )}
                    </div>
                    <MarkdownDocument source={String(ov.last_review_summary || '')} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : pendingOverseers.length === 0 ? (
        <div className="muted" style={{ fontSize: '.82rem', padding: '6px 2px' }}>
          {canManage
            ? '尚未接入独立监管 Agent。点击「+ 邀请同事监管」邀请同事接入其托管/外部 CodexWeb，对目标计划、效率内耗与阶段成果开展独立批判与对抗测试。'
            : '尚未接入独立监管 Agent（仅管理员或任务创建人可邀请同事接入独立监管）。'}
        </div>
      ) : null}

      {/* Submit structured critique / adversarial finding form (active colleague overseer only) */}
      {findingOpen && myActiveOverseer && (
        <form
          className="reconcile-box"
          style={{ background: '#fff8f6', borderColor: '#f1c2ba' }}
          data-testid="oversight-finding-form"
          onSubmit={e => {
            e.preventDefault();
            void runAction(
              {
                action: 'submit_oversight_finding',
                overseer_id: myActiveOverseer.id,
                target_scope: fScope,
                category: fCategory,
                severity: fSeverity,
                title: fTitle.trim(),
                critique: fCritique.trim(),
                recommended_action: fAction.trim(),
                evidence_ref: fEvidence.trim(),
              },
              '已提交独立监管批判/对抗发现',
              () => {
                setFindingOpen(false);
                setFTitle(''); setFCritique(''); setFAction(''); setFEvidence('');
              },
            );
          }}
        >
          <strong style={{ fontSize: '.85rem', color: '#8f2238' }}>提交结构化监管批判 / 纠偏 / 对抗测试发现（v{curVer}）</strong>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr 1fr', gap: 8 }}>
            <Field label="目标对象">
              <select value={fScope} onChange={e => setFScope(e.target.value)}>
                <option value="workflow">整体工作流</option>
                {branches.map(b => <option key={b.branch_key} value={b.branch_key}>{b.branch_key}</option>)}
              </select>
            </Field>
            <Field label="审查类别">
              <select value={fCategory} onChange={e => setFCategory(e.target.value)}>
                {Object.entries(FOCUS_LABELS).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
              </select>
            </Field>
            <Field label="严重级别">
              <select value={fSeverity} onChange={e => setFSeverity(e.target.value)}>
                <option value="blocker">🔴 阻断级（拦截送审，须我复核关闭）</option>
                <option value="warning">🟠 纠偏警告（提醒主控纠偏）</option>
                <option value="advice">🔵 改进建议</option>
              </select>
            </Field>
          </div>
          <Field label="发现标题（至少 3 字）">
            <input value={fTitle} onChange={e => setFTitle(e.target.value)} required minLength={3} placeholder="例如：框架分支连续 3 轮微调同一参数钻牛角尖 / 整模吞吐口径混入缓存命中" />
          </Field>
          <Field label="批判与证据定位（至少 6 字）">
            <textarea rows={2} value={fCritique} onChange={e => setFCritique(e.target.value)} required minLength={6} placeholder="写出具体矛盾、低效消耗依据或对抗测试复现结果" />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1.5fr 1fr', gap: 8 }}>
            <Field label="建议纠偏动作">
              <input value={fAction} onChange={e => setFAction(e.target.value)} placeholder="例如：暂停当前参数搜索，补跑冷启同口径 2 轮对照" />
            </Field>
            <Field label="对抗证据引用（可选）">
              <input value={fEvidence} onChange={e => setFEvidence(e.target.value)} placeholder="例如：audit/adversarial_v1.json" />
            </Field>
          </div>
          <div className="row-actions">
            <button type="submit" className="button primary" disabled={busy || localBusy} data-testid="oversight-finding-submit">
              提交监管发现
            </button>
            <button type="button" className="button" onClick={() => setFindingOpen(false)}>取消</button>
          </div>
        </form>
      )}

      {/* Structured Findings Feed */}
      {findings.length > 0 && (
        <div style={{ display: 'grid', gap: 8 }} data-testid="oversight-findings-list">
          {findings.map(f => {
            const sev = SEVERITY_LABELS[f.severity] || { label: f.severity, cls: '' };
            const isOpen = ['open', 'acknowledged'].includes(f.status);
            const isOwningOverseer = String(f.overseer_member_id) === myId;
            const staleVer = Number(f.objective_version) !== curVer;
            return (
              <div
                key={f.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: `1px solid ${f.severity === 'blocker' && isOpen ? '#efb2bd' : '#e4e0f0'}`,
                  background: f.severity === 'blocker' && isOpen ? '#fff7f8' : '#fff',
                  opacity: staleVer ? 0.72 : 1,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
                data-testid={`oversight-finding-${f.id}`}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`tuning-pill ${sev.cls}`}>{sev.label}</span>
                    <span className={`tuning-pill ${f.authored_by === 'overseer_agent' ? 'overlay' : ''}`}>
                      {f.authored_by === 'overseer_agent' ? '🤖 Agent 自主登记' : '👤 人工介入登记'}
                    </span>
                    <span className="tuning-pill">{FOCUS_LABELS[f.category] || f.category}</span>
                    <span className="tuning-pill">范围：{f.target_scope === 'workflow' ? '整体' : f.target_scope}</span>
                    <span className="tuning-pill">v{f.objective_version}{staleVer ? ' (旧版)' : ''}</span>
                    {Number(f.debate_rounds || 0) > 0 && (
                      <span className="tuning-pill formal">A2A 交锋 {f.debate_rounds} 轮</span>
                    )}
                    {f.escalated_to_human && (
                      <span className="tuning-pill danger">🔔 已达交锋上限 · 待人工裁决</span>
                    )}
                    <strong>{f.title}</strong>
                  </div>
                  <span className={`tuning-pill ${f.status === 'resolved' ? 'overlay' : f.status === 'acknowledged' ? 'warn' : isOpen ? 'danger' : ''}`}>
                    {f.resolved_mode === 'overseer_agent' ? '🤖 ' : ''}{FINDING_STATUS_LABELS[f.status] || f.status} · @{f.overseer_member_id}
                  </span>
                </div>
                <div className="tuning-md" style={{ fontSize: '.82rem', color: '#2b2442' }} data-testid={`oversight-finding-md-${f.id}`}>
                  <MarkdownDocument source={String(f.critique || '')} />
                </div>
                {f.recommended_action && (
                  <div className="tuning-md" style={{ fontSize: '.79rem', color: '#3b2478' }}>
                    <div className="wb-qa-role-tag"><b>建议纠偏：</b></div>
                    <MarkdownDocument source={String(f.recommended_action)} />
                  </div>
                )}
                {f.evidence_ref && (
                  <div className="mono muted" style={{ fontSize: '.76rem' }}>证据：{f.evidence_ref}</div>
                )}
                {f.lead_response && (
                  <div className="tuning-md" style={{ fontSize: '.79rem', background: '#f5f8ff', padding: '6px 9px', borderRadius: 6, color: '#243a68' }}>
                    <div className="wb-qa-role-tag"><b>主控/执行方回应 (@{f.responded_by})：</b></div>
                    <MarkdownDocument source={String(f.lead_response)} />
                  </div>
                )}
                {f.resolution_note && (
                  <div className="tuning-md" style={{ fontSize: '.79rem', background: '#effaf4', padding: '6px 9px', borderRadius: 6, color: '#1b5d3b' }}>
                    <div className="wb-qa-role-tag"><b>监管闭环说明 (@{f.resolved_by})：</b></div>
                    <MarkdownDocument source={String(f.resolution_note)} />
                  </div>
                )}

                {isOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                    {!isOwningOverseer && canManage && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          value={respDrafts[f.id] || ''}
                          onChange={e => setRespDrafts(prev => ({ ...prev, [f.id]: e.target.value }))}
                          placeholder="填写整改方案、纠偏执行结果或新证据引用（提交后通知监管同事复核关闭）"
                          style={{ flex: 1, minWidth: 220, height: 30, fontSize: '.79rem' }}
                          data-testid={`finding-respond-input-${f.id}`}
                        />
                        <button
                          type="button"
                          className="button"
                          style={{ height: 30, fontSize: '.78rem' }}
                          disabled={busy || localBusy || (respDrafts[f.id] || '').trim().length < 4}
                          data-testid={`finding-respond-btn-${f.id}`}
                          onClick={() => void runAction(
                            { action: 'respond_oversight_finding', finding_id: f.id, response: (respDrafts[f.id] || '').trim() },
                            '已提交整改回应，待监管同事复核关闭',
                            () => setRespDrafts(prev => ({ ...prev, [f.id]: '' })),
                          )}
                        >
                          提交整改回应
                        </button>
                        {f.target_scope !== 'workflow' && (
                          <button
                            type="button"
                            className="dag-mini-btn"
                            disabled={busy || localBusy}
                            onClick={() => void runAction(
                              { action: 'force_pause', branch_key: f.target_scope, reason: `采纳监管纠偏「${f.title}」暂停该低效分支` },
                              `已采纳纠偏并暂停分支 ${f.target_scope}`,
                            )}
                          >
                            采纳纠偏并暂停 {f.target_scope}
                          </button>
                        )}
                      </div>
                    )}
                    {!isOwningOverseer && isLeadArbiter && executableSubBranches.length > 0 && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: '5px 8px', background: '#f7f5fc', borderRadius: 7, border: '1px solid #e2daf5' }}>
                        <span style={{ fontSize: '.75rem', fontWeight: 620, color: '#3b2478' }}>🧭 主控裁决转发：</span>
                        <select
                          value={arbBranchDrafts[f.id] || (executableSubBranches.some(b => b.branch_key === f.target_scope) ? f.target_scope : executableSubBranches[0]?.branch_key || '')}
                          onChange={e => setArbBranchDrafts(prev => ({ ...prev, [f.id]: e.target.value }))}
                          style={{ height: 28, fontSize: '.76rem', width: 'auto' }}
                          data-testid={`finding-arbitrate-branch-${f.id}`}
                        >
                          {executableSubBranches.map(b => (
                            <option key={b.branch_key} value={b.branch_key}>
                              {b.branch_key}{b.assignee_member_id ? ` (@${b.assignee_member_id})` : ''}
                            </option>
                          ))}
                        </select>
                        <input
                          value={arbInstDrafts[f.id] || ''}
                          onChange={e => setArbInstDrafts(prev => ({ ...prev, [f.id]: e.target.value }))}
                          placeholder="输入主控批准的具体整改/补测指令（转发后自动同步主控与监管）"
                          style={{ flex: 1, minWidth: 200, height: 28, fontSize: '.76rem' }}
                          data-testid={`finding-arbitrate-input-${f.id}`}
                        />
                        <button
                          type="button"
                          className="button primary"
                          style={{ height: 28, fontSize: '.75rem' }}
                          disabled={busy || localBusy || (arbInstDrafts[f.id] || '').trim().length < 4}
                          data-testid={`finding-arbitrate-btn-${f.id}`}
                          onClick={() => {
                            const tgt = arbBranchDrafts[f.id]
                              || (executableSubBranches.some(b => b.branch_key === f.target_scope) ? f.target_scope : executableSubBranches[0]?.branch_key || '');
                            void runAction(
                              {
                                action: 'arbitrate_oversight_finding',
                                finding_id: f.id,
                                decision: 'forward_to_branch',
                                target_branch: tgt,
                                instruction: (arbInstDrafts[f.id] || '').trim(),
                              },
                              `主控已裁决并转发子任务「${tgt}」执行整改`,
                              () => setArbInstDrafts(prev => ({ ...prev, [f.id]: '' })),
                            );
                          }}
                        >
                          主控裁决并转发整改
                        </button>
                      </div>
                    )}
                    {isOwningOverseer && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          value={resDrafts[f.id] || ''}
                          onChange={e => setResDrafts(prev => ({ ...prev, [f.id]: e.target.value }))}
                          placeholder="填写复核确认说明（仅监管同事本人有权关闭）"
                          style={{ flex: 1, minWidth: 200, height: 30, fontSize: '.79rem' }}
                          data-testid={`finding-resolve-input-${f.id}`}
                        />
                        <button
                          type="button"
                          className="button primary"
                          style={{ height: 30, fontSize: '.78rem' }}
                          disabled={busy || localBusy}
                          data-testid={`finding-resolve-btn-${f.id}`}
                          onClick={() => void runAction(
                            {
                              action: 'resolve_oversight_finding',
                              finding_id: f.id,
                              decision: 'resolved',
                              resolution_note: (resDrafts[f.id] || '').trim() || '监管同事已复核整改证据并确认闭环',
                            },
                            '监管发现已复核关闭',
                          )}
                        >
                          ✓ 复核确认关闭
                        </button>
                        <button
                          type="button"
                          className="button"
                          style={{ height: 30, fontSize: '.78rem' }}
                          disabled={busy || localBusy}
                          onClick={() => void runAction(
                            {
                              action: 'resolve_oversight_finding',
                              finding_id: f.id,
                              decision: 'dismissed',
                              resolution_note: (resDrafts[f.id] || '').trim() || '监管同事撤回本条发现',
                            },
                            '已撤回监管发现',
                          )}
                        >
                          撤回
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export type BackupDelegateDraft = {
  member_id: string;
  member_name?: string;
  note?: string;
  status?: string;
  agent_name?: string;
  harness?: string;
};

/**
 * Reusable Dynamic Parallel Split + Backup Delegate Pool configurator.
 * Explicitly allows adding backup delegates EVEN WHEN both `lead` and the primary subtask belong to self,
 * so split shards load-balance round-robin across [primary (incl. self), ...accepted backup delegates].
 */
export function BackupDelegatePoolSection({
  allowSplit,
  maxSplits,
  backupDelegates,
  colleagues,
  primaryMemberId,
  disabled = false,
  testIdPrefix,
  onChangeAllowSplit,
  onChangeMaxSplits,
  onChangeBackups,
}: {
  allowSplit: boolean;
  maxSplits: number;
  backupDelegates: BackupDelegateDraft[];
  colleagues: Row[];
  primaryMemberId?: string;
  disabled?: boolean;
  testIdPrefix: string;
  onChangeAllowSplit: (v: boolean) => void;
  onChangeMaxSplits: (v: number) => void;
  onChangeBackups: (next: BackupDelegateDraft[]) => void;
}) {
  const [pickId, setPickId] = useState('');
  const existingIds = new Set(backupDelegates.map(b => String(b.member_id)));
  const availableColleagues = colleagues.filter(
    m => String(m.id) !== String(primaryMemberId || '') && !existingIds.has(String(m.id)),
  );
  const canAddMore = backupDelegates.length < 6 && availableColleagues.length > 0;

  function addBackup(memberId: string) {
    const mid = memberId.trim();
    if (!mid || existingIds.has(mid) || backupDelegates.length >= 6) return;
    const found = colleagues.find(c => String(c.id) === mid);
    onChangeBackups([
      ...backupDelegates,
      {
        member_id: mid,
        member_name: found ? String(found.name || mid) : mid,
        note: '',
        status: 'pending_acceptance',
      },
    ]);
    setPickId('');
  }

  function removeBackup(memberId: string) {
    onChangeBackups(backupDelegates.filter(b => String(b.member_id) !== memberId));
  }

  const backupStatusText = (st?: string) => {
    if (st === 'accepted') return '已就位';
    if (st === 'declined') return '已谢绝';
    if (st === 'pending_acceptance') return '待接收';
    return '拟邀请';
  };

  return (
    <div className="backup-pool-box" data-testid={`${testIdPrefix}-split-pool`}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <label className="checkline" style={{ margin: 0, fontSize: '.8rem', fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={allowSplit}
            disabled={disabled}
            data-testid={`${testIdPrefix}-allow-split`}
            onChange={e => onChangeAllowSplit(e.target.checked)}
          />
          <span>⚡ 允许主控自主动态分裂并行子任务</span>
        </label>
        {allowSplit && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '.78rem', color: '#3b2e66' }}>
            <span>最多分裂数</span>
            <input
              type="number"
              min={1}
              max={8}
              value={maxSplits}
              disabled={disabled}
              data-testid={`${testIdPrefix}-max-splits`}
              onChange={e => {
                const n = Math.min(8, Math.max(1, Math.round(Number(e.target.value) || 2)));
                onChangeMaxSplits(n);
              }}
              style={{ width: 62, height: 28, padding: '2px 6px', fontSize: '.8rem' }}
            />
            <span className="muted">个（默认 2，硬上限 8）</span>
          </label>
        )}
      </div>

      {allowSplit && (
        <div style={{ display: 'grid', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <small className="muted" style={{ fontSize: '.75rem' }}>
              备选并行委派池（可选，最多 6 人；即使主控与主负责人都是本人也可添加，分裂后将在「主负责人 + 所有已同意备选人」间自动均分）
            </small>
          </div>
          {backupDelegates.length > 0 && (
            <div className="backup-pool-chips" data-testid={`${testIdPrefix}-backup-chips`}>
              {backupDelegates.map((bk, idx) => {
                const matched = colleagues.find(c => String(c.id) === String(bk.member_id));
                const name = bk.member_name || (matched ? String(matched.name || bk.member_id) : bk.member_id);
                const tone = bk.status === 'accepted' ? 'overlay' : bk.status === 'declined' ? 'danger' : 'warn';
                return (
                  <span key={bk.member_id} className={`backup-chip st-${tone}`} data-testid={`${testIdPrefix}-backup-chip-${bk.member_id}`}>
                    <span>备选 #{idx + 1}: <b>{name}</b> (@{bk.member_id})</span>
                    {bk.status && <span className={`tuning-pill ${tone}`} style={{ fontSize: '.68rem', padding: '0 5px' }}>{backupStatusText(bk.status)}</span>}
                    {bk.agent_name && <small className="muted">· {bk.agent_name}</small>}
                    {!disabled && (
                      <button
                        type="button"
                        aria-label={`移除备选委派人 ${bk.member_id}`}
                        data-testid={`${testIdPrefix}-backup-remove-${bk.member_id}`}
                        onClick={() => removeBackup(bk.member_id)}
                        style={{ background: 'none', border: 0, cursor: 'pointer', color: '#8f3a4a', fontWeight: 700, padding: '0 2px', lineHeight: 1 }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
          )}
          {colleagues.length > 0 && canAddMore && !disabled && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <select
                aria-label="添加备选委派人"
                data-testid={`${testIdPrefix}-backup-select`}
                value={pickId}
                onChange={e => setPickId(e.target.value)}
                style={{ flex: 1, minWidth: 200, maxWidth: 320, height: 30, fontSize: '.79rem' }}
              >
                <option value="">+ 选择备选委派人 {backupDelegates.length + 1}（同事接受后自动加入均分池）</option>
                {availableColleagues.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.name} (@{m.id})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="dag-mini-btn"
                style={{ height: 30, padding: '0 10px' }}
                disabled={!pickId}
                data-testid={`${testIdPrefix}-backup-add-btn`}
                onClick={() => addBackup(pickId)}
              >
                + 加入备选池
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Prominent top-of-workbench banner when the currently logged-in colleague has any pending
 * backup-delegate-pool invite across the workflow's branches.
 */
export function BackupDelegateInviteBanner({
  wf,
  branches,
  me,
  busy,
  onRunControl,
}: {
  wf: Row;
  branches: Row[];
  me: Identity;
  busy: boolean;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
}) {
  const myId = me.member.id;
  const pendingInvites = branches.flatMap(b => {
    const list: Row[] = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
    const hit = list.find(x => String(x?.member_id) === myId && x?.status === 'pending_acceptance');
    return hit ? [{ branch: b, invite: hit }] : [];
  });

  const myAgentsQ = useData('/tuning/codexweb/instances', pendingInvites.length > 0, 5000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];

  const [activeKey, setActiveKey] = useState<string>('');
  const [agentId, setAgentId] = useState<string>('');
  const [harness, setHarness] = useState<'dsh' | 'codex' | 'agy'>('dsh');
  const [projectPath, setProjectPath] = useState<string>('');
  const [consent, setConsent] = useState<boolean>(false);
  const [localBusy, setLocalBusy] = useState<boolean>(false);
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    if (!myAgents.length) return;
    if (!agentId || !myAgents.some(a => String(a.id) === agentId)) {
      const firstReady = myAgents.find(a => a.state === 'ready') || myAgents[0];
      if (firstReady?.id) setAgentId(String(firstReady.id));
    }
  }, [myAgents, agentId]);

  if (pendingInvites.length === 0) return null;

  const taskSubdirPreview = buildTaskSubdirPreview(wf.task_number, wf.title);

  return (
    <div style={{ display: 'grid', gap: 8, marginBottom: 8 }} data-testid="backup-delegate-invite-banner">
      {pendingInvites.map(({ branch, invite }) => {
        const expanded = activeKey === branch.branch_key;
        const defaultAmPath = String(
          branch.project_path && String(branch.project_path).startsWith('projects/AM-')
            ? branch.project_path
            : inferAmCategoryPath(branch.role, branch.track),
        );
        const branchSkills: string[] = Array.isArray(branch.skills_json) && branch.skills_json.length
          ? branch.skills_json.map(String)
          : [String(branch.skill_ref || 'agent-led-inference-tuner')];
        const effPath = projectPath || defaultAmPath;

        return (
          <div
            key={branch.branch_key}
            className="reconcile-box"
            style={{ background: '#f6f2ff', borderColor: '#bfb0ef', padding: '10px 13px' }}
            data-testid={`backup-invite-card-${branch.branch_key}`}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ fontSize: '.84rem', color: '#2f1f66' }}>
                <b>📩 备选并行执行池邀请：</b>
                子任务 <b>{branch.branch_key} · {branch.title}</b>（最多分裂 {branch.max_splits || 2} 个并行分片）邀请您加入备选委派池；
                主控自主分裂任务时将在「主负责人 + 所有已同意备选人」间自动均分负载。
                {invite.note ? <span className="muted"> 说明：{invite.note}</span> : null}
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className="button primary small"
                  disabled={busy || localBusy}
                  data-testid={`backup-invite-expand-${branch.branch_key}`}
                  onClick={() => {
                    if (expanded) {
                      setActiveKey('');
                    } else {
                      setActiveKey(branch.branch_key);
                      setHarness((branch.harness || 'dsh') as 'dsh' | 'codex' | 'agy');
                      setProjectPath(defaultAmPath);
                      setConsent(false);
                      setErr(null);
                    }
                  }}
                >
                  {expanded ? '收起' : '选择 CodexWeb 接收加入'}
                </button>
                <button
                  type="button"
                  className="button small"
                  disabled={busy || localBusy}
                  data-testid={`backup-invite-decline-${branch.branch_key}`}
                  onClick={async () => {
                    setLocalBusy(true);
                    setErr(null);
                    try {
                      await onRunControl(
                        { action: 'decline_backup_delegate', branch_key: branch.branch_key },
                        `已谢绝加入 ${branch.branch_key} 备选并行池`,
                      );
                    } catch (e2) {
                      setErr(e2);
                    } finally {
                      setLocalBusy(false);
                    }
                  }}
                >
                  暂不加入
                </button>
              </div>
            </div>

            {expanded && (
              <div style={{ display: 'grid', gap: 8, paddingTop: 6, borderTop: '1px dashed #d4c8f6' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
                  <Field label="选择您名下的托管或外部 CodexWeb 实例">
                    <select
                      data-testid={`backup-accept-agent-${branch.branch_key}`}
                      value={agentId}
                      onChange={e => setAgentId(e.target.value)}
                      disabled={busy || localBusy}
                    >
                      {myAgents.map(a => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.kind === 'managed' ? '托管容器' : '外部自建'} · {a.state})
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="执行 Harness">
                    <select
                      data-testid={`backup-accept-harness-${branch.branch_key}`}
                      value={harness}
                      onChange={e => setHarness(e.target.value as 'dsh' | 'codex' | 'agy')}
                      disabled={busy || localBusy}
                    >
                      <option value="dsh">DSH</option>
                      <option value="codex">Codex</option>
                      <option value="agy">AGY</option>
                    </select>
                  </Field>
                </div>
                <ProjectSkillReadinessPicker
                  agentId={agentId}
                  defaultProjectPath={defaultAmPath}
                  taskSubdir={taskSubdirPreview}
                  requiredSkills={branchSkills}
                  projectPath={effPath}
                  onProjectPathChange={setProjectPath}
                  disabled={busy || localBusy}
                  testIdPrefix={`backup-accept-${branch.branch_key}`}
                />
                <label className="checkline" style={{ margin: 0, fontSize: '.79rem' }}>
                  <input
                    type="checkbox"
                    checked={consent}
                    data-testid={`backup-accept-consent-${branch.branch_key}`}
                    onChange={e => setConsent(e.target.checked)}
                    disabled={busy || localBusy}
                  />
                  <span>同意加入并行备选执行池，并授权 AgentMesh 服务端在主控分裂并行分片时通过受限 A2A 通道向我所选 CodexWeb 自动派单（隐私隔离：他人不可直跳进入我的 CodexWeb，随时可退出撤销）</span>
                </label>
                <div className="row-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy || localBusy || !consent}
                    data-testid={`backup-accept-submit-${branch.branch_key}`}
                    onClick={async () => {
                      setLocalBusy(true);
                      setErr(null);
                      try {
                        await onRunControl(
                          {
                            action: 'accept_backup_delegate',
                            branch_key: branch.branch_key,
                            agent_id: agentId || myAgents[0]?.id || 'managed-default',
                            harness,
                            project_path: effPath,
                            overwrite_outdated_skills: true,
                          },
                          `已加入 ${branch.branch_key} 并行备选执行池，主控分裂时将自动均分负载`,
                        );
                        setActiveKey('');
                      } catch (e2) {
                        setErr(e2);
                      } finally {
                        setLocalBusy(false);
                      }
                    }}
                  >
                    确认加入备选并行池
                  </button>
                </div>
                <ErrorMessage error={err} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
