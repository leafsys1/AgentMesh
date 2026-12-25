import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Badge, ErrorMessage, Field, Icon, api, chineseDate, useData, type Identity, type Row,
} from './core';
import { SkillLogicGraph, type SkillGraphData, type SkillVersionMeta } from './SkillLogicGraph';
import { BackupDelegatePoolSection, BranchDelegationDrawer, type BackupDelegateDraft } from './tuning-collab';
import { QuotaFallbackEditor, normalizeQuotaFallbackDrafts, type QuotaFallbackDraft } from './tuning-quota-fallback';
import { MarkdownDocument } from './markdown-document';
import { BranchSideChatPane } from './tuning-sidechat';

export type EventDetailLine = { label: string; text: string; mono?: boolean; tone?: string };

export function extractEventDetailLines(ev: Row): EventDetailLine[] {
  const d: Row = ev?.detail_json && typeof ev.detail_json === 'object' ? ev.detail_json : {};
  const lines: EventDetailLine[] = [];
  const push = (label: string, val: unknown, opts?: { mono?: boolean; tone?: string }) => {
    const s = String(val ?? '').trim();
    if (!s) return;
    if (lines.some(x => x.text === s)) return;
    lines.push({ label, text: s, mono: opts?.mono, tone: opts?.tone });
  };
  push('原因', d.reason, { tone: ev?.kind?.includes('pause') || ev?.kind?.includes('quarantine') || ev?.kind?.includes('terminate') ? 'warn' : undefined });
  push('正文', d.summary);
  push('提问', d.question, { tone: 'warn' });
  push('答复', d.answer, { tone: 'overlay' });
  push('说明', d.note);
  push('派单', d.run_label);
  push('独占范围', d.scope_contract);
  push('终止条件', d.termination_criteria);
  push('证据', d.evidence_ref || d.evidence, { mono: true });
  push('错误', d.error || d.error_message, { tone: 'danger' });
  if (Array.isArray(d.artifact_refs) && d.artifact_refs.length > 0) {
    push('产物', d.artifact_refs.map(String).join(' · '), { mono: true });
  }
  const metaTags: string[] = [];
  if (Number(d.tokens_delta || 0) > 0) metaTags.push(`Token +${Number(d.tokens_delta).toLocaleString()}`);
  if (d.stop_status) metaTags.push(`停机态: ${String(d.stop_status)}`);
  if (d.outcome) metaTags.push(`归类: ${String(d.outcome)}`);
  if (Array.isArray(d.affected_branches) && d.affected_branches.length > 0) {
    metaTags.push(`涉及分支: ${d.affected_branches.join('、')}`);
  }
  if (d.usage_unconfirmed === true) metaTags.push('用量待核对');
  if (metaTags.length > 0) {
    lines.push({ label: '元数据', text: metaTags.join(' ｜ '), mono: true });
  }
  return lines;
}

export function pickBranchFullReport(branch: Row, branchEvents: Row[] = []): { text: string; at: string | null; source: string } {
  const rt: Row = branch?.runtime_context_json && typeof branch.runtime_context_json === 'object' ? branch.runtime_context_json : {};
  const summaryText = String(branch?.last_summary || '').trim();
  const metaAt = rt.summary_meta?.at ? String(rt.summary_meta.at) : null;
  const metaMs = metaAt ? (Date.parse(metaAt) || 0) : 0;
  const fullReply = String(rt.last_full_reply || '').trim();
  const fullAt = rt.last_full_reply_at ? String(rt.last_full_reply_at) : null;
  const fullMs = fullAt ? (Date.parse(fullAt) || 0) : 0;

  // Prefer last_full_reply ONLY when it is at least as fresh as summary_meta and carries richer content
  if (fullReply && fullReply.length > summaryText.length && (!metaMs || !fullMs || fullMs >= metaMs - 2500)) {
    return { text: fullReply, at: fullAt || metaAt || branch?.updated_at || null, source: String(rt.last_full_reply_source || 'live_sync') };
  }

  // Fallback for pre-1.3.102 records: check latest substantive event for this branch (milestone/answer/question/pause)
  const richEv = branchEvents.find(ev => {
    const d = ev?.detail_json || {};
    const txt = String(d.summary || d.answer || d.question || d.reason || '').trim();
    return txt.length > 0 && ['milestone', 'branch_answered', 'branch_question', 'force_paused', 'branch_terminated'].includes(String(ev.kind || ''));
  });
  if (richEv) {
    const d = richEv.detail_json || {};
    const evText = String(d.summary || d.answer || d.question || d.reason || '').trim();
    const evMs = richEv.created_at ? (Date.parse(String(richEv.created_at)) || 0) : 0;
    if (evText.length > summaryText.length && (!metaMs || evMs >= metaMs - 10000)) {
      return { text: evText, at: String(richEv.created_at || ''), source: String(richEv.kind || 'event') };
    }
  }

  return { text: summaryText, at: metaAt || branch?.updated_at || null, source: String(rt.summary_meta?.source || 'summary') };
}

export const BRANCH_STATUS_LABELS: Record<string, string> = {
  queued: '待门禁',
  idle: '待命',
  running: '执行中',
  paused: '已暂停',
  paused_guardrail: '守护暂停',
  quarantined: '已隔离',
  waiting_answer: '等回复',
  signed: '已签收',
  completed: '已完成',
  cancelled: '已取消',
};

export const HARNESS_LABELS: Record<string, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  agy: 'AGY',
};

export type HarnessEffortOption = {
  id: string;
  label?: string;
  description?: string;
};

export type HarnessModelOption = {
  id: string;
  name: string;
  description?: string;
  provider?: string;
  provider_name?: string;
  is_default?: boolean;
  default_effort?: string;
  efforts?: HarnessEffortOption[];
};

export type ModelsByHarness = {
  dsh?: HarnessModelOption[];
  codex?: HarnessModelOption[];
  agy?: HarnessModelOption[];
};

export const EFFORT_LABELS: Record<string, string> = {
  off: '关闭 (off)',
  minimal: '极简 (minimal)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '超高 (xhigh)',
  max: '极高 (max)',
  ultra: '极限 (ultra)',
};

export function formatEffortLabel(id?: string | null, rawLabel?: string): string {
  const key = String(id || '').trim().toLowerCase();
  if (!key) return '';
  return EFFORT_LABELS[key] || rawLabel || String(id);
}

export function formatModelEffortBadge(branch?: Row | null): string {
  if (!branch) return '';
  const m = String(branch.llm_model || '').trim();
  const e = String(branch.reasoning_effort || '').trim();
  if (!m && !e) return '';
  const eShort = e ? (EFFORT_LABELS[e.toLowerCase()]?.split(' ')[0] || e) : '';
  if (m && eShort) return `${m} · ${eShort}`;
  if (m) return m;
  return `思考:${eShort}`;
}

export function HarnessModelEffortPicker({
  harness,
  modelsByHarness,
  model,
  effort,
  loading = false,
  sourceNote = '',
  disabled = false,
  testIdPrefix = 'model-picker',
  onChange,
}: {
  harness: 'dsh' | 'codex' | 'agy';
  modelsByHarness?: ModelsByHarness | null;
  model: string;
  effort: string;
  loading?: boolean;
  sourceNote?: string;
  disabled?: boolean;
  testIdPrefix?: string;
  onChange: (next: { llm_provider: string; llm_model: string; reasoning_effort: string }) => void;
}) {
  const models: HarnessModelOption[] = Array.isArray(modelsByHarness?.[harness]) ? (modelsByHarness?.[harness] || []) : [];
  const defaultModel = models.find(m => m.is_default) || models[0] || null;
  const matchedModel = model ? (models.find(m => m.id === model) || null) : defaultModel;
  const efforts: HarnessEffortOption[] = Array.isArray(matchedModel?.efforts) ? matchedModel.efforts : [];
  const defaultEff = matchedModel?.default_effort || '';

  return (
    <div className="tuning-form-grid" data-testid={`${testIdPrefix}-wrap`}>
      <Field
        label="执行模型（读取自 CodexWeb）"
        hint={
          loading && models.length === 0
            ? `正在从 CodexWeb 实时读取 ${HARNESS_LABELS[harness]} 可用模型…`
            : models.length > 0
              ? `当前 ${HARNESS_LABELS[harness]} 实测可用 ${models.length} 个模型${sourceNote ? ` · ${sourceNote}` : ''}`
              : `${HARNESS_LABELS[harness]} 暂未上报可选模型（留空使用默认）`
        }
      >
        <select
          aria-label="执行模型"
          data-testid={`${testIdPrefix}-model`}
          value={model}
          disabled={disabled}
          onChange={e => {
            const nextId = e.target.value;
            const picked = models.find(m => m.id === nextId) || null;
            const nextEfforts = Array.isArray(picked?.efforts) ? picked.efforts : (defaultModel?.efforts || []);
            const keepEffort = effort && nextEfforts.some(x => x.id === effort) ? effort : '';
            onChange({
              llm_provider: picked?.provider || '',
              llm_model: nextId,
              reasoning_effort: keepEffort,
            });
          }}
        >
          <option value="">
            {defaultModel
              ? `跟随 ${HARNESS_LABELS[harness]} 默认（${defaultModel.name}）`
              : `跟随 ${HARNESS_LABELS[harness]} 默认模型`}
          </option>
          {models.map(m => (
            <option key={`${m.provider || harness}:${m.id}`} value={m.id}>
              {m.name}
              {m.provider_name && m.provider && m.provider !== 'codex' && m.provider !== 'agy' ? ` · ${m.provider_name}` : ''}
              {m.is_default ? '（默认）' : ''}
            </option>
          ))}
          {model && !models.some(m => m.id === model) && (
            <option value={model}>{model}（当前配置）</option>
          )}
        </select>
      </Field>
      <Field
        label="思考强度（Reasoning Effort）"
        hint={efforts.length > 0 ? `支持 ${efforts.length} 档强度，留空则沿用模型默认` : '当前模型/Harness 未暴露独立思考强度档位'}
      >
        <select
          aria-label="思考强度"
          data-testid={`${testIdPrefix}-effort`}
          value={effort}
          disabled={disabled || (efforts.length === 0 && !effort)}
          onChange={e => {
            onChange({
              llm_provider: matchedModel?.provider || '',
              llm_model: model,
              reasoning_effort: e.target.value,
            });
          }}
        >
          <option value="">
            {defaultEff ? `跟随模型默认（${formatEffortLabel(defaultEff)}）` : '跟随模型默认'}
          </option>
          {efforts.map(ef => (
            <option key={ef.id} value={ef.id} title={ef.description || ''}>
              {formatEffortLabel(ef.id, ef.label)}
            </option>
          ))}
          {effort && !efforts.some(ef => ef.id === effort) && (
            <option value={effort}>{formatEffortLabel(effort)}（当前配置）</option>
          )}
        </select>
      </Field>
    </div>
  );
}

export function branchStatus(branch: Row) {
  if (branch.status === 'queued') return branch.track === 'track_formal' && !branch.design_ready ? '待准入' : '待启动';
  if (branch.status === 'idle') return branch.runtime_context_json?.never_started ? '待启动' : '会话待命';
  if (branch.status === 'running') return '会话执行中';
  if (branch.status === 'cancelled' && branch.runtime_context_json?.cancel_reason === 'skipped_unstarted_on_signoff') return '未启动 · 已跳过';
  if (branch.status === 'completed' && branch.role !== 'master' && (branch.runtime_context_json?.never_started === true || (branch.track === 'track_formal' && !branch.design_ready && !branch.session_id))) return '未启动 · 已跳过';
  return BRANCH_STATUS_LABELS[branch.status] || branch.status;
}

export const JOB_LABELS: Record<string, string> = {
  queued: '实验排队', starting: '实验启动中', stopping: '实验停止中', running: '实验运行中', started: '实验运行中', heartbeat: '实验运行中',
  exited: '实验已退出', completed: '实验已结束', verified: '实验已验核', failed: '实验失败',
  stopped: '实验已停止', cancelled: '实验已取消', stale: '实验心跳超时', unknown: '实验状态未知',
};

export function ExperimentStatus({ branch, wf }: { branch: Row; wf: Row }) {
  const job = branch.runtime_context_json?.external_job;
  const state = branch.skill_graph?.runtime?.external_job_status ?? job?.status;
  const outdated = job && (!job.job_id || Number(job.objective_version) !== Number(wf.objective_version)
    || Number(job.branch_epoch) !== Number(branch.epoch) || (job.branch_key && job.branch_key !== branch.branch_key)
    || (['started', 'running', 'heartbeat'].includes(state) && (!['idle', 'running', 'waiting_answer'].includes(branch.status) || wf.status !== 'running')));
  const text = !job ? '实验未接入' : outdated ? '实验待核对' : Object.hasOwn(JOB_LABELS, state) ? JOB_LABELS[state] : JOB_LABELS.unknown;
  const title = job ? [job.job_id, job.updated_at, job.evidence_ref].filter(Boolean).join(' · ') : '未收到外部作业状态，无法判断机器是否在执行实验';
  return <span className={`tuning-pill ${outdated || state === 'stale' ? 'warn' : state === 'failed' ? 'danger' : text === JOB_LABELS.running ? 'formal' : ''}`} title={title} data-job-id={job?.job_id} data-job-status={outdated ? 'unknown' : state} data-testid={`experiment-state-${branch.branch_key}`}>{text}</span>;
}

function fmtTokens(n: unknown) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function fileBasename(p?: string) {
  if (!p) return '';
  const parts = String(p).split('/');
  return parts[parts.length - 1] || p;
}

function structuredRows(summary: Row | null) {
  const sections = [
    ['done', '本轮工作', 'formal'], ['gain', '上报收益', 'overlay'],
    ['issue', '发现问题', 'warn'], ['next', '建议下一步', 'fast'],
  ];
  return sections.flatMap(([field, label, tone]) => {
    const body = summary?.[field];
    return typeof body === 'string' && body.trim() ? [{ label, tone, body }] : [];
  });
}

const ATTRIBUTION_STAGES = [
  ['operator_developed', '算子开发'], ['standalone_verified', '单算子验证'],
  ['framework_integrated', '框架集成'], ['runtime_hit_verified', '真实请求命中'],
  ['e2e_gain_verified', '端到端收益'],
];

function operatorEvidence(branch: Row) {
  const attr = branch.skill_graph?.runtime?.operator_attribution;
  const notReady = branch.track === 'track_formal' && !branch.design_ready;
  const notStarted = branch.status === 'queued' || branch.runtime_context_json?.never_started;
  return ATTRIBUTION_STAGES.map(([key, label]) => {
    const item = attr?.[key];
    const ref = attr?.evidence_refs?.[key];
    const verified = item === true && typeof ref === 'string' && ref.trim().length > 0;
    const status = notReady ? '待准入' : notStarted ? '待启动' : verified ? '已验证' : '待取证';
    return { label, st: status === '已验证' ? 'done' : 'pending', status, ref: status === '已验证' ? ref : '' };
  });
}

function isPendingSession(sid: unknown) {
  const s = String(sid || '');
  return !s || s.includes('_pending_');
}

function useEscapeClose(enabled: boolean, onClose: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (document.querySelector('dialog[open]')) return;
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, onClose]);
}

/** Compact Modal #1: Triggered when clicking a node in the main flow graph.
 *  Shows ONLY what matters: Progress Summary + Subtask Skill Step Flow Graph + quick actions. */
export function SubtaskProgressModal({
  wf,
  branch,
  me,
  members = [],
  events = [],
  waits = [],
  dispatches = [],
  experiments = [],
  canManageWorkflow = true,
  canEditBranch = true,
  canInteractDelegation = true,
  initialDelegationOpen = false,
  initialTab = 'overview',
  busy,
  onClose,
  onEdit,
  onSwitchHarness,
  onRunControl,
  onOpenModal,
}: {
  wf: Row;
  branch: Row;
  me?: Identity;
  members?: Row[];
  events?: Row[];
  waits?: Row[];
  dispatches?: Row[];
  experiments?: Row[];
  canManageWorkflow?: boolean;
  canEditBranch?: boolean;
  canInteractDelegation?: boolean;
  initialDelegationOpen?: boolean;
  initialTab?: 'overview' | 'timeline' | 'waits' | 'rules' | 'sidechat';
  busy: boolean;
  onClose: () => void;
  onEdit: () => void;
  onSwitchHarness: (targetHarness: 'dsh' | 'codex' | 'agy') => void;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<void>;
  onOpenModal: (modal: { kind: string; branch_key?: string }) => void;
}) {
  const cache = useQueryClient();
  const [modalTab, setModalTab] = useState<'overview' | 'timeline' | 'waits' | 'rules' | 'sidechat'>(initialTab);
  const [promptOpen, setPromptOpen] = useState(false);
  const [delegationOpen, setDelegationOpen] = useState(initialDelegationOpen);
  const effectiveRulesText = String(wf.effective_orchestration_rules || wf.objective_json?.orchestration_rules || '');
  const effectiveStorageRoot = String(wf.effective_remote_storage_root || wf.objective_json?.remote_storage_root || '');
  const defaultRulesText = String(wf.default_orchestration_rules || effectiveRulesText);
  const defaultStorageRoot = String(wf.default_remote_storage_root || effectiveStorageRoot);
  const rulesVersion = Number(wf.orchestration_rules_version || wf.objective_json?.orchestration_rules_version || 1);
  const [rulesDraft, setRulesDraft] = useState<string>(effectiveRulesText);
  const [storageRootDraft, setStorageRootDraft] = useState<string>(effectiveStorageRoot);
  const [rulesNoteDraft, setRulesNoteDraft] = useState<string>('');
  const [notifyLeadOnSave, setNotifyLeadOnSave] = useState<boolean>(true);
  const [rulesDirty, setRulesDirty] = useState<boolean>(false);
  useEffect(() => {
    setDelegationOpen(initialDelegationOpen);
    setModalTab(initialTab);
  }, [branch.branch_key, initialDelegationOpen, initialTab]);
  useEffect(() => {
    if (!rulesDirty) {
      setRulesDraft(effectiveRulesText);
      setStorageRootDraft(effectiveStorageRoot);
    }
  }, [effectiveRulesText, effectiveStorageRoot, rulesDirty]);
  const [promptText, setPromptText] = useState('');
  const [promptBaseVer, setPromptBaseVer] = useState<number>(Number(wf.objective_version || 1));
  const [promptBaseEpoch, setPromptBaseEpoch] = useState<number>(Number(branch.epoch || 1));
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [reconcileChecked, setReconcileChecked] = useState(false);
  const [reconcileEvidence, setReconcileEvidence] = useState('');
  const [termOpen, setTermOpen] = useState(false);
  const [termOutcome, setTermOutcome] = useState<'converged' | 'pruned_redundant' | 'pruned_no_progress' | 'aborted'>('converged');
  const [termReason, setTermReason] = useState('');
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [summaryCollapsed, setSummaryCollapsed] = useState(() => window.matchMedia('(max-width: 610px)').matches);
  const [showRawSummary, setShowRawSummary] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localMsg, setLocalMsg] = useState('');
  const [err, setErr] = useState<unknown>(null);

  const curHarness = ((branch.harness || 'dsh').toLowerCase()) as 'dsh' | 'codex' | 'agy';
  const rt: Row = branch.runtime_context_json || {};
  const artifacts: Row[] = Array.isArray(rt.intermediate_artifacts) ? rt.intermediate_artifacts : [];
  const handoffs: Row[] = Array.isArray(branch.handoff_history_json) ? branch.handoff_history_json : [];
  const replyHistory: Row[] = Array.isArray(rt.reply_history) ? rt.reply_history : [];
  const skills: string[] = Array.isArray(branch.skills_json) && branch.skills_json.length ? branch.skills_json : [branch.skill_ref].filter(Boolean);
  const quarantinedLeases: Row[] = Array.isArray(branch.quarantined_leases) ? branch.quarantined_leases : [];
  const hasQuarantine = branch.status === 'quarantined' || quarantinedLeases.length > 0 || Number(branch.quarantined_leases_count || 0) > 0;
  const wfPaused = wf.status === 'paused';
  const wfCompleted = wf.status === 'completed';
  const wfWaitingReview = wf.status === 'waiting_review';
  const isFormalUnready = (branch.track === 'track_formal' && !branch.design_ready) || branch.status === 'queued' || rt.never_started === true;
  const isBusy = busy || localBusy;
  const branchEvents = events.filter(ev => ev.branch_key === branch.branch_key || (branch.role === 'master' && (!ev.branch_key || ev.kind === 'force_paused' || ev.kind === 'workflow_resumed')));
  const branchMilestones = branchEvents.filter(ev => ev.kind === 'milestone');
  const branchWaits = waits.filter(w => w.from_branch === branch.branch_key || w.to_branch === branch.branch_key);
  const openBranchWaits = branchWaits.filter(w => w.status === 'open');
  const branchDispatches = dispatches.filter(d => d.branch_key === branch.branch_key);
  const branchExperiments = experiments.filter(ex => ex.branch_key === branch.branch_key);
  const latestPauseEv = events.find(ev => ev.kind === 'force_paused' || ev.kind === 'guardrail_review_requested') || null;
  const pauseReasonText = String(latestPauseEv?.detail_json?.reason || '').trim();

  const summaryText = String(branch.last_summary || '');
  const fullReport = pickBranchFullReport(branch, branchEvents);
  const displaySummaryText = fullReport.text || summaryText;
  const summaryLong = displaySummaryText.length > 180 || displaySummaryText.split('\n').length > 5;
  const pendingSess = isPendingSession(branch.session_id);

  useEscapeClose(!isBusy, onClose);

  const canSendPrompt = !wfPaused && !wfCompleted && !wfWaitingReview && !hasQuarantine && !isFormalUnready && ['idle', 'running', 'waiting_answer'].includes(branch.status);
  const promptDisabledReason = wfPaused
    ? '工作流已全局暂停，请先在顶部点击「恢复运行」后再发指令'
    : wfCompleted
      ? '工作流已结项，禁止下发新指令'
      : wfWaitingReview
        ? '工作流处于待独立审核状态，请先撤回送审单后再下发指令'
        : hasQuarantine
          ? '分支处于故障隔离状态，请先完成「核对放卡」并填写现场清理证据'
          : isFormalUnready
            ? branch.track === 'track_formal' && !branch.design_ready ? '正式分支尚未通过 DESIGN_READY，禁止下发推理指令' : '尚未启动，请先恢复此分支'
            : !['idle', 'running', 'waiting_answer'].includes(branch.status)
              ? `分支当前处于「${BRANCH_STATUS_LABELS[branch.status] || branch.status}」，请先显式恢复后再发指令`
              : undefined;

  async function doAction(body: Record<string, unknown>, okMsg: string) {
    setLocalBusy(true);
    setErr(null);
    setLocalMsg('');
    try {
      await onRunControl(body, okMsg);
      setLocalMsg(okMsg);
      return true;
    } catch (e) {
      setErr(e);
      return false;
    } finally {
      setLocalBusy(false);
    }
  }

  async function sendPrompt(e: FormEvent) {
    e.preventDefault();
    if (!promptText.trim() || !canSendPrompt) return;
    const ok = await doAction(
      {
        action: 'dispatch_dsh',
        branch_key: branch.branch_key,
        expected_objective_version: promptBaseVer,
        expected_branch_epoch: promptBaseEpoch,
        run_label: `即时指令 · ${branch.branch_key}`,
        prompt: promptText.trim(),
      },
      `已为 ${branch.branch_key} (${HARNESS_LABELS[curHarness]}) 提交指令，执行状态以会话回执为准`,
    );
    if (ok) {
      setPromptText('');
      setPromptOpen(false);
    }
  }

  async function submitReconcile(e: FormEvent) {
    e.preventDefault();
    if (!reconcileChecked) {
      setErr(new Error('请先勾选确认远端设备与残留进程已核查清理'));
      return;
    }
    if (reconcileEvidence.trim().length < 6) {
      setErr(new Error('请填写具体核查证据（至少 6 个字符，如 npu-smi / docker ps 结果）'));
      return;
    }
    const ok = await doAction(
      {
        action: 'reconcile_branch',
        branch_key: branch.branch_key,
        confirmed_clean: true,
        evidence: reconcileEvidence.trim(),
      },
      `已登记 ${branch.branch_key} 隔离核查结果`,
    );
    if (ok) {
      setReconcileOpen(false);
      setReconcileChecked(false);
      setReconcileEvidence('');
    }
  }

  return (
    <div className="am-modal-backdrop">
      <div className="am-compact-modal wide progress-modal" role="dialog" aria-modal="true" aria-label={`${branch.branch_key} 进展与子任务流程图`} data-testid={`subtask-modal-${branch.branch_key}`}>
        <div className="am-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
            <span className={`dag-dot ${branch.status}`} />
            <strong style={{ fontSize: '.98rem' }}>{branch.branch_key} · {branch.title}</strong>
            {branch.parent_branch_key && (
              <span className="tuning-pill formal" data-testid={`subtask-parent-badge-${branch.branch_key}`}>
                ↳ 分裂自 {branch.parent_branch_key}
              </span>
            )}
            <span className={`tuning-pill harness-${curHarness}`}>{HARNESS_LABELS[curHarness] || curHarness.toUpperCase()}</span>
            {branch.target_agent_id && String(branch.target_agent_id) !== String(wf.target_agent_id || '') && branch.target_agent_name && (
              <span
                className={`tuning-pill ${branch.target_agent_kind === 'external' ? 'ext' : 'overlay'}`}
                data-testid={`subtask-agent-badge-${branch.branch_key}`}
                title={`当前子任务独立运行在 CodexWeb 实例「${branch.target_agent_name}」`}
              >
                🖥️ {branch.target_agent_name}
              </span>
            )}
            {formatModelEffortBadge(branch) && (
              <span className="tuning-pill mono" data-testid={`subtask-model-badge-${branch.branch_key}`} title={`执行模型: ${branch.llm_model || '默认'} | 思考强度: ${branch.reasoning_effort || '默认'}`}>
                🧠 {formatModelEffortBadge(branch)}
              </span>
            )}
            <span className={`tuning-pill ${branch.status === 'running' || branch.status === 'signed' || branch.status === 'completed' ? 'overlay' : hasQuarantine ? 'danger' : branch.status === 'paused' || branch.status === 'paused_guardrail' || branch.status === 'waiting_answer' ? 'warn' : ''}`}>
              服务态: {branchStatus(branch)}
            </span>
            <span className="tuning-pill">
              {pendingSess ? '会话: 待创建' : '会话: 已就绪'}
            </span>
            <ExperimentStatus branch={branch} wf={wf} />
            <span className="tuning-pill">Token {fmtTokens(branch.tokens_used)}</span>
            {Number(rt.token_breakdown?.context_used || 0) > 0 && (
              <span
                className={`tuning-pill mono ${rt.pending_context_rotation || Number(rt.token_breakdown?.context_used || 0) >= Number(wf.cost_guard?.context_rotate_threshold ?? 450000) ? 'warn' : ''}`}
                data-testid={`subtask-ctx-badge-${branch.branch_key}`}
                title={`当前单会话上下文窗口用量（原生原地压缩 /compact 阈值 ${fmtTokens(Number(wf.cost_guard?.context_rotate_threshold ?? 450000))}，不新增临时会话）`}
              >
                {rt.pending_context_rotation ? '🗜️待压缩 ' : ''}上下文 {fmtTokens(rt.token_breakdown.context_used)}{Number(rt.token_breakdown.context_window || 0) > 0 ? `/${fmtTokens(rt.token_breakdown.context_window)}` : ''}
              </span>
            )}
            {Number(rt.context_rotations_count || 0) > 0 && (
              <span className="tuning-pill overlay">已压缩 ×{rt.context_rotations_count}</span>
            )}
            {rt.usage_unconfirmed === true && (
              <span className="tuning-pill warn" title={String(rt.usage_unconfirmed_reason || '中断时原生网关未返回可靠增量用量')}>用量待核对</span>
            )}
            {rt.stop_pending === true && (
              <span className="tuning-pill warn">停机确认中</span>
            )}
            {branch.active_leases_count > 0 && branch.current_resource_node && <span className="tuning-pill overlay">{branch.current_resource_node}</span>}
            {Array.isArray(wf.candidate_resources_json) && wf.candidate_resources_json.length > 0 && (() => {
              const ce: Row | null = rt.compute_env && typeof rt.compute_env === 'object' ? rt.compute_env : null;
              const ok = Boolean(ce?.ok && Number(ce?.auth_ready_count || 0) > 0);
              const denied = Boolean(ce?.denied);
              return (
                <span
                  className={`tuning-pill ${ok ? 'overlay' : denied ? 'danger' : 'warn'}`}
                  data-testid={`subtask-compute-env-${branch.branch_key}`}
                  title={
                    ok
                      ? `已从 AgentMesh 计算资源池自动下发 ${ce?.auth_ready_count}/${ce?.resources_count} 台算力机受保护凭据至 ${ce?.dir}（node .am-compute/am-ssh.mjs，免明文透传）`
                      : denied
                        ? `算力凭据未下发：${ce?.error || '无凭据权限'}`
                        : `候选算力池 (${wf.candidate_resources_json.length} 台) 将在下次派单时自动同步至 .am-compute/，也可点下方「同步算力凭据」立即推送`
                  }
                >
                  {ok ? `🔐 算力凭据 ${ce?.auth_ready_count}/${ce?.resources_count}` : denied ? '🔒 无凭据权限' : '🔐 算力凭据待同步'}
                </span>
              );
            })()}
            {quarantinedLeases.length > 0 && (
              <span className="tuning-pill danger">冻结 {quarantinedLeases.length} 卡</span>
            )}
            {!canEditBranch && (
              <span className="tuning-pill" data-testid="subtask-readonly-badge">只读查看</span>
            )}
          </div>
          <button type="button" className="button icon-button" aria-label="关闭" onClick={onClose} disabled={isBusy}>
            <Icon name="close" />
          </button>
        </div>

        <div className="am-modal-body">
          {/* Compact Subtask Inspector Tab Switcher */}
          <div className="subtask-tab-bar" role="tablist" data-testid="subtask-detail-tabs">
            <button
              type="button"
              className={modalTab === 'overview' ? 'active' : ''}
              onClick={() => setModalTab('overview')}
              data-testid="subtask-tab-overview"
            >
              状态与完整汇报
            </button>
            <button
              type="button"
              className={modalTab === 'timeline' ? 'active' : ''}
              onClick={() => setModalTab('timeline')}
              data-testid="subtask-tab-timeline"
            >
              里程碑与执行轨迹 ({branchEvents.length})
            </button>
            <button
              type="button"
              className={modalTab === 'waits' ? 'active' : ''}
              onClick={() => setModalTab('waits')}
              data-testid="subtask-tab-waits"
            >
              A2A 问答与阻塞 ({openBranchWaits.length > 0 ? `${openBranchWaits.length} 未决/` : ''}{branchWaits.length})
            </button>
            {branch.role === 'master' && (
              <button
                type="button"
                className={modalTab === 'rules' ? 'active' : ''}
                onClick={() => setModalTab('rules')}
                data-testid="subtask-tab-rules"
              >
                📜 主控默认规则 (r{rulesVersion})
              </button>
            )}
            <button
              type="button"
              className={modalTab === 'sidechat' ? 'active' : ''}
              onClick={() => setModalTab('sidechat')}
              data-testid="subtask-tab-sidechat"
            >
              💬 问进展
            </button>
          </div>

          {wfPaused && (
            <div className="tuning-summary-box" style={{ background: '#fff8ec', borderColor: '#ecc57a', fontSize: '.82rem', display: 'grid', gap: 3 }} data-testid="subtask-pause-reason-box">
              <strong style={{ color: '#8a520b' }}>⏸️ 工作流当前已全局暂停（禁止发指令、切卡或自动续跑，需先在工作台顶部点击「恢复运行」）</strong>
              {pauseReasonText && (
                <div className="tuning-md" style={{ color: '#5c3c11' }}>
                  <div className="wb-qa-role-tag"><b>暂停原因：</b></div>
                  <MarkdownDocument source={String(pauseReasonText || '')} />
                </div>
              )}
            </div>
          )}
          {hasQuarantine && (
            <div className="tuning-pill danger" style={{ justifySelf: 'start', borderRadius: 8, padding: '6px 10px' }}>
              故障隔离锁生效{quarantinedLeases.length ? `（已冻结 ${quarantinedLeases.map(l => `${l.server_id}#Die${l.die_id}`).join(', ')}）` : ''}：切流、取消与发指令均已锁定，请先点击下方「核对放卡」并填写现场清理证据。
            </div>
          )}
          {localMsg && <div className="notice-ok" role="status">{localMsg}</div>}
          <ErrorMessage error={err} />

          {me && (
            <BranchDelegationDrawer
              wf={wf}
              branch={branch}
              me={me}
              members={members}
              canManageWorkflow={canManageWorkflow}
              busy={isBusy}
              open={delegationOpen}
              onToggle={() => setDelegationOpen(v => !v)}
              onRunControl={doAction}
            />
          )}

          {modalTab === 'overview' && (
            <>
              {/* Live Subtask Status Telemetry Card */}
              <div className="subtask-live-status-card" data-testid="subtask-live-status-card">
                <div className="subtask-status-grid">
                  <div>
                    <small className="muted">当前运行态</small>
                    <div><strong>{branchStatus(branch)}</strong>{branch.assignee_member_id ? <span className="muted"> · @{branch.assignee_member_id}</span> : null}</div>
                  </div>
                  <div>
                    <small className="muted">最近活跃</small>
                    <div className="mono">{branch.updated_at ? chineseDate(branch.updated_at) : '尚无记录'}</div>
                  </div>
                  <div>
                    <small className="muted">累计进度</small>
                    <div>里程碑 <b>{branchMilestones.length}</b> · 实验 <b>{branchExperiments.length}</b> · 问答 <b>{branchWaits.length}</b> · 派单 <b>{branchDispatches.length}</b></div>
                  </div>
                  <div>
                    <small className="muted">资源与同步</small>
                    <div>
                      {branch.active_leases_count > 0
                        ? `占用 ${branch.current_resource_node || '共享卡'} (${branch.active_leases_count} 卡)`
                        : '当前未占卡'}
                      {rt.live_sync_at ? <span className="muted"> · 同步 {chineseDate(rt.live_sync_at)}</span> : null}
                    </div>
                  </div>
                </div>
                {effectiveStorageRoot && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px dashed var(--stroke, #e3ddf5)' }}>
                    <span className="mono" style={{ fontSize: '.75rem', color: 'var(--ink-2, #453b6b)' }} data-testid="subtask-storage-root-hint">
                      💾 远端规范落盘：{branch.role === 'master' ? `${effectiveStorageRoot}/` : `${effectiveStorageRoot}/${branch.branch_key}/`}
                    </span>
                    {branch.role === 'master' && (
                      <button type="button" className="dag-mini-btn" onClick={() => setModalTab('rules')} data-testid="subtask-open-rules-inline-btn">
                        📜 {canManageWorkflow ? '查看/修改主控规则' : '查看主控规则'} (r{rulesVersion})
                      </button>
                    )}
                  </div>
                )}
                {(() => {
                  const ul = branch.runtime_context_json?.usage_limit_alert;
                  const activeUl = Boolean(
                    ul?.active === true
                    && (!ul.session_id || String(ul.session_id) === String(branch.session_id || ''))
                    && (!ul.harness || String(ul.harness) === String(branch.harness || ''))
                    && (!ul.target_agent_id || String(ul.target_agent_id) === String(branch.target_agent_id || wf.target_agent_id || '')),
                  );
                  if (!activeUl) return null;
                  return (
                    <div className="subtask-usage-limit-alert" data-testid={`subtask-usage-limit-alert-${branch.branch_key}`}>
                      <div style={{ display: 'grid', gap: 3 }}>
                        <strong>💳 当前账号额度耗尽（{String(branch.harness || 'codex').toUpperCase()}{ul.reset_hint ? ` · 预计 ${ul.reset_hint} 恢复` : ''}）</strong>
                        <span style={{ fontSize: '.78rem' }}>{String(ul.error || 'usage_limited')}</span>
                        <span className="muted" style={{ fontSize: '.75rem' }}>平台已拦截主控继续向此无额度会话空发派单；请点击下方「切流 / 换模型」切换 Harness 或「修改子任务」更换执行实例/撤回委派。</span>
                      </div>
                      {canEditBranch && (
                        <div className="row-actions" style={{ gap: 6 }}>
                          <button type="button" className="dag-mini-btn" data-testid={`subtask-usage-limit-switch-${branch.branch_key}`} onClick={() => onSwitchHarness(branch.harness === 'agy' ? 'codex' : 'agy')}>切流 / 换模型</button>
                          <button type="button" className="dag-mini-btn" data-testid={`subtask-usage-limit-edit-${branch.branch_key}`} onClick={onEdit}>修改子任务</button>
                        </div>
                      )}
                    </div>
                  );
                })()}
                {openBranchWaits.length > 0 && (
                  <div className="subtask-open-wait-alert">
                    <strong>⏳ 当前存在 {openBranchWaits.length} 条未决 A2A 阻塞/求助：</strong>
                    <span>{openBranchWaits[0].from_branch} → {openBranchWaits[0].to_branch}：{String(openBranchWaits[0].question || '').slice(0, 160)}</span>
                    <button type="button" className="dag-mini-btn" onClick={() => setModalTab('waits')}>查看问答</button>
                  </div>
                )}
              </div>

          {(branch.scope_contract || branch.termination_criteria || (branch.role !== 'master' && !branch.parent_branch_key && (branch.allow_split || (Array.isArray(branch.backup_delegates_json) && branch.backup_delegates_json.length > 0)))) && (() => {
            const bkList: Row[] = Array.isArray(branch.backup_delegates_json) ? branch.backup_delegates_json : [];
            const canManagePool = Boolean(me && (me.member.id === String(wf.created_by || '') || me.member.role === 'admin' || me.member.role === 'owner'));
            return (
              <div
                className="tuning-summary-box"
                data-testid={`modal-split-contract-${branch.branch_key}`}
                style={{ background: '#f7f4ff', borderColor: '#dcd2f7', display: 'grid', gap: 5, fontSize: '.82rem' }}
              >
                {branch.scope_contract && (
                  <div>
                    <b>🧭 独占范围契约：</b>
                    <span>{branch.scope_contract}</span>
                  </div>
                )}
                {branch.termination_criteria && (
                  <div>
                    <b>🏁 终止收敛条件：</b>
                    <span>{branch.termination_criteria}</span>
                  </div>
                )}
                {branch.role !== 'master' && !branch.parent_branch_key && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`tuning-pill ${branch.allow_split ? 'formal' : ''}`}>
                      {branch.allow_split ? `⚡ 允许动态并行分裂（上限 ${branch.max_splits || 2}）` : '动态分裂已关闭'}
                    </span>
                    {bkList.length > 0 ? bkList.map(bk => {
                      const tone = bk.status === 'accepted' ? 'overlay' : bk.status === 'declined' ? 'danger' : 'warn';
                      const canRevokeThis = canManagePool || (me && me.member.id === String(bk.member_id));
                      return (
                        <span key={bk.member_id} className={`tuning-pill ${tone}`}>
                          备选 @{bk.member_id} ({bk.status === 'accepted' ? `已就位·${String(bk.harness || 'dsh').toUpperCase()}` : bk.status === 'declined' ? '已谢绝' : '待接收'})
                          {canRevokeThis && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void doAction(
                                { action: 'revoke_backup_delegate', branch_key: branch.branch_key, member_id: bk.member_id },
                                `已将 @${bk.member_id} 移出 ${branch.branch_key} 备选并行池`,
                              )}
                              style={{ background: 'none', border: 0, cursor: 'pointer', color: 'inherit', fontWeight: 700, padding: '0 2px', marginLeft: 2 }}
                              title="移出备选并行池并撤销授权"
                            >
                              ×
                            </button>
                          )}
                        </span>
                      );
                    }) : (
                      <small className="muted">未配置备选委派人（分裂时由主负责人承担全部；点「修改子任务」可随时增配）</small>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {/* K09: Match structured summary strictly by event ID, objective version & timestamp — never raw text equality! */}
          {(() => {
            const rows = structuredRows(rt.structured_summary);
            const meta = rt.summary_meta?.text === summaryText ? rt.summary_meta : null;
            const sMeta = rt.structured_summary_meta && typeof rt.structured_summary_meta === 'object' ? rt.structured_summary_meta : null;
            const structuredMatchesEvent = Boolean(
              meta?.id
                ? (sMeta?.event_id
                    && String(sMeta.event_id) === String(meta.id)
                    && Number(sMeta.objective_version ?? wf.objective_version) === Number(wf.objective_version)
                    && (!meta.at || !sMeta.at || String(sMeta.at) === String(meta.at)))
                : (!rt.summary_meta && !sMeta && summaryText && (rt.structured_summary_source ?? rt.structured_summary?.done) === summaryText),
            );
            const structured = rows.length > 0 && structuredMatchesEvent ? rows : null;
            const showStruct = Boolean(structured && !showRawSummary);
            const isOperatorBranch = branch.role === 'operator' || branch.track === 'standalone_op';
            const opChain = isOperatorBranch ? operatorEvidence(branch) : null;
            const runtime = branch.skill_graph?.runtime;
            const extJob: Row | null = rt.external_job && typeof rt.external_job === 'object' && rt.external_job.job_id ? rt.external_job : null;
            const extJobSt = String(extJob?.status || '');
            const extJobAt = String(extJob?.heartbeat_at || extJob?.updated_at || extJob?.started_at || '');
            const extAtMs = extJobAt ? (Date.parse(extJobAt) || 0) : 0;
            const sumAtMs = meta?.at ? (Date.parse(String(meta.at)) || 0) : 0;
            const extIsActive = Boolean(extJob && ['started', 'starting', 'heartbeat', 'running', 'queued', 'stopping', 'stale'].includes(extJobSt));
            const extIsFresher = Boolean(extJob && (extIsActive || (extAtMs > 0 && extAtMs > sumAtMs)));
            const extStatusLabel: Record<string, { text: string; cls: string }> = {
              started: { text: '外部作业已启动', cls: 'fast' },
              heartbeat: { text: '外部作业运行中', cls: 'fast' },
              exited: { text: '外部作业已退出', cls: '' },
              verified: { text: '外部作业已验核', cls: 'overlay' },
              starting: { text: '外部作业启动中', cls: 'fast' },
              running: { text: '外部作业运行中', cls: 'fast' },
              queued: { text: '外部作业排队中', cls: 'fast' },
              stopping: { text: '外部作业停止中', cls: 'warn' },
              stale: { text: '外部作业心跳失联', cls: 'danger' },
              succeeded: { text: '外部作业已完成', cls: 'overlay' },
              completed: { text: '外部作业已完成', cls: 'overlay' },
              failed: { text: '外部作业失败', cls: 'danger' },
              stopped: { text: '外部作业已中止', cls: '' },
              cancelled: { text: '外部作业已取消', cls: '' },
            };
            const extStMeta = extStatusLabel[extJobSt] || { text: extJobSt || '未知状态', cls: '' };
            return (
              <>
                {rt.model_fallback_note && (
                  <div className="subtask-open-wait-alert" data-testid="modal-model-fallback-warn">
                    <span>⚠️ {String(rt.model_fallback_note)}</span>
                  </div>
                )}
                {extJob && (
                  <div
                    className="tuning-summary-box"
                    data-testid="modal-external-job-live"
                    style={{
                      background: extJobSt === 'stale' || extJobSt === 'failed' ? '#fff5f5' : extIsActive ? '#f2f7ff' : '#f7fafc',
                      border: `1px solid ${extJobSt === 'stale' || extJobSt === 'failed' ? '#f5b5b5' : extIsActive ? '#bfd5fb' : '#dce3ec'}`,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>实时外部实验进展</strong>
                        <span className={`tuning-pill ${extStMeta.cls}`}>{extStMeta.text}</span>
                        <span className="tuning-pill mono">{extJob.job_id}</span>
                        {extJob.phase && <span className="tuning-pill">阶段 · {extJob.phase}</span>}
                        {extJob.step_id && <span className="tuning-pill">步骤: {extJob.step_id}</span>}
                      </div>
                      <small className="muted">
                        外部作业直报{extJobAt ? <> · {extJobSt === 'heartbeat' ? '心跳' : '更新'} <time dateTime={extJobAt}>{new Date(extJobAt).toLocaleString('zh-CN', { hour12: false })}</time></> : ''}
                      </small>
                    </div>
                    <div className="tuning-md" style={{ fontSize: '.84rem' }} data-testid="modal-external-job-summary">
                      <MarkdownDocument source={String(extJob.summary || `作业 ${extJob.job_id} 当前处于 ${extJob.phase || extJobSt} 阶段`)} />
                    </div>
                  </div>
                )}

                <div className={`tuning-summary-box${summaryCollapsed ? ' summary-folded' : ''}`} data-testid="modal-progress-summary">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                    <strong>{extIsFresher ? '会话最近进展摘要' : '最新进展摘要'}</strong>
                    {meta && <small className="muted progress-meta" title={[meta.source, meta.id, meta.at].filter(Boolean).join(' · ')}>
                      {meta.source === 'milestone' ? '里程碑' : meta.source}
                      {meta.at && <> · <time dateTime={meta.at}>{new Date(meta.at).toLocaleString('zh-CN', {hour12:false})}</time></>}
                    </small>}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <small className="muted mono" style={{ wordBreak: 'break-all' }}>{branch.runtime_context_json?.session_project_path || branch.project_path}</small>
                      {!summaryCollapsed && structured && (
                        <button type="button" className="dag-mini-btn" onClick={() => setShowRawSummary(v => !v)}>
                          {showRawSummary ? '结构化视图' : '查看原文'}
                        </button>
                      )}
                      {(!summaryCollapsed && !showStruct && summaryLong) && (
                        <button type="button" className="dag-mini-btn" onClick={() => setSummaryExpanded(v => !v)}>
                          {summaryExpanded ? '收起摘要' : '展开全文'}
                        </button>
                      )}
                      <button type="button" className="dag-mini-btn summary-fold" aria-expanded={!summaryCollapsed}
                        onClick={() => setSummaryCollapsed(v => !v)}>{summaryCollapsed ? '展开摘要' : '收起'}</button>
                    </div>
                  </div>
                  {!summaryCollapsed && <>
                  {showStruct && structured ? (
                    <div className="struct-summary-grid" data-testid="structured-summary">
                      {structured.map((item, i) => (
                        <div key={i} className="struct-summary-row">
                          <span className={`tuning-pill ${item.tone}`}>{item.label}</span>
                          <span>{item.body}</span>
                        </div>
                      ))}
                      {rt.usage_unconfirmed === true && !structured.some(x => x.body.includes('待核对')) && (
                        <div className="struct-summary-row">
                          <span className="tuning-pill warn">用量待核对</span>
                          <span>中断时原生网关未返回可靠增量用量（实际消耗待核对）</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className={`subtask-full-report tuning-md ${summaryLong && !summaryExpanded ? 'is-clamped' : ''}`} data-testid="subtask-summary-md">
                      <MarkdownDocument source={displaySummaryText || '暂无进展回执'} />
                    </div>
                  )}
                  {(() => {
                    const latestSubstantive = String(
                      rt.last_full_reply
                      || branchMilestones[0]?.detail_json?.summary
                      || (branch.role === 'master' ? branchEvents.find(ev => ev.kind === 'branch_answered')?.detail_json?.answer : '')
                      || '',
                    ).trim();
                    const latestSubstantiveAt = rt.last_full_reply
                      ? rt.last_full_reply_at
                      : (branchMilestones[0]?.created_at || (branch.role === 'master' ? branchEvents.find(ev => ev.kind === 'branch_answered')?.created_at : null));
                    if (!latestSubstantive || String(displaySummaryText || '').includes(latestSubstantive.slice(0, 60))) return null;
                    return (
                      <div className="subtask-full-report tuning-md" style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed #e2dced' }} data-testid="subtask-last-full-reply">
                        <div className="muted" style={{ fontSize: '.74rem', marginBottom: 4 }}>
                          最近完整技术汇报{latestSubstantiveAt ? ` · ${chineseDate(latestSubstantiveAt)}` : ''}
                        </div>
                        <MarkdownDocument source={latestSubstantive} />
                      </div>
                    );
                  })()}
                  {rt.usage_unconfirmed && !showStruct && !displaySummaryText.includes('待核对') && <span className="tuning-pill warn">用量待核对</span>}
                  {!structured && rows.length > 0 && (
                    <details className="summary-history">
                      <summary>历史结构化记录（未关联本次更新）</summary>
                      {rows.map(row => <div key={row.label}><b>{row.label}</b>　{row.body}</div>)}
                    </details>
                  )}
                  {replyHistory.length > 1 && (
                    <details className="reply-history-box" data-testid="subtask-reply-history">
                      <summary>最近历史回复记录 ({replyHistory.length} 轮)</summary>
                      <div className="reply-history-list">
                        {[...replyHistory].reverse().map((item, idx) => (
                          <div key={idx} className="reply-history-item">
                            <header>
                              <span className="mono">{item.source || 'reply'}</span>
                              <span>{item.at ? chineseDate(item.at) : ''}{Number(item.tokens_delta || 0) > 0 ? ` · +${Number(item.tokens_delta).toLocaleString()} tok` : ''}</span>
                            </header>
                            <div className="tuning-md"><MarkdownDocument source={String(item.text || '')} /></div>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                  <div className="tuning-tags" style={{ marginTop: 6 }}>
                    <span className="muted">会话建议仅供参考，指标以实验对照为准</span>
                    {runtime?.branch_adopted && <span className="tuning-pill overlay">候选已采纳</span>}
                    {runtime?.branch_goal_met && <span className="tuning-pill overlay">本分支达标</span>}
                    {runtime?.branch_goal_met === false && <span className="tuning-pill">本分支暂无达标证据</span>}
                  </div>
                  {(rt.container_name || artifacts.length > 0 || handoffs.length > 0) && (
                    <div className="tuning-tags" style={{ marginTop: 6 }}>
                      {rt.container_name && <span className="tuning-pill">容器: {rt.container_name} ({rt.container_status || '状态未知'})</span>}
                      {artifacts.map((a, idx) => (
                        <span className="tuning-pill" key={idx} title={`${a.path} — ${a.summary || ''}`}>📄 {fileBasename(a.path)}</span>
                      ))}
                      {handoffs.length > 0 && (
                        <span className="tuning-pill warn">切换记录 ×{handoffs.length} ({String(handoffs[handoffs.length - 1].from_harness).toUpperCase()}→{String(handoffs[handoffs.length - 1].to_harness).toUpperCase()})</span>
                      )}
                    </div>
                  )}
                  </>}
                </div>

                {/* Each stage has independent evidence. */}
                {opChain && (
                  <div className="op-attr-chain" data-testid="operator-attribution-chain">
                    <span className="op-attr-label">算子收益归因链路</span>
                    <div className="op-attr-steps">
                      {opChain.map((node, idx) => (
                        <span key={node.label} className="op-attr-item">
                          <span className={`op-attr-pill st-${node.st}`} title={node.ref || node.status}>
                            <span className={`dag-dot ${node.st}`} />
                            {node.label} · {node.status}
                          </span>
                          {idx < opChain.length - 1 && <span className="op-attr-sep">→</span>}
                        </span>
                      ))}
                    </div>
                    {opChain.some(n => n.ref) && (
                      <details className="op-evidence-list">
                        <summary>查看算子证据</summary>
                        {opChain.filter(n => n.ref).map(n => <div key={n.label}>{n.label} · <code>{n.ref}</code></div>)}
                      </details>
                    )}
                  </div>
                )}
              </>
            );
          })()}


          <SkillLogicGraph
            branchKey={String(branch.branch_key)}
            projectPath={String(branch.project_path || '')}
            targetAgentId={String(branch.target_agent_id || wf.target_agent_id || 'managed-default')}
            boundSkills={skills}
            primaryGraph={(branch.skill_graph as SkillGraphData) || null}
            skillVersions={(branch.skill_versions as Record<string, SkillVersionMeta>) || undefined}
            onForceRefresh={async () => {
              await cache.invalidateQueries({ queryKey: ['hub'] });
            }}
          />
            </>
          )}

          {modalTab === 'timeline' && (
            <div className="subtask-timeline-pane" data-testid="subtask-timeline-pane">
              {branchEvents.length === 0 ? (
                <div className="tuning-summary-box muted">该子任务暂无里程碑或执行事件记录。</div>
              ) : (
                <div className="tuning-feed" style={{ maxHeight: 360 }}>
                  {branchEvents.map(ev => {
                    const detailLines = extractEventDetailLines(ev);
                    return (
                      <div key={ev.id} className={`tuning-feed-item ${String(ev.kind || '').includes('quarantine') ? 'danger' : String(ev.kind || '').includes('pause') || String(ev.kind || '').includes('guardrail') || String(ev.kind || '').includes('question') ? 'warn' : ''}`}>
                        <header>
                          <span>
                            <span className="tuning-pill" style={{ marginRight: 6 }}>{String(ev.kind || 'event')}</span>
                            {ev.actor_id}
                          </span>
                          <span>{chineseDate(ev.created_at)}</span>
                        </header>
                        <strong>{ev.title}</strong>
                        {detailLines.map((line, idx) => (
                          <div key={idx} className={`event-detail-line ${line.mono ? 'mono' : 'is-md'} ${line.tone ? `tone-${line.tone}` : ''}`} data-testid="subtask-timeline-detail-line">
                            <span className="event-detail-label">{line.label}：</span>
                            {line.mono ? (
                              <span>{line.text}</span>
                            ) : (
                              <div className="tuning-md"><MarkdownDocument source={line.text} /></div>
                            )}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              )}
              {branchDispatches.length > 0 && (
                <details className="reply-history-box" style={{ marginTop: 8 }}>
                  <summary>最近派单记录 ({branchDispatches.length} 条)</summary>
                  <div className="reply-history-list">
                    {branchDispatches.slice(0, 15).map(d => (
                      <div key={d.id} className="reply-history-item">
                        <header>
                          <span><b className="mono">{d.action}</b> · {d.status} · {String(d.payload_json?.extra?.run_label || d.payload_json?.run_label || '')}</span>
                          <span>{chineseDate(d.created_at)}</span>
                        </header>
                        {d.result_json?.summary && <div className="tuning-md"><MarkdownDocument source={String(d.result_json.summary)} /></div>}
                        {d.result_json?.error && <div style={{ color: '#b42338' }}>错误：{String(d.result_json.error)}</div>}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          {modalTab === 'waits' && (
            <div className="subtask-waits-pane" data-testid="subtask-waits-pane">
              {branchWaits.length === 0 ? (
                <div className="tuning-summary-box muted">该子任务暂无跨分支 A2A 问答或阻塞求助记录。</div>
              ) : (
                branchWaits.map(w => {
                  const wMeta: Row = w.metadata_json && typeof w.metadata_json === 'object' ? w.metadata_json : {};
                  const artRefs: string[] = Array.isArray(wMeta.artifact_refs) ? wMeta.artifact_refs.map(String) : [];
                  return (
                    <div key={w.id} className="tuning-wait-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong>
                          {w.from_branch === branch.branch_key ? `📤 发出求助 → ${w.to_branch}` : `📥 收到来自 ${w.from_branch} 的求助`}
                        </strong>
                        <div className="tuning-tags">
                          <span className="muted" style={{ fontSize: '.74rem' }}>{chineseDate(w.created_at)}</span>
                          <Badge value={w.status === 'answered' ? 'accepted' : 'blocked'} />
                        </div>
                      </div>
                      <div className="tuning-md" style={{ fontSize: '.83rem' }}>
                        <div className="wb-qa-role-tag"><b>问题：</b></div>
                        <MarkdownDocument source={String(w.question || '')} />
                      </div>
                      {w.answer ? (
                        <div className="tuning-md muted" style={{ fontSize: '.81rem', borderTop: '1px dashed var(--line)', paddingTop: 6 }}>
                          <div className="wb-qa-role-tag"><b>裁决/答复 ({w.answered_by})：</b></div>
                          <MarkdownDocument source={String(w.answer || '')} />
                        </div>
                      ) : (
                        <div className="tuning-pill warn" style={{ justifySelf: 'start' }}>⏳ 正在等待 {w.to_branch} 裁决答复（可到工作流底部「协作问答」人工回复）</div>
                      )}
                      {artRefs.length > 0 && (
                        <div className="tuning-tags">
                          {artRefs.map((ref, idx) => <span key={idx} className="tuning-pill overlay mono">📎 {ref}</span>)}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {modalTab === 'rules' && branch.role === 'master' && (
            <form
              className="lead-rules-editor"
              data-testid="lead-rules-editor"
              onSubmit={async e => {
                e.preventDefault();
                if (!canManageWorkflow) return;
                if (rulesDraft.trim().length < 10) {
                  setErr(new Error('主控默认规则内容至少需要 10 个字符'));
                  return;
                }
                const ok = await doAction(
                  {
                    action: 'update_orchestration_rules',
                    orchestration_rules: rulesDraft.trim(),
                    remote_storage_root: storageRootDraft.trim(),
                    note: rulesNoteDraft.trim() || '中途调整主控默认协作、算力调度与落盘规则',
                    notify_lead: notifyLeadOnSave,
                  },
                  wfPaused
                    ? `已保存最新主控规则 (r${rulesVersion + 1})，工作流恢复运行时将自动下发给主控`
                    : notifyLeadOnSave
                      ? `已更新主控规则 (r${rulesVersion + 1})，并以非打断消息通知主控同步各子任务`
                      : `已更新主控规则 (r${rulesVersion + 1})`,
                );
                if (ok) {
                  setRulesDirty(false);
                  setRulesNoteDraft('');
                }
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <strong>📜 主控下发默认协作、算力调度与落盘规则</strong>
                  <span className="tuning-pill formal">当前 r{rulesVersion}</span>
                  {wf.orchestration_rules_is_custom && <span className="tuning-pill warn">已自定义</span>}
                  {wf.orchestration_rules_updated_at && (
                    <small className="muted">更新于 {chineseDate(wf.orchestration_rules_updated_at)}</small>
                  )}
                </div>
                {canManageWorkflow && (
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={isBusy || wfCompleted}
                    data-testid="reset-lead-rules-btn"
                    onClick={() => {
                      setRulesDraft(defaultRulesText);
                      setStorageRootDraft(defaultStorageRoot);
                      setRulesDirty(true);
                    }}
                  >
                    恢复系统默认模板
                  </button>
                )}
              </div>
              <small className="muted">
                {canManageWorkflow
                  ? '规则作为主控向子任务派活、切机、落盘、动态分裂的统一基线。中途修改不会使已有实验失效，也不会强停运行中的子任务。'
                  : '仅管理员或任务创建人 (Lead) 可修改主控规则（当前为只读查看）。'}
              </small>
              <Field label="远端算力机统一数据落盘根目录" hint="任务中间文件、测试、编译、镜像、复现统一落在此目录下，按子任务隔离建子目录">
                <input
                  value={storageRootDraft}
                  onChange={e => { setStorageRootDraft(e.target.value); setRulesDirty(true); }}
                  disabled={!canManageWorkflow || isBusy || wfCompleted}
                  readOnly={!canManageWorkflow}
                  data-testid="lead-storage-root-input"
                  className="mono"
                  placeholder="/data/tiankuan/AM-TASK-<任务号>-<英文名>-<lead拼音>"
                  required
                />
              </Field>
              <Field label="主控默认规则正文（可直接编辑或末尾追加）">
                <textarea
                  rows={12}
                  value={rulesDraft}
                  onChange={e => { setRulesDraft(e.target.value); setRulesDirty(true); }}
                  disabled={!canManageWorkflow || isBusy || wfCompleted}
                  readOnly={!canManageWorkflow}
                  data-testid="lead-rules-textarea"
                  style={{ fontFamily: 'ui-monospace, monospace', fontSize: '.79rem', lineHeight: 1.5 }}
                  required
                />
              </Field>
              {canManageWorkflow && (
                <>
                  <Field label="本次规则调整说明（选填，写入审计与通知）">
                    <input
                      value={rulesNoteDraft}
                      onChange={e => setRulesNoteDraft(e.target.value)}
                      disabled={isBusy || wfCompleted}
                      data-testid="lead-rules-note-input"
                      placeholder="例如：放宽 197 备选机条件 / 追加特定显存边界规则"
                    />
                  </Field>
                  <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                    <input
                      type="checkbox"
                      checked={notifyLeadOnSave}
                      onChange={e => setNotifyLeadOnSave(e.target.checked)}
                      disabled={isBusy || wfCompleted}
                      data-testid="lead-rules-notify-check"
                    />
                    <span>保存后向主控发送非打断规则更新通知（严禁打断运行中子任务，由主控排队/下轮平滑传达给子任务）</span>
                  </label>
                  <div className="row-actions">
                    <button
                      type="submit"
                      className="button primary"
                      disabled={isBusy || wfCompleted || rulesDraft.trim().length < 10}
                      data-testid="save-lead-rules-btn"
                    >
                      {wfPaused ? '保存规则（恢复运行时自动通知主控）' : notifyLeadOnSave ? '保存规则并通知主控（不打断子任务）' : '仅保存规则'}
                    </button>
                  </div>
                </>
              )}
            </form>
          )}

          {modalTab === 'sidechat' && (
            <BranchSideChatPane workflowId={String(wf.id)} branch={branch} />
          )}

          {/* Dedicated Reconcile Verification Drawer (R02 & R03: NEVER fake confirmed_clean!) */}
          {canEditBranch && reconcileOpen && hasQuarantine && (
            <form onSubmit={submitReconcile} className="reconcile-box" data-testid="reconcile-form">
              <strong style={{ fontSize: '.85rem', color: '#8f2238' }}>故障隔离现场核查与放卡确认</strong>
              <div className="muted" style={{ fontSize: '.78rem' }}>
                {quarantinedLeases.length > 0
                  ? `冻结卡位：${quarantinedLeases.map(l => `${l.server_id} Die ${l.die_id}`).join('、')}`
                  : '当前分支处于故障隔离态（0 张冻结卡位），填写核查记录后将解除隔离锁并置为已暂停。'}
              </div>
              {branch.quarantine_reason && (
                <div className="muted" style={{ fontSize: '.77rem' }}>隔离原因：{branch.quarantine_reason}</div>
              )}
              <Field label="远端设备与进程核查证据（必填，至少 6 字）">
                <input
                  value={reconcileEvidence}
                  onChange={e => setReconcileEvidence(e.target.value)}
                  placeholder="例如：已执行 npu-smi info 与 docker ps 核实目标卡无残留容器及推理进程"
                  required
                  minLength={6}
                />
              </Field>
              <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                <input type="checkbox" checked={reconcileChecked} onChange={e => setReconcileChecked(e.target.checked)} />
                <span>我已独立核实远端目标卡无残留作业进程，确认可安全释放冻结卡位</span>
              </label>
              <div className="row-actions">
                <button type="submit" className="button primary" disabled={isBusy || !reconcileChecked || reconcileEvidence.trim().length < 6}>
                  确认核查并安全放卡
                </button>
                <button type="button" className="button" onClick={() => setReconcileOpen(false)} disabled={isBusy}>取消</button>
              </div>
            </form>
          )}

          {canManageWorkflow && termOpen && !hasQuarantine && branch.role !== 'master' && (
            <form
              className="reconcile-box"
              style={{ background: '#fff9f2', borderColor: '#ebd09a' }}
              data-testid={`terminate-branch-form-${branch.branch_key}`}
              onSubmit={async e => {
                e.preventDefault();
                const ok = await doAction(
                  {
                    action: 'terminate_branch',
                    branch_key: branch.branch_key,
                    outcome: termOutcome,
                    reason: termReason.trim() || '手动终止收敛该并行子任务',
                  },
                  `已终止子任务 ${branch.branch_key}`,
                );
                if (ok) {
                  setTermOpen(false);
                  setTermReason('');
                }
              }}
            >
              <strong style={{ fontSize: '.84rem', color: '#7a4b10' }}>终止/剪枝并行子任务 · {branch.branch_key}</strong>
              <div className="tuning-form-grid">
                <Field label="终止归类">
                  <select value={termOutcome} onChange={e => setTermOutcome(e.target.value as typeof termOutcome)} disabled={isBusy}>
                    <option value="converged">达成终止条件收束 (completed)</option>
                    <option value="pruned_redundant">冗余剪枝·他线已解决 (cancelled)</option>
                    <option value="pruned_no_progress">无收益剪枝省 Token (cancelled)</option>
                    <option value="aborted">中止分片 (cancelled)</option>
                  </select>
                </Field>
                <Field label="终止原因说明">
                  <input
                    value={termReason}
                    onChange={e => setTermReason(e.target.value)}
                    placeholder="例如：该探索方向已达收敛条件 / 另一并行分片已取得更优解"
                    disabled={isBusy}
                  />
                </Field>
              </div>
              <div className="row-actions">
                <button type="submit" className="button primary" disabled={isBusy} data-testid={`terminate-branch-submit-${branch.branch_key}`}>确认终止</button>
                <button type="button" className="button" onClick={() => setTermOpen(false)} disabled={isBusy}>取消</button>
              </div>
            </form>
          )}

          {canEditBranch && promptOpen && canSendPrompt && (() => {
            const promptStale = Number(wf.objective_version || 1) !== promptBaseVer || Number(branch.epoch || 1) !== promptBaseEpoch;
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {promptStale && (
                  <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span>目标或分支代次已变更（草稿基于 v{promptBaseVer}/e{promptBaseEpoch}，当前为 v{wf.objective_version}/e{branch.epoch}），直接发送将被 409 拦截。</span>
                    <button
                      type="button"
                      className="button"
                      style={{ height: 26, fontSize: '.74rem' }}
                      onClick={() => { setPromptBaseVer(Number(wf.objective_version || 1)); setPromptBaseEpoch(Number(branch.epoch || 1)); setErr(null); }}
                    >
                      对齐当前 v{wf.objective_version}/e{branch.epoch}
                    </button>
                  </div>
                )}
                <form onSubmit={sendPrompt} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    value={promptText}
                    onChange={e => setPromptText(e.target.value)}
                    placeholder={`发指令给 ${branch.branch_key} (${HARNESS_LABELS[curHarness]} · v${promptBaseVer}/e${promptBaseEpoch})…`}
                    autoFocus
                    style={{ flex: 1, height: 36 }}
                  />
                  <button type="submit" className="button primary" disabled={isBusy || !promptText.trim()}>发送</button>
                  <button type="button" className="button" onClick={() => setPromptOpen(false)}>取消</button>
                </form>
              </div>
            );
          })()}
        </div>

        <div className="am-modal-foot">
          <div className="row-actions">
            {branch.can_open_codexweb !== false && branch.session_url ? (
              <a
                className="button primary"
                href={branch.session_url}
                target="_blank"
                rel="noreferrer"
                data-testid={`modal-open-session-${branch.branch_key}`}
              >
                {pendingSess ? `前往 ${HARNESS_LABELS[curHarness]} ↗` : `打开 ${HARNESS_LABELS[curHarness]} 会话 ↗`}
              </a>
            ) : branch.can_open_codexweb === false && (
              <span
                className="tuning-pill"
                data-testid={`modal-session-privacy-shield-${branch.branch_key}`}
                title={`隐私隔离：该分支运行在 @${branch.codexweb_owner_id || branch.assignee_member_id || 'owner'} 的 CodexWeb 中，仅归属人本人可直接跳转打开，其他成员请通过「发指令」A2A 协作`}
              >
                🔒 仅 @{branch.codexweb_owner_id || branch.assignee_member_id || '归属人'} 本人可打开会话（A2A 隔离）
              </span>
            )}
            {canEditBranch && (
              <>
                <button
                  type="button"
                  className="button"
                  disabled={isBusy || !canSendPrompt}
                  title={promptDisabledReason}
                  onClick={() => {
                    setPromptOpen(v => {
                      const next = !v;
                      if (next) {
                        setPromptBaseVer(Number(wf.objective_version || 1));
                        setPromptBaseEpoch(Number(branch.epoch || 1));
                        setErr(null);
                      }
                      return next;
                    });
                  }}
                >
                  发指令
                </button>
                <button type="button" className="button" onClick={onEdit}>修改子任务</button>
                <button
                  type="button"
                  className="button"
                  disabled={isBusy || hasQuarantine}
                  title={hasQuarantine ? '隔离分支须先完成「核对放卡」后才可切换' : '切换 Harness、更换模型/思考强度或触发防污染突破轻交接'}
                  data-testid={`subtask-handoff-btn-${branch.branch_key}`}
                  onClick={() => onSwitchHarness(curHarness)}
                >
                  切流 / 换模型
                </button>
                {wf.status !== 'completed' && !['cancelled', 'completed'].includes(branch.status) && (
                  <button
                    type="button"
                    className="button"
                    disabled={isBusy || hasQuarantine}
                    data-testid={`subtask-rotate-context-btn-${branch.branch_key}`}
                    title="调用 Codex / AGY 原生 /compact 在原会话内原地压缩上下文，保留原会话、不新增临时会话（运行中会在本轮结束后自动压缩）"
                    onClick={() => void doAction(
                      { action: 'rotate_branch_context', branch_key: branch.branch_key },
                      branch.status === 'running'
                        ? `已预约 ${branch.branch_key} 在本轮结束后原地执行原生 /compact 压缩`
                        : `已对 ${branch.branch_key} 原会话执行原生 /compact 压缩（不新增临时会话）`,
                    )}
                  >
                    🗜️ 原地压缩
                  </button>
                )}
                <select
                  aria-label="切换 Harness"
                  value={curHarness}
                  disabled={isBusy || hasQuarantine}
                  title={hasQuarantine ? '隔离分支须先完成「核对放卡」后才可切换 Harness' : undefined}
                  style={{ height: 32, padding: '0 8px', fontSize: '.8rem', width: 'auto' }}
                  onChange={e => {
                    const next = e.target.value as 'dsh' | 'codex' | 'agy';
                    if (next !== curHarness) onSwitchHarness(next);
                  }}
                >
                  <option value="dsh">Harness: DSH</option>
                  <option value="codex">Harness: Codex</option>
                  <option value="agy">Harness: AGY</option>
                </select>
                {!hasQuarantine && ['running', 'idle', 'waiting_answer'].includes(branch.status) && (
                  <button type="button" className="button" disabled={isBusy} onClick={() => void doAction({ action: 'force_pause', branch_key: branch.branch_key, reason: '手动暂停并放卡' }, `已暂停 ${branch.branch_key}`)}>暂停放卡</button>
                )}
                {!hasQuarantine && ['paused', 'paused_guardrail', 'queued'].includes(branch.status) && (
                  <button
                    type="button"
                    className="button"
                    disabled={isBusy || wfPaused}
                    title={wfPaused ? '工作流已全局暂停，请先点击顶部「恢复运行」' : undefined}
                    onClick={() => void doAction({ action: 'resume', branch_key: branch.branch_key, reason: '人工授权恢复' }, `已提交 ${branch.branch_key} 恢复请求`)}
                  >
                    恢复
                  </button>
                )}
                {!hasQuarantine && !['completed', 'cancelled'].includes(branch.status) && (
                  <button type="button" className="button" disabled={isBusy} onClick={() => { onClose(); onOpenModal({ kind: 'milestone', branch_key: branch.branch_key }); }}>上报进展</button>
                )}
                {!hasQuarantine && !wfPaused && (branch.status === 'running' || branch.status === 'idle') && branch.role !== 'master' && (
                  <button type="button" className="button" disabled={isBusy} onClick={() => { onClose(); onOpenModal({ kind: 'switch_resource', branch_key: branch.branch_key }); }}>切备机</button>
                )}
                {Array.isArray(wf.candidate_resources_json) && wf.candidate_resources_json.length > 0 && !['cancelled', 'completed'].includes(branch.status) && (
                  <button
                    type="button"
                    className="button"
                    disabled={isBusy}
                    data-testid={`sync-compute-env-${branch.branch_key}`}
                    title="从 AgentMesh 计算资源池重新同步所选候选机的受保护连接配置与 am-ssh.mjs 到该分支工作目录 .am-compute/（免明文透传）"
                    onClick={() => void doAction(
                      { action: 'sync_compute_env', branch_key: branch.branch_key, force: true },
                      `已为 ${branch.branch_key} 同步受保护算力连接包 (.am-compute/am-ssh.mjs)`,
                    )}
                  >
                    🔐 同步算力凭据
                  </button>
                )}
              </>
            )}
            {me && branch.role !== 'master' && (canManageWorkflow || canInteractDelegation) && (() => {
              const delDisabledReason = hasQuarantine
                ? '分支处于故障隔离状态，请先完成「核对放卡」后再委派同事'
                : wfCompleted
                  ? '工作流已验收结项，需先修改目标开启新一轮后再委派'
                  : wfWaitingReview
                    ? '工作流待独立审核中，请先撤回送审单后再委派'
                    : wfPaused
                      ? '工作流已全局暂停，请先点击顶部「恢复运行」后再委派'
                      : branch.status === 'cancelled'
                        ? '已取消分支请先点击「修改子任务」勾选重新激活后再委派'
                        : undefined;
              const isColleagueInviteForMe = branch.delegation_status === 'pending_acceptance' && String(branch.delegation_json?.to_member_id || '') === me.member.id;
              const canOpenDelegation = Boolean(!delDisabledReason || branch.delegation_status === 'accepted' || isColleagueInviteForMe);
              return (
                <button
                  type="button"
                  className={`button${delegationOpen ? ' primary' : ''}`}
                  disabled={isBusy || !canOpenDelegation}
                  title={delDisabledReason || '将子任务派发或转让给同事，接入其托管/外部 CodexWeb 实现 A2A 协作'}
                  onClick={() => setDelegationOpen(v => !v)}
                  data-testid={`branch-delegate-toggle-${branch.branch_key}`}
                >
                  {branch.delegation_status === 'accepted' ? '🤝 同事协作' : branch.delegation_status === 'pending_acceptance' ? '📩 待接收' : '委派同事'}
                </button>
              );
            })()}
            {canManageWorkflow && branch.track === 'track_formal' && !branch.design_ready && (
              <button type="button" className="button" disabled={isBusy} onClick={() => void doAction({ action: 'mark_design_ready', branch_key: branch.branch_key, evidence: '用户在子任务窗口确认设计就绪' }, '已通过 DESIGN_READY')}>DESIGN_READY</button>
            )}
            {canManageWorkflow && !hasQuarantine && branch.track !== 'track_fast' && branch.role !== 'master' && ['running', 'idle'].includes(branch.status) && (
              <button type="button" className="button" disabled={isBusy} onClick={() => void doAction({ action: 'partial_accept', branch_key: branch.branch_key, note: '用户在子任务窗口局部签收，指标和精度以实验记录为准' }, `已局部签收 ${branch.branch_key}`)}>局部签收</button>
            )}
            {canEditBranch && hasQuarantine && (
              <button type="button" className="button primary" disabled={isBusy} onClick={() => setReconcileOpen(v => !v)}>
                核对放卡
              </button>
            )}
          </div>
          <div className="row-actions">
            {/* Danger action isolated from regular actions; NEVER shown while quarantined (R02 & R20) */}
            {canManageWorkflow && !hasQuarantine && branch.role !== 'master' && ['running', 'idle', 'paused', 'waiting_answer'].includes(branch.status) && (
              <>
                <button
                  type="button"
                  className="button"
                  disabled={isBusy}
                  data-testid={`terminate-branch-toggle-${branch.branch_key}`}
                  onClick={() => setTermOpen(v => !v)}
                >
                  {branch.parent_branch_key ? '终止分片' : '终止收敛'}
                </button>
                <button
                  type="button"
                  className="button danger-ghost"
                  disabled={isBusy}
                  onClick={() => void doAction({ action: 'cancel_trial', branch_key: branch.branch_key, reason: '手动收敛试验并释放算力' }, `已取消 ${branch.branch_key}，卡位状态见共享算力池`)}
                >
                  取消试验
                </button>
              </>
            )}
            <button type="button" className="button" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    </div>
  );
}

type Harness = 'dsh' | 'codex' | 'agy';
export type HandoffReasonCode =
  | 'bottleneck_breakthrough'
  | 'quota_exhausted'
  | 'capability_upgrade'
  | 'second_opinion_review'
  | 'manual_switch';

export type HandoffContextPolicy =
  | 'clean_breakthrough'
  | 'full_continuation'
  | 'diagnostic_cross_check'
  | 'standard_continuation';

export const HANDOFF_REASON_OPTIONS: Array<{
  code: HandoffReasonCode;
  label: string;
  policy: HandoffContextPolicy;
  policyBadge: string;
  shortDesc: string;
}> = [
  {
    code: 'bottleneck_breakthrough',
    label: '遇到瓶颈寻求突破（防污染轻交接）',
    policy: 'clean_breakthrough',
    policyBadge: '防污染轻交接',
    shortDesc: '仅交接目标、客观最优进展与可运行现场，剥离旧会话推理细节防止思维定势污染，鼓励新模型自主突破。',
  },
  {
    code: 'quota_exhausted',
    label: '旧 Agent 额度耗尽 / 限流接力',
    policy: 'full_continuation',
    policyBadge: '全量断点续跑',
    shortDesc: '完整保留 Skill 断点游标、历史摘要与事件记录，零重复工作无感接力续跑。',
  },
  {
    code: 'capability_upgrade',
    label: '升级更强模型 / 提高思考强度',
    policy: 'full_continuation',
    policyBadge: '全量续跑升级',
    shortDesc: '保留完整任务上下文与现场产物，交由更强模型或更高思考强度继续攻坚。',
  },
  {
    code: 'second_opinion_review',
    label: '换模型交叉复核 / 排障诊断',
    policy: 'diagnostic_cross_check',
    policyBadge: '独立交叉复核',
    shortDesc: '保留客观产物与关键异常事件，剥离旧会话绑定并提示新模型独立核验前任结论是否可靠。',
  },
  {
    code: 'manual_switch',
    label: '手动切换（标准交接）',
    policy: 'standard_continuation',
    policyBadge: '标准交接',
    shortDesc: '标准跨 Harness / 模型切换，保留目标约束、断点与运行现场。',
  },
];

type HandoffChoice = {
  to_harness: Harness;
  target_agent_id?: string | null;
  reason_code: HandoffReasonCode;
  context_policy: HandoffContextPolicy;
  reason: string;
  reason_note?: string;
  llm_provider?: string;
  llm_model?: string;
  reasoning_effort?: string;
  preserve_lease: boolean;
  auto_resume: boolean;
};

// Both entry points must describe the actual runner capability. Only DSH starts a model turn.
function handoffState(wf: Row, branch: Row, target: Harness, wake: boolean) {
  const locked = wf.status === 'completed' ? '工作流已结项。切换只更新配置，继续调优需先修改目标。'
    : wf.status === 'paused' ? '工作流已全局暂停，切换后仍暂停。'
    : wf.status === 'waiting_review' ? '工作流待审核，切换后不唤醒。需要继续时请先撤回送审。'
    : branch.status === 'quarantined' || branch.quarantined_leases_count > 0 ? '分支隔离中，请先核对放卡。'
    : branch.runtime_context_json?.stop_pending || branch.stopping_leases_count > 0 ? '正在确认停止，请等待回执。'
    : branch.status === 'queued' || branch.runtime_context_json?.never_started || (branch.track === 'track_formal' && !branch.design_ready)
      ? '分支尚未启动，切换后保留准入状态。'
    : ['completed', 'cancelled', 'signed'].includes(branch.status) ? '分支已结束，切换后不重新激活。'
    : branch.status === 'paused_guardrail' ? '守护暂停中，请先复核后再恢复。'
    : branch.status === 'waiting_answer' ? '仍有问题待答复，收齐答复后按原有规则唤醒。'
    : '';
  const resume = !locked && wake;
  const outcome = locked || (resume && branch.has_open_waits
    ? '分支进入等待答复状态，收齐答复前不启动新一轮。'
    : resume
    ? target === 'dsh' ? '将向 DSH 发出续跑请求，执行状态以会话回执为准。'
      : target === 'agy' ? '分支转为待命。请打开 AGY 创建会话并继续，切换本身不启动模型。'
        : '分支转为待命。请打开 Codex 会话继续，切换本身不启动模型。'
    : branch.status === 'paused' ? '切换后保持暂停，手动恢复才会继续。'
      : '仅交接，不启动新一轮。切换不会替你停止外部实验。');
  return { locked, resume, outcome };
}

export function QuickHandoffModal({
  wf,
  branch,
  me,
  targetHarness,
  draft,
  busy,
  onClose,
  onConfirm,
}: {
  wf: Row;
  branch: Row;
  me?: Identity;
  targetHarness: Harness;
  draft?: {
    reason: string;
    reason_code?: HandoffReasonCode;
    target_agent_id?: string | null;
    llm_provider?: string;
    llm_model?: string;
    reasoning_effort?: string;
    reopen: boolean;
  };
  busy: boolean;
  onClose: () => void;
  onConfirm: (payload: HandoffChoice, outcome: string) => Promise<void>;
}) {
  const wfAgentId = String(wf.target_agent_id || 'managed-default');
  const origBranchAgentId = String(branch.target_agent_id || '');
  const origEffectiveAgentId = origBranchAgentId || wfAgentId;
  const isDelegatedBranch = branch.delegation_status === 'accepted' && Boolean(branch.assignee_member_id);
  const canSwitchAgent = !isDelegatedBranch || Boolean(me && String(me.member.id) === String(branch.assignee_member_id));
  const myAgentsQ = useData('/tuning/codexweb/instances', canSwitchAgent, 10000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];

  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    if (draft?.target_agent_id !== undefined) return String(draft.target_agent_id || '');
    if (isDelegatedBranch) return origBranchAgentId;
    return origBranchAgentId && origBranchAgentId !== wfAgentId ? origBranchAgentId : '';
  });
  const effectiveTargetAgentId = canSwitchAgent ? (selectedAgentId || wfAgentId) : origEffectiveAgentId;
  const agentChanged = canSwitchAgent && effectiveTargetAgentId !== origEffectiveAgentId;
  const targetAgentObj = myAgents.find(a => String(a.id) === effectiveTargetAgentId) || null;

  const catalogQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(effectiveTargetAgentId)}&workflow_id=${encodeURIComponent(String(wf.id || ''))}&branch_key=${encodeURIComponent(String(branch.branch_key || ''))}&models_only=1`,
    true,
    10000,
  );
  const modelsByHarness: ModelsByHarness = catalogQ.data?.models_by_harness || {};
  const modelSourceNote = catalogQ.data?.delegated_capability_only
    ? `来自 @${catalogQ.data?.delegated_owner_id || branch.assignee_member_id || '同事'} 授权实例（隐私目录已隔离）`
    : (agentChanged && targetAgentObj ? `已实时加载「${targetAgentObj.name}」的模型目录` : '');

  const [fromH] = useState<Harness>(branch.harness || 'dsh');
  const [fromModel] = useState<string>(String(branch.llm_model || ''));
  const [fromEffort] = useState<string>(String(branch.reasoning_effort || ''));
  const [epoch] = useState(branch.epoch);
  const [version] = useState(wf.objective_version);
  const [initialStatus] = useState(branch.status);
  const [initialWorkflowStatus] = useState(wf.status);
  const [toH, setToH] = useState<Harness>(targetHarness);
  const [reasonCode, setReasonCode] = useState<HandoffReasonCode>(draft?.reason_code || 'manual_switch');
  const [reasonNote, setReasonNote] = useState(draft?.reason ?? '');
  const [llmProvider, setLlmProvider] = useState(draft?.llm_provider ?? (targetHarness === fromH ? String(branch.llm_provider || '') : ''));
  const [llmModel, setLlmModel] = useState(draft?.llm_model ?? (targetHarness === fromH ? fromModel : ''));
  const [reasoningEffort, setReasoningEffort] = useState(draft?.reasoning_effort ?? (targetHarness === fromH ? fromEffort : ''));
  const [preserveLease, setPreserveLease] = useState(true);
  const [autoResume, setAutoResume] = useState(draft?.reopen ?? ['running', 'idle'].includes(branch.status));
  const { locked, resume, outcome } = handoffState(wf, branch, toH, autoResume);
  const stale = epoch !== branch.epoch || version !== wf.objective_version || initialWorkflowStatus !== wf.status
    || initialStatus !== branch.status || fromH !== (branch.harness || 'dsh');
  const busyLease = ['started', 'heartbeat', 'running', 'stale'].includes(
    branch.skill_graph?.runtime?.external_job_status ?? branch.runtime_context_json?.external_job?.status,
  );
  const leaseFixed = Boolean(draft || busyLease);
  const blocked = stale || branch.status === 'quarantined' || branch.quarantined_leases_count > 0 || branch.stopping_leases_count > 0 || branch.runtime_context_json?.stop_pending;
  const nothingChanged = toH === fromH && llmModel === fromModel && reasoningEffort === fromEffort && !agentChanged;
  const [err, setErr] = useState<unknown>(null);

  useEscapeClose(!busy, onClose);

  const selectedPreset = HANDOFF_REASON_OPTIONS.find(o => o.code === reasonCode) || HANDOFF_REASON_OPTIONS[HANDOFF_REASON_OPTIONS.length - 1]!;
  const isBreakthrough = selectedPreset.policy === 'clean_breakthrough';
  const isDiagnostic = selectedPreset.policy === 'diagnostic_cross_check';

  const rt: Row = branch.runtime_context_json || {};
  const activeStep = branch.skill_graph?.nodes?.find((node: Row) => node.status === 'active');
  const artifactsCount = Array.isArray(rt.intermediate_artifacts) ? rt.intermediate_artifacts.length : 0;
  const obj: Row = wf.objective_json || {};
  const hasGoalPrompt = Boolean(String(obj.goal_prompt || '').trim());
  const best: Row = wf.current_best_json || {};
  const bestLine = (best.ttft_ms != null || best.tpot_ms != null || best.throughput_tps != null)
    ? `TTFT ${best.ttft_ms ?? '—'}ms · TPOT ${best.tpot_ms ?? '—'}ms · TPS ${best.throughput_tps ?? '—'}`
    : '尚无已验证量化成绩';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || blocked || nothingChanged) return;
    setErr(null);
    const noteTrim = reasonNote.trim();
    const composedReason = noteTrim
      ? (reasonCode === 'manual_switch' ? noteTrim : `${selectedPreset.label}：${noteTrim}`)
      : (reasonCode === 'manual_switch'
        ? (draft ? '' : `手动切换 ${HARNESS_LABELS[fromH]} → ${HARNESS_LABELS[toH]}`)
        : selectedPreset.label);
    try {
      await onConfirm({
        to_harness: toH,
        ...(agentChanged ? { target_agent_id: selectedAgentId || '__inherit__' } : {}),
        reason_code: reasonCode,
        context_policy: selectedPreset.policy,
        reason: composedReason,
        reason_note: noteTrim,
        llm_provider: llmProvider,
        llm_model: llmModel,
        reasoning_effort: reasoningEffort,
        preserve_lease: leaseFixed || preserveLease,
        auto_resume: resume,
      }, outcome);
    } catch (ex) {
      setErr(ex);
    }
  }

  return (
    <div className="am-modal-backdrop">
      <div className="am-compact-modal handoff-modal wide" role="dialog" aria-modal="true" aria-label="无感切换 Harness" data-testid="quick-handoff-modal">
        <div className="am-modal-head">
          <strong>
            无感切换实例 / Harness / 模型 · {branch.branch_key} ({HARNESS_LABELS[fromH]} → {HARNESS_LABELS[toH]}{agentChanged && targetAgentObj ? ` · ${targetAgentObj.name}` : ''})
          </strong>
          <button type="button" className="button icon-button" aria-label="关闭切换窗口" onClick={onClose} disabled={busy}><Icon name="close" /></button>
        </div>
        <form onSubmit={submit}>
          <div className="am-modal-body">
            <ErrorMessage error={err} />
            {canSwitchAgent && myAgents.length > 0 && (
              <Field
                label="目标 CodexWeb 实例"
                hint={agentChanged ? '切换至另一台 CodexWeb 后将自动创建新会话、同步 AM 目录/Skills 与算力凭据并交接上下文' : '可切换到你名下其他托管或外部 CodexWeb 实例接管该子任务'}
              >
                <select
                  data-testid="handoff-target-agent"
                  value={selectedAgentId}
                  disabled={busy}
                  onChange={e => {
                    setSelectedAgentId(e.target.value);
                    setLlmProvider('');
                    setLlmModel('');
                    setReasoningEffort('');
                  }}
                >
                  {!isDelegatedBranch && (
                    <option value="">跟随主控默认（{wf.target_agent_name || '默认'}）</option>
                  )}
                  {myAgents.map(a => (
                    <option key={a.id} value={a.id} disabled={a.state !== 'ready'}>
                      {a.name} ({a.kind === 'managed' ? '托管容器' : '外部自建'} · {a.state === 'ready' ? '就绪' : a.state}){String(a.id) === wfAgentId ? ' [主控默认]' : ''}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="tuning-form-grid">
              <Field label="目标 Harness" hint={toH === fromH ? '保持同 Harness 时请更换下方模型或思考强度' : '可跨 Harness 切换，也可同 Harness 换模型重开'}>
                <select
                  data-testid="handoff-target-harness"
                  value={toH}
                  onChange={e => {
                    const nextH = e.target.value as Harness;
                    setToH(nextH);
                    if (nextH !== toH) {
                      setLlmProvider('');
                      setLlmModel('');
                      setReasoningEffort('');
                    }
                  }}
                >
                  <option value="dsh">DSH{fromH === 'dsh' ? '（当前 · 可换模型/思考强度）' : ''}</option>
                  <option value="codex">Codex{fromH === 'codex' ? '（当前 · 可换模型/思考强度）' : ''}</option>
                  <option value="agy">AGY{fromH === 'agy' ? '（当前 · 可换模型/思考强度）' : ''}</option>
                </select>
              </Field>
              <Field label="切换原因（决定交接上下文策略）" hint={selectedPreset.shortDesc}>
                <select
                  data-testid="handoff-reason-select"
                  value={reasonCode}
                  onChange={e => setReasonCode(e.target.value as HandoffReasonCode)}
                >
                  {HANDOFF_REASON_OPTIONS.map(opt => (
                    <option key={opt.code} value={opt.code}>{opt.label}</option>
                  ))}
                </select>
              </Field>
            </div>

            <HarnessModelEffortPicker
              harness={toH}
              modelsByHarness={modelsByHarness}
              model={llmModel}
              effort={reasoningEffort}
              loading={catalogQ.isLoading}
              sourceNote={modelSourceNote}
              disabled={busy}
              testIdPrefix="handoff-model"
              onChange={next => {
                setLlmProvider(next.llm_provider);
                setLlmModel(next.llm_model);
                setReasoningEffort(next.reasoning_effort);
              }}
            />

            <Field label="补充说明（可选）">
              <input
                data-testid="handoff-reason-note"
                value={reasonNote}
                maxLength={240}
                onChange={e => setReasonNote(e.target.value)}
                placeholder={isBreakthrough ? '可选：例如「原方案卡在 Prefill 瓶颈，希望跳出思路探索新结构」' : '可选，补充本次切换备注'}
              />
            </Field>

            <div
              className="tuning-summary-box"
              data-testid="handoff-policy-preview"
              data-context-policy={selectedPreset.policy}
              style={{
                fontSize: '.78rem',
                display: 'grid',
                gap: 6,
                background: isBreakthrough ? '#f9f5ff' : isDiagnostic ? '#fffaf0' : undefined,
                border: isBreakthrough ? '1px solid #c9b5f5' : isDiagnostic ? '1px solid #f0d7a8' : undefined,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong>交接内容预览 · {branch.project_path}</strong>
                <span className={`tuning-pill ${isBreakthrough ? 'formal' : isDiagnostic ? 'warn' : 'overlay'}`}>
                  {isBreakthrough ? '🛡️ 防污染轻交接 (clean_breakthrough)' : isDiagnostic ? '🔍 独立交叉复核 (diagnostic_cross_check)' : `📦 ${selectedPreset.policyBadge}`}
                </span>
              </div>
              {isBreakthrough ? (
                <ul className="handoff-checklist">
                  <li><b>✅ 仅交接客观进展与可运行现场</b>：目标 v{wf.objective_version ?? 1}（{hasGoalPrompt ? String(obj.goal_prompt).slice(0, 64) : `TTFT ≤ ${obj.ttft_ms ?? '—'}ms · TPOT ≤ ${obj.tpot_ms ?? '—'}ms · TPS ≥ ${obj.throughput_tps ?? '—'}`}）、当前最优（<b>{bestLine}</b>）、算力 <b>{rt.compute_resource_ref || '共享池引用'}</b> / 容器 <b>{rt.container_name || '按需启动'}</b>、中间产物 <b>{artifactsCount}</b> 份及已完成阶段名。</li>
                  <li><b>🧹 主动剥离防上下文污染</b>：<b>不携带</b>上一任会话 ID、旧会话推理摘要、历史尝试事件流与旧研究草稿，避免旧局部最优思维定势污染新会话。</li>
                  <li><b>🚀 突破探索指令</b>：要求新 Harness / 新模型从第一性原理审视目标与现场产物，自主探索突破瓶颈的新方案。</li>
                </ul>
              ) : isDiagnostic ? (
                <ul className="handoff-checklist">
                  <li><b>✅ 保留客观证据</b>：目标 v{wf.objective_version ?? 1}、当前最优（<b>{bestLine}</b>）、运行现场（算力 <b>{rt.compute_resource_ref || '共享池'}</b> · 产物 <b>{artifactsCount}</b> 份）与关键事件。</li>
                  <li><b>🔍 独立复核约束</b>：剥离旧会话绑定，将前任文字结论标为「待独立核验」，指令新模型直接依据日志与实测复查。</li>
                </ul>
              ) : (
                <ul className="handoff-checklist">
                  <li>目标约束：<b>目标 v{wf.objective_version ?? 1}</b>（{hasGoalPrompt ? `${String(obj.goal_prompt).slice(0, 64)}…` : `TTFT ≤ ${obj.ttft_ms ?? '—'}ms · TPOT ≤ ${obj.tpot_ms ?? '—'}ms · TPS ≥ ${obj.throughput_tps ?? '—'}`}）</li>
                  <li>Skill 断点：<b>{activeStep?.title || '暂无执行中节点'}</b>，绑定规则与 Skills（{(Array.isArray(branch.skills_json) ? branch.skills_json : []).slice(0, 3).join('、') || branch.skill_ref || '默认'}）</li>
                  <li>运行现场：算力 <b>{rt.compute_resource_ref || '共享池引用'}</b> · 容器 <b>{rt.container_name || '按需启动'}</b> · 中间产物 <b>{artifactsCount}</b> 份</li>
                  <li>完整交接上一任进展摘要与最近事件流，执行器接收派发后写入 <code>.am-handoff/</code>。</li>
                </ul>
              )}
            </div>
            <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
              <input type="checkbox" checked={leaseFixed || preserveLease} disabled={leaseFixed} onChange={e => setPreserveLease(e.target.checked)} />
              <span>保留当前算力租约{draft ? '（修改子任务时不释放卡位）' : busyLease ? '（外部实验尚未确认停止）' : '（取消勾选将释放卡位）'}</span>
            </label>
            <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
              <input type="checkbox" checked={resume} disabled={Boolean(locked)} onChange={e => setAutoResume(e.target.checked)} />
              <span>{branch.has_open_waits ? '切换后激活分支，等待答复' : toH === 'dsh' ? '切换后立即唤醒 DSH 续跑' : '切换后激活分支，进入待命'}</span>
            </label>
            <div className="handoff-outcome" role="status">
              <strong>{draft ? '保存修改后' : '确认切换后'}</strong>
              {stale ? '任务状态已变化，请返回并重新核对。' : nothingChanged ? '目标实例、Harness 与模型/思考强度均未变化，请至少修改其中一项。' : outcome}
              {draft && <small>本次确认只更新草稿，返回编辑窗后点击「保存修改」才会生效。</small>}
            </div>
          </div>
          <div className="am-modal-foot">
            <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
            <button type="submit" className="button primary" disabled={busy || blocked || nothingChanged}>
              {busy ? '切换中…' : draft ? '确认交接设置' : agentChanged ? `确认切换至「${targetAgentObj?.name || '目标实例'}」(${HARNESS_LABELS[toH]})` : toH === fromH ? `确认切换模型并重开 (${HARNESS_LABELS[toH]})` : `确认无感切换至 ${HARNESS_LABELS[toH]}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Compact Modal #3: Edit Subtask (Skills / AGENTS.md / Project / Reopen) triggered directly from main flow graph node! */
export function EditSubtaskModal({
  wf,
  branch,
  me,
  members = [],
  canManageWorkflow = true,
  busy,
  onClose,
  onSave,
}: {
  wf: Row;
  branch: Row;
  me?: Identity;
  members?: Row[];
  canManageWorkflow?: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (body: Record<string, unknown>, okMsg: string) => Promise<void>;
}) {
  const cache = useQueryClient();
  const [editDelegationOpen, setEditDelegationOpen] = useState(false);
  const wfAgentId = String(wf.target_agent_id || 'managed-default');
  const branchAgentId = String(branch.target_agent_id || '');
  const origEffectiveAgentId = branchAgentId || wfAgentId;
  const isDelegatedBranch = branch.delegation_status === 'accepted' && Boolean(branch.assignee_member_id);
  const isOwnDelegatedAssignee = Boolean(isDelegatedBranch && me && String(me.member.id) === String(branch.assignee_member_id));
  const canSelectOwnAgent = !isDelegatedBranch || isOwnDelegatedAssignee;
  const myAgentsQ = useData('/tuning/codexweb/instances', Boolean(canSelectOwnAgent || canManageWorkflow), 5000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];

  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    if (isDelegatedBranch) return branchAgentId;
    return branchAgentId && branchAgentId !== wfAgentId ? branchAgentId : '';
  });
  const effectiveTargetAgentId = canSelectOwnAgent ? (selectedAgentId || wfAgentId) : wfAgentId;
  const agentChanged = canSelectOwnAgent && effectiveTargetAgentId !== origEffectiveAgentId;
  const selectedAgentObj = myAgents.find(a => String(a.id) === effectiveTargetAgentId) || null;

  const catalogQ = useData(`/tuning/codexweb/catalog?agent_id=${encodeURIComponent(effectiveTargetAgentId)}`, true, 5000);
  const delegatedModelsQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(branchAgentId || wfAgentId)}&workflow_id=${encodeURIComponent(String(wf.id || ''))}&branch_key=${encodeURIComponent(String(branch.branch_key || ''))}&models_only=1`,
    Boolean(isDelegatedBranch && !isOwnDelegatedAssignee && branchAgentId && branchAgentId !== wfAgentId),
    10000,
  );
  const cwProjects: Row[] = catalogQ.data?.projects || [];
  const cwSkills: Row[] = catalogQ.data?.skills || [];
  const modelsByHarness: ModelsByHarness = (isDelegatedBranch && !isOwnDelegatedAssignee && branchAgentId && branchAgentId !== wfAgentId && delegatedModelsQ.data?.models_by_harness)
    ? delegatedModelsQ.data.models_by_harness
    : (catalogQ.data?.models_by_harness || {});
  const editModelSourceNote = delegatedModelsQ.data?.delegated_capability_only
    ? `来自 @${delegatedModelsQ.data?.delegated_owner_id || branch.assignee_member_id || '同事'} 授权实例（隐私目录已隔离）`
    : (agentChanged && selectedAgentObj ? `已实时切换读取「${selectedAgentObj.name}」的模型与目录` : (selectedAgentObj && effectiveTargetAgentId !== wfAgentId ? `当前读取独立实例「${selectedAgentObj.name}」` : ''));
  const hasQuarantine = branch.status === 'quarantined' || Number(branch.quarantined_leases_count || 0) > 0;
  const hasStopping = Boolean(branch.runtime_context_json?.stop_pending || Number(branch.stopping_leases_count || 0) > 0);
  const wfPaused = wf.status === 'paused';
  const wfWaitingReview = wf.status === 'waiting_review';
  const isFormalUnready = (branch.track === 'track_formal' && !branch.design_ready) || (branch.status === 'queued' && branch.track === 'track_formal');

  const [title, setTitle] = useState(String(branch.title || ''));
  const origHarness = (branch.harness || 'dsh') as 'dsh' | 'codex' | 'agy';
  const [initialHarness] = useState<'dsh' | 'codex' | 'agy'>(origHarness);
  const [baseBranchEpoch] = useState<number>(Number(branch.epoch || 1));
  const [handoff, setHandoff] = useState<HandoffChoice | null>(null);
  const [choosing, setChoosing] = useState<Harness | null>(null);
  const harness = handoff?.to_harness ?? initialHarness;
  const [llmProvider, setLlmProvider] = useState(String(branch.llm_provider || ''));
  const [llmModel, setLlmModel] = useState(String(branch.llm_model || ''));
  const [reasoningEffort, setReasoningEffort] = useState(String(branch.reasoning_effort || ''));
  const [projectPath, setProjectPath] = useState(String(branch.project_path || 'projects/AM-推理框架调优'));
  const [skills, setSkills] = useState<string[]>(
    Array.isArray(branch.skills_json) && branch.skills_json.length ? branch.skills_json : [String(branch.skill_ref || 'agent-led-inference-tuner')],
  );
  const [presetMode, setPresetMode] = useState<'overlay' | 'project_write'>((branch.agents_preset_mode || 'overlay') as 'overlay' | 'project_write');
  const [presetText, setPresetText] = useState(String(branch.agents_preset_text || ''));
  const [allowSplit, setAllowSplit] = useState<boolean>(branch.role !== 'master' && !branch.parent_branch_key ? branch.allow_split !== false : false);
  const [maxSplits, setMaxSplits] = useState<number>(Math.min(8, Math.max(1, Number(branch.max_splits || 2))));
  const [scopeContract, setScopeContract] = useState<string>(String(branch.scope_contract || ''));
  const [terminationCriteria, setTerminationCriteria] = useState<string>(String(branch.termination_criteria || ''));
  const [backupDelegates, setBackupDelegates] = useState<BackupDelegateDraft[]>(() => (
    Array.isArray(branch.backup_delegates_json)
      ? branch.backup_delegates_json.map((x: Row) => ({
          member_id: String(x.member_id || ''),
          member_name: x.member_name ? String(x.member_name) : undefined,
          note: x.note ? String(x.note) : '',
          status: x.status ? String(x.status) : undefined,
          agent_name: x.agent_name ? String(x.agent_name) : undefined,
          harness: x.harness ? String(x.harness) : undefined,
        })).filter((x: BackupDelegateDraft) => x.member_id)
      : []
  ));
  const [quotaFallbacks, setQuotaFallbacks] = useState<QuotaFallbackDraft[]>(() => (
    normalizeQuotaFallbackDrafts(branch.runtime_context_json?.quota_fallbacks)
  ));
  const [reopen, setReopen] = useState(false);
  const [withdrawReview, setWithdrawReview] = useState(false);
  const [baseSubId] = useState(String(wf.delivery_review_json?.submission_id || ''));
  const [baseObjVer] = useState(Number(wf.objective_version || 1));
  const [savingAgents, setSavingAgents] = useState(false);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const remoteEpochChanged = Number(branch.epoch || 1) !== baseBranchEpoch;

  useEscapeClose(!busy && !savingAgents && !choosing, onClose);

  useEffect(() => {
    if (!presetText && cwProjects.length > 0) {
      const m = cwProjects.find(p => p.path === projectPath);
      if (m?.agents_md) setPresetText(String(m.agents_md));
    }
  }, [cwProjects, projectPath]);

  const matchedProj = cwProjects.find(p => p.path === projectPath);
  const availSkills: Row[] = matchedProj ? [...(matchedProj.skills || []), ...(matchedProj.inherited_skills || [])] : cwSkills;
  const displaySkills = availSkills.length ? availSkills : cwSkills;
  const switchState = handoffState(wf, branch, harness, handoff?.auto_resume ?? false);
  const canReopen = !wfPaused && wf.status !== 'completed' && !hasQuarantine && !hasStopping && !isFormalUnready;
  const shouldReopen = handoff ? switchState.resume : canReopen && reopen;
  const switchConflict = remoteEpochChanged || origHarness !== initialHarness || Number(wf.objective_version || 1) !== baseObjVer;

  // The edit form owns all drafts. Confirming the switch never issues a separate request.
  if (choosing) {
    return (
      <QuickHandoffModal
        wf={wf}
        branch={{ ...branch, project_path: projectPath, skills_json: skills }}
        me={me}
        targetHarness={choosing}
        draft={{
          reason: handoff?.reason_note ?? '',
          reason_code: handoff?.reason_code,
          target_agent_id: handoff?.target_agent_id ?? (agentChanged ? selectedAgentId : undefined),
          llm_provider: handoff?.llm_provider,
          llm_model: handoff?.llm_model,
          reasoning_effort: handoff?.reasoning_effort,
          reopen: handoff?.auto_resume ?? reopen,
        }}
        busy={busy || savingAgents}
        onClose={() => setChoosing(null)}
        onConfirm={async choice => {
          setHandoff(choice);
          if (choice.target_agent_id !== undefined) {
            setSelectedAgentId(choice.target_agent_id === '__inherit__' ? '' : String(choice.target_agent_id || ''));
          }
          setLlmProvider(choice.llm_provider || '');
          setLlmModel(choice.llm_model || '');
          setReasoningEffort(choice.reasoning_effort || '');
          setChoosing(null);
        }}
      />
    );
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      // I05: Lock expected_branch_epoch AND only send `harness` when user actually modified it (never rollback another tab's Harness switch!)
      if (handoff && switchConflict) throw new Error('目标或分支已更新，请重新打开编辑窗核对后再切换。');
      const modelChanged = llmProvider !== String(branch.llm_provider || '')
        || llmModel !== String(branch.llm_model || '')
        || reasoningEffort !== String(branch.reasoning_effort || '');
      await onSave(
        {
          action: 'update_branch_config',
          branch_key: branch.branch_key,
          expected_branch_epoch: baseBranchEpoch,
          title,
          ...(agentChanged ? { target_agent_id: selectedAgentId || '__inherit__' } : {}),
          ...(handoff ? {
            harness,
            handoff_reason: handoff.reason || `手动切换 ${HARNESS_LABELS[initialHarness]} → ${HARNESS_LABELS[harness]}`,
            handoff_reason_code: handoff.reason_code,
            handoff_context_policy: handoff.context_policy,
            llm_provider: llmProvider,
            llm_model: llmModel,
            reasoning_effort: reasoningEffort,
            preserve_lease: true,
          } : (modelChanged || agentChanged ? {
            llm_provider: llmProvider,
            llm_model: llmModel,
            reasoning_effort: reasoningEffort,
          } : {})),
          project_path: projectPath,
          skills,
          agents_preset_mode: presetMode,
          agents_preset_text: presetText,
          ...(canManageWorkflow && !branch.parent_branch_key ? {
            quota_fallbacks: quotaFallbacks
              .filter(q => (q.source === 'self' ? Boolean(q.agent_id) : Boolean(q.member_id)))
              .map(q => ({
                id: q.id,
                source: q.source,
                member_id: q.source === 'colleague' ? q.member_id : '',
                agent_id: q.source === 'self' ? q.agent_id : (q.agent_id || ''),
                harness: q.harness,
                llm_provider: q.llm_provider,
                llm_model: q.llm_model,
                reasoning_effort: q.reasoning_effort,
                note: q.note,
              })),
          } : {}),
          ...(branch.role !== 'master' ? {
            scope_contract: scopeContract.trim(),
            termination_criteria: terminationCriteria.trim(),
            ...(canManageWorkflow && !branch.parent_branch_key ? {
              allow_split: allowSplit,
              max_splits: maxSplits,
              backup_delegates: backupDelegates.map(b => ({ member_id: b.member_id, note: (b.note || '').trim() })),
            } : {}),
          } : {}),
          ...(canManageWorkflow ? {
            reopen: shouldReopen,
            ...(wfWaitingReview && shouldReopen && withdrawReview ? {
              withdraw_review: true,
              expected_submission_id: baseSubId,
              expected_objective_version: baseObjVer,
            } : {}),
          } : {}),
        },
        handoff
          ? `已切换至 ${HARNESS_LABELS[harness]}${agentChanged && selectedAgentObj ? ` · ${selectedAgentObj.name}` : ''}。${switchState.outcome}`
          : agentChanged
            ? `已将子任务 ${branch.branch_key} 切换至「${selectedAgentObj?.name || wf.target_agent_name || '目标实例'}」并同步 AM 目录与算力凭据`
            : `已更新子任务 ${branch.branch_key}`,
      );
      onClose();
    } catch (ex) {
      setErr(ex);
    }
  }

  async function writeProjectAgents() {
    if (!matchedProj) return;
    setSavingAgents(true);
    setErr(null);
    try {
      await api('/tuning/codexweb/agents-preset', 'PUT', {
        agent_id: effectiveTargetAgentId,
        project_id: matchedProj.id,
        text: presetText,
        revision: matchedProj.agents_revision || 'missing',
      });
      await cache.invalidateQueries({ queryKey: ['hub'] });
      setNote(`已写入项目「${matchedProj.name}」的 AGENTS.md`);
    } catch (ex) {
      setErr(ex);
    } finally {
      setSavingAgents(false);
    }
  }

  return (
    <div className="am-modal-backdrop">
      <div className="am-compact-modal wide" role="dialog" aria-modal="true" aria-label={`修改子任务 ${branch.branch_key}`} data-testid={`edit-subtask-modal-${branch.branch_key}`}>
        <div className="am-modal-head">
          <strong>修改子任务 · {branch.branch_key}</strong>
          <button type="button" className="button icon-button" onClick={onClose} disabled={busy}><Icon name="close" /></button>
        </div>
        <form onSubmit={onSubmit}>
          <div className="am-modal-body">
            {remoteEpochChanged && (
              <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px' }}>
                该分支已被其他窗口更新至 epoch {branch.epoch}（当前 Harness={(branch.harness || 'dsh').toUpperCase()}；本窗口基于 epoch {baseBranchEpoch}）。直接保存将被 409 拦截以防回滚他人修改，请关闭并重新打开确认最新配置。
              </div>
            )}
            {note && <div className="notice-ok">{note}</div>}
            <ErrorMessage error={err} />
            <div className="tuning-form-grid">
              <Field label="子任务名称"><input value={title} onChange={e => setTitle(e.target.value)} required /></Field>
              <Field label="执行 Harness" hint={switchConflict ? '配置已变化，请重新打开编辑窗' : '更换时确认交接设置，保存后生效'}>
                <select aria-label="执行 Harness" value={harness} disabled={busy || savingAgents || hasQuarantine || switchConflict}
                  title={hasQuarantine ? '隔离分支须先核对放卡后再切换 Harness' : undefined}
                  onChange={e => {
                    const next = e.target.value as Harness;
                    if (next === initialHarness) {
                      setHandoff(null);
                      setLlmProvider(String(branch.llm_provider || ''));
                      setLlmModel(String(branch.llm_model || ''));
                      setReasoningEffort(String(branch.reasoning_effort || ''));
                    } else {
                      setChoosing(next);
                    }
                  }}>
                  <option value="dsh">DSH</option>
                  <option value="codex">Codex</option>
                  <option value="agy">AGY</option>
                </select>
              </Field>
            </div>

            {canSelectOwnAgent ? (
              <Field
                label="执行 CodexWeb 实例"
                hint={agentChanged
                  ? `保存后将重置旧实例会话、在「${selectedAgentObj?.name || wf.target_agent_name || '目标实例'}」自动同步 AM 目录/Skills 与算力凭据，并打包上下文无感接管`
                  : '可选择自己名下任意已就绪的托管或外部 CodexWeb（如 nas、公交车）独立接管该子任务'}
              >
                <select
                  aria-label="执行 CodexWeb 实例"
                  data-testid="edit-branch-agent-select"
                  value={selectedAgentId}
                  disabled={busy || savingAgents || hasQuarantine || switchConflict}
                  onChange={e => {
                    const nextAid = e.target.value;
                    setSelectedAgentId(nextAid);
                    setLlmProvider('');
                    setLlmModel('');
                    setReasoningEffort('');
                    if (handoff) {
                      setHandoff(prev => prev ? { ...prev, target_agent_id: nextAid || '__inherit__', llm_provider: '', llm_model: '', reasoning_effort: '' } : prev);
                    }
                  }}
                >
                  {!isDelegatedBranch && (
                    <option value="">跟随主控默认（{wf.target_agent_name || '默认'}）</option>
                  )}
                  {myAgents.map(a => (
                    <option key={a.id} value={a.id} disabled={a.state !== 'ready'}>
                      {a.name} ({a.kind === 'managed' ? '托管容器' : '外部自建'} · {a.state === 'ready' ? '就绪' : a.state}){String(a.id) === wfAgentId ? ' [主控默认]' : ''}
                    </option>
                  ))}
                  {selectedAgentId && !myAgents.some(a => String(a.id) === selectedAgentId) && (
                    <option value={selectedAgentId}>{branch.target_agent_name || selectedAgentId}</option>
                  )}
                </select>
              </Field>
            ) : (
              <div className="tuning-summary-box" style={{ fontSize: '.79rem', background: '#f5f8ff', borderColor: '#c7dafc' }} data-testid="edit-branch-agent-delegated-note">
                当前执行实例：<b>{branch.target_agent_name || '同事 CodexWeb'}</b>（由同事 @{branch.assignee_member_id} 授权托管）。如需改用你自己的其他 CodexWeb（如外部实例）接管，请先在下方「撤销授权并交回」。
              </div>
            )}
            {agentChanged && (
              <div className="notice-ok" style={{ fontSize: '.79rem' }} data-testid="edit-branch-agent-switch-notice">
                🔄 即将切换至 CodexWeb <b>「{selectedAgentObj?.name || wf.target_agent_name || '主控默认'}」</b>：下方模型列表与目录已实时刷新，保存后自动重置旧会话、同步 AM 目录/Skills 与算力凭据并打包交接包续跑（勾选下方「保存后重新激活」可立即唤醒执行）。
              </div>
            )}

            <HarnessModelEffortPicker
              harness={harness}
              modelsByHarness={modelsByHarness}
              model={llmModel}
              effort={reasoningEffort}
              loading={catalogQ.isLoading || delegatedModelsQ.isLoading}
              sourceNote={editModelSourceNote}
              disabled={busy || savingAgents || hasQuarantine}
              testIdPrefix="edit-model"
              onChange={next => {
                setLlmProvider(next.llm_provider);
                setLlmModel(next.llm_model);
                setReasoningEffort(next.reasoning_effort);
                if (handoff) {
                  setHandoff(prev => prev ? { ...prev, ...next } : prev);
                }
              }}
            />

            <div className="tuning-form-grid">
              <Field label="CodexWeb 目录" hint={`完整路径：${projectPath}`}>
                {cwProjects.length > 0 ? (
                  <select value={projectPath} onChange={e => {
                    const nextP = e.target.value;
                    setProjectPath(nextP);
                    const mp = cwProjects.find(p => p.path === nextP);
                    if (mp) setPresetText(String(mp.agents_md || ''));
                  }}>
                    {cwProjects.map(p => <option value={p.path} key={p.id}>{p.name} ({p.path})</option>)}
                    {!cwProjects.some(p => p.path === projectPath) && <option value={projectPath}>{projectPath}</option>}
                  </select>
                ) : (
                  <input value={projectPath} onChange={e => setProjectPath(e.target.value)} />
                )}
              </Field>
              <Field label="AGENTS.md 模式">
                <select value={presetMode} onChange={e => setPresetMode(e.target.value as 'overlay' | 'project_write')}>
                  <option value="overlay">仅会话叠加态（不改原文件）</option>
                  <option value="project_write">允许写回项目 AGENTS.md</option>
                </select>
              </Field>
            </div>

            <div>
              <small className="muted" style={{ display: 'block', marginBottom: 4 }}>绑定 Skills（来自 CodexWeb，已选 {skills.length} 个）：</small>
              <div className="skill-picker">
                {displaySkills.map(s => {
                  const name = String(s.name);
                  const sel = skills.includes(name);
                  return (
                    <button
                      type="button"
                      key={name}
                      className={`skill-chip-btn${sel ? ' selected' : ''}`}
                      onClick={() => setSkills(prev => prev.includes(name) ? prev.filter(x => x !== name) : [...prev, name])}
                    >
                      {sel ? '✓ ' : '+ '}{name}
                    </button>
                  );
                })}
              </div>
            </div>

            <Field label="AGENTS.md 预设内容">
              <textarea rows={4} value={presetText} onChange={e => setPresetText(e.target.value)} style={{ fontFamily: 'ui-monospace, monospace', fontSize: '.78rem' }} />
            </Field>
            {branch.role !== 'master' && (
              <div className="tuning-form-grid">
                <Field label="独占范围契约（防并行冲突）">
                  <input
                    value={scopeContract}
                    onChange={e => setScopeContract(e.target.value)}
                    placeholder="例如：仅负责 TP8 Prefix Cache 路径与基准复测，不改动算子目录"
                  />
                </Field>
                <Field label="终止收敛条件">
                  <input
                    value={terminationCriteria}
                    onChange={e => setTerminationCriteria(e.target.value)}
                    placeholder="例如：输出吞吐 >= 120 tok/s 或连续 2 轮无增益后汇报主控收束"
                  />
                </Field>
              </div>
            )}
            {canManageWorkflow && !branch.parent_branch_key && (
              <QuotaFallbackEditor
                workflowId={String(wf.id || '')}
                branchKey={String(branch.branch_key || '')}
                isMaster={branch.role === 'master' || branch.branch_key === 'lead'}
                currentAgentId={effectiveTargetAgentId}
                currentHarness={harness}
                myInstances={myAgents}
                colleagues={members.filter(m => String(m.id) !== String(me?.member?.id || ''))}
                value={quotaFallbacks}
                disabled={busy || hasQuarantine || wf.status === 'completed'}
                onChange={setQuotaFallbacks}
              />
            )}
            {canManageWorkflow && branch.role !== 'master' && !branch.parent_branch_key && (
              <BackupDelegatePoolSection
                allowSplit={allowSplit}
                maxSplits={maxSplits}
                backupDelegates={backupDelegates}
                colleagues={members.filter(m => String(m.id) !== String(me?.member?.id || ''))}
                primaryMemberId={String(branch.assignee_member_id || branch.delegation_json?.to_member_id || '')}
                disabled={busy || hasQuarantine || wf.status === 'completed'}
                testIdPrefix={`edit-branch-${branch.branch_key}`}
                onChangeAllowSplit={setAllowSplit}
                onChangeMaxSplits={setMaxSplits}
                onChangeBackups={setBackupDelegates}
              />
            )}
            {canManageWorkflow && me && branch.role !== 'master' && (
              <div
                style={{ display: 'grid', gap: 8, padding: '8px 10px', background: '#faf8ff', borderRadius: 9, border: '1px solid #dfd8f7' }}
                data-testid={`edit-modal-delegation-${branch.branch_key}`}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: '.82rem' }}>
                    <strong>🤝 委派 / 转让给同事执行（A2A）</strong>
                    {branch.delegation_status === 'accepted' && branch.assignee_member_id ? (
                      <span className="tuning-pill overlay">当前由 @{branch.assignee_member_id} 接手</span>
                    ) : branch.delegation_status === 'pending_acceptance' && branch.delegation_json?.to_member_id ? (
                      <span className="tuning-pill warn">待 @{branch.delegation_json.to_member_id} 接收授权</span>
                    ) : (
                      <span className="muted">当前由工作流主控自执行</span>
                    )}
                  </div>
                  {branch.delegation_status !== 'pending_acceptance' && (
                    <button
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy || hasQuarantine || wf.status !== 'running' || branch.status === 'cancelled'}
                      title={
                        wf.status !== 'running'
                          ? '仅运行中的工作流支持委派同事'
                          : hasQuarantine
                            ? '隔离分支需先核对放卡'
                            : branch.status === 'cancelled'
                              ? '已取消分支请先勾选下方「保存后重新激活」并保存后再委派'
                              : undefined
                      }
                      onClick={() => setEditDelegationOpen(v => !v)}
                      data-testid={`edit-modal-delegate-toggle-${branch.branch_key}`}
                    >
                      {editDelegationOpen ? '收起委派面板' : branch.delegation_status === 'accepted' ? '改派其他同事' : '选择同事委派/转让'}
                    </button>
                  )}
                </div>
                <BranchDelegationDrawer
                  wf={wf}
                  branch={branch}
                  me={me}
                  members={members}
                  busy={busy}
                  open={editDelegationOpen}
                  onToggle={() => setEditDelegationOpen(v => !v)}
                  onRunControl={async (body, okMsg) => {
                    await onSave(body, okMsg);
                    setNote(okMsg);
                    setEditDelegationOpen(false);
                  }}
                />
              </div>
            )}
            {canManageWorkflow && (handoff ? (
              <div className="handoff-outcome" role="status" data-testid="handoff-draft">
                <div className="row-actions">
                  <strong>待保存 · {HARNESS_LABELS[initialHarness]} → {HARNESS_LABELS[harness]}</strong>
                  <button type="button" className="dag-mini-btn" onClick={() => setChoosing(harness)} disabled={busy || savingAgents || switchConflict}>调整交接</button>
                  <button type="button" className="dag-mini-btn" onClick={() => setHandoff(null)}>撤销切换</button>
                </div>
                {switchState.outcome}
              </div>
            ) : (
            <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
              <input
                type="checkbox"
                checked={shouldReopen}
                disabled={!canReopen}
                onChange={e => {
                  setReopen(e.target.checked);
                  if (!e.target.checked) setWithdrawReview(false);
                }}
              />
              <span>
                {hasQuarantine
                  ? '隔离中不可直接激活（请先核对放卡）'
                  : hasStopping
                    ? '停机确认中不可直接激活（请等待设备端退出回执）'
                    : isFormalUnready
                      ? '未通过 DESIGN_READY 准入门禁，不可直接激活'
                      : wfPaused
                        ? '工作流暂停中不可直接激活'
                        : wf.status === 'completed'
                          ? '工作流已结项，继续调优需先修改目标'
                          : '保存后重新激活该子任务'}
              </span>
            </label>
            ))}
            {canManageWorkflow && wfWaitingReview && shouldReopen && (
              <label className="checkline" style={{ margin: 0, fontSize: '.8rem', color: '#9a3412' }}>
                <input type="checkbox" checked={withdrawReview} onChange={e => setWithdrawReview(e.target.checked)} />
                <span>同步撤回当前待独立审核送审单（工作流与团队任务将同步退回运行中，旧审核窗口自动失效）</span>
              </label>
            )}
          </div>
          <div className="am-modal-foot">
            <div className="row-actions">
              {presetMode === 'project_write' && matchedProj && (
                <button type="button" className="button" disabled={busy || savingAgents} onClick={() => void writeProjectAgents()}>写回项目 AGENTS.md</button>
              )}
            </div>
            <div className="row-actions">
              <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
              <button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : '保存修改'}</button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
