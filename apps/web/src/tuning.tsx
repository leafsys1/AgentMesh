import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Badge, Empty, ErrorMessage, Field, Icon, Link, Loading, PageHead, Panel,
  api, chineseDate, go, useData, type Identity, type Row,
} from './core';
import { JOB_LABELS, branchStatus, ExperimentStatus, EditSubtaskModal, QuickHandoffModal, SubtaskProgressModal, HarnessModelEffortPicker, formatModelEffortBadge, extractEventDetailLines, type ModelsByHarness } from './tuning-subtask';
import { CloseoutModal } from './tuning-closeout';
import { BackupDelegateInviteBanner, BackupDelegatePoolSection, OversightPanel, type BackupDelegateDraft } from './tuning-collab';
import { QuotaFallbackInviteBanner } from './tuning-quota-fallback';
import { AgentsCompactSection } from './agents';
import { CreateCustomTemplateModal, type TaskTemplate } from './tuning-templates';
import { BranchMarkdownWithFileLinks } from './tuning-file-preview';
import { WorkflowMemberPermissionsForm } from './tuning-permissions';
import { DEFAULT_DUAL_AUDIT_PROMPT, DEFAULT_DUAL_FIX_PROMPT, DualAuditWorkbench } from './tuning-dual-audit';
import {
  GoalAttachmentsBar,
  goalAttachmentsSignature,
  normalizeGoalAttachments,
  toGoalAttachmentPayload,
  type GoalAttachmentItem,
} from './tuning-attachments';

const STAGE_LABELS: Record<string, string> = {
  single_boot_baseline: '阶段 1 · 单次拉起基线',
  bottleneck_profile: '阶段 2 · 瓶颈画像定位',
  parallel_explore: '阶段 3 · 双轨并行探索',
  formal_verify: '阶段 4 · 正式验收达标',
  delivery_closeout: '阶段 5 · 交付收尾',
  independent_review: '阶段 6 · 独立审核闭环',
  completed: '已验收闭环',
  paused: '已强停暂停',
  aborted: '已终止',
};

const TRACK_LABELS: Record<string, string> = {
  lead: '主控协调',
  track_fast: 'Track-Fast 沙箱原型',
  track_formal: 'Track-Formal 正式集成',
  standalone_op: '独立算子线',
};

const HARNESS_LABELS: Record<string, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  agy: 'AGY',
};

function fmtNum(v: unknown, unit = '') {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const readable = Math.abs(n) > 0 && Math.abs(n) < 0.001 ? n.toExponential(2) : Number(n.toFixed(3));
  return `${readable}${unit}`;
}

function MetricValue({ value, unit = '' }: { value: unknown; unit?: string }) {
  const [fallback, setFallback] = useState(false);
  const [copied, setCopied] = useState('');
  const raw = String(value);
  if (value == null || !Number.isFinite(Number(value))) return <>—</>;
  async function copy() {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(raw);
      window.setTimeout(() => setCopied(''), 1500);
    } catch {
      setFallback(true);
    }
  }
  if (fallback) return <input type="text" readOnly value={raw} aria-label="原始指标值" autoFocus onFocus={e => e.target.select()} onBlur={() => setFallback(false)} />;
  return (
    <button type="button" className="wb-metric-value" data-value={raw} onClick={() => void copy()} title={`复制原值 ${raw}${unit}`}>
      {fmtNum(value, unit)}{copied === raw && <small role="status">已复制</small>}
    </button>
  );
}

function currentCandidate(wf: Row): Row {
  const snapshot = ['waiting_review', 'completed'].includes(wf.status) && wf.delivery_review_json?.snapshot;
  const candidate = (snapshot ? snapshot.candidate : wf.current_best_json) || {};
  if (candidate.stale_for_objective || candidate.objective_version != null && Number(candidate.objective_version) !== Number(wf.objective_version)) return {};
  return candidate;
}

function fmtTokens(n: unknown) {
  const v = Number(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 100_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function countCandCards(cards: unknown): number {
  if (!Array.isArray(cards) || !cards.length) return 0;
  let total = 0;
  for (const item of cards) {
    const s = String(item || '').trim();
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(s);
    if (m) {
      total += Math.max(0, Number(m[2]) - Number(m[1]) + 1);
    } else if (s) {
      total += 1;
    }
  }
  return total;
}

function buildCompactPoolSummary(cands: Row[], leases: Row[] = [], fallbackProfile = '') {
  if (!Array.isArray(cands) || !cands.length) {
    return {
      headline: fallbackProfile || '动态共享算力池',
      chipsText: '',
      totalCards: 0,
      activeLeased: leases.filter(l => l.state === 'active').length,
      tooltip: fallbackProfile || '尚未限定候选算力节点（按需从共享池调度）',
    };
  }
  const byChip = new Map<string, number>();
  let totalCards = 0;
  for (const c of cands) {
    const chip = String(c.chip || '').trim() || '算力机';
    byChip.set(chip, (byChip.get(chip) || 0) + 1);
    totalCards += countCandCards(c.cards);
  }
  const chipsText = [...byChip.entries()].map(([k, n]) => `${k} ×${n}`).join(' · ');
  const activeLeased = leases.filter(l => l.state === 'active').length;
  const previewNames = cands.slice(0, 12).map(c => String(c.label || c.node)).join('、');
  const tooltip = `候选算力池共 ${cands.length} 台（${chipsText}${totalCards > 0 ? ` · ${totalCards} 卡` : ''}）：${previewNames}${cands.length > 12 ? ` 等 ${cands.length} 台` : ''}。点击调整目标或候选算力池。`;
  return {
    headline: `候选池 ${cands.length} 台`,
    chipsText,
    totalCards,
    activeLeased,
    tooltip,
  };
}

function harnessBadge(harness?: string) {
  const h = (harness || 'dsh').toLowerCase();
  return <span className={`tuning-pill harness-${h}`}>{HARNESS_LABELS[h] || h.toUpperCase()}</span>;
}

function TuningModal({
  title,
  ariaLabel,
  wide = false,
  busy = false,
  error,
  onClose,
  children,
}: {
  title: string;
  ariaLabel?: string;
  wide?: boolean;
  busy?: boolean;
  error?: unknown;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog wide' : 'dialog'}
      aria-label={ariaLabel || title}
      onCancel={e => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button type="button" className="button icon-button" aria-label="关闭" onClick={onClose} disabled={busy}>
          <Icon name="close" />
        </button>
      </div>
      {error ? <div style={{ padding: '0 20px 8px' }}><ErrorMessage error={error} /></div> : null}
      {children}
    </dialog>
  );
}

function formatDieRange(dies: number[]): string {
  const sorted = [...new Set(dies)].sort((a, b) => a - b);
  if (!sorted.length) return '';
  const ranges: string[] = [];
  let start = sorted[0], prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `D${start}` : `D${start}-D${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `D${start}` : `D${start}-D${prev}`);
  return `${ranges.join(',')} (${sorted.length}卡)`;
}

function DynamicResourcePoolPanel({
  resources,
  pool,
  leaseHistory,
  workflowId,
  taskNumber,
  candidateResources = [],
  embedded = false,
}: {
  resources: Row[];
  pool: Row[];
  leaseHistory: Row[];
  workflowId?: string;
  taskNumber?: number;
  candidateResources?: Row[];
  embedded?: boolean;
}) {
  const [tab, setTab] = useState<'live' | 'history'>('live');
  const [showAllStandby, setShowAllStandby] = useState(false);

  // Aggregate cluster totals & per-chip capacity (scales cleanly to 50+ servers / 400+ dies!)
  const totalDies = pool.length;
  const idleDies = pool.filter(d => d.state === 'idle').length;
  const busyDies = totalDies - idleDies;
  const quarantinedDies = pool.filter(d => d.state === 'quarantined').length;
  const stoppingDies = pool.filter(d => d.state === 'stopping').length;

  const chipSummary = new Map<string, { chip: string; total: number; idle: number; servers: number }>();
  const labelByServer = new Map<string, string>();
  const chipByServer = new Map<string, string>();
  const slotsByResId = new Map<string, Row[]>();
  for (const slot of pool) {
    const rid = String(slot.resource_id || '');
    if (rid) {
      const arr = slotsByResId.get(rid) || [];
      arr.push(slot);
      slotsByResId.set(rid, arr);
    }
  }
  for (const r of resources) {
    const serverKey = String(r.label || r.node || r.id);
    labelByServer.set(serverKey, String(r.label || r.node));
    labelByServer.set(String(r.node), String(r.label || r.node));
    chipByServer.set(serverKey, String(r.chip || r.label || '型号未知'));
    const slots = slotsByResId.get(String(r.id)) || pool.filter(item => item.server === serverKey);
    const total = Number.isFinite(Number(r.total_dies)) && Number(r.total_dies) > 0 ? Number(r.total_dies) : slots.length;
    const idles = Number.isFinite(Number(r.idle_dies)) ? Number(r.idle_dies) : slots.filter(item => item.state === 'idle').length;
    const ch = String(r.chip || r.label || '型号未知');
    const prev = chipSummary.get(ch) || { chip: ch, total: 0, idle: 0, servers: 0 };
    prev.total += total;
    prev.idle += idles;
    prev.servers += 1;
    chipSummary.set(ch, prev);
  }

  // Group ONLY active/stopping/quarantined workflow leases compactly by (workflow, branch, server, state)
  type AllocGroup = { key: string; wfId: string; taskNum: number; branchKey: string; server: string; label: string; state: string; dies: number[] };
  const allocMap = new Map<string, AllocGroup>();
  for (const slot of pool) {
    if (!['active', 'stopping', 'quarantined'].includes(String(slot.state || ''))) continue;
    const k = `${slot.workflow_id || ''}:${slot.branch_key || ''}:${slot.server}:${slot.state}`;
    const g = allocMap.get(k) || {
      key: k,
      wfId: String(slot.workflow_id || ''),
      taskNum: Number(slot.task_number || 0),
      branchKey: String(slot.branch_key || '未知分支'),
      server: String(slot.server),
      label: String(slot.resource_label || labelByServer.get(String(slot.server)) || slot.server),
      state: String(slot.state),
      dies: [],
    };
    g.dies.push(Number(slot.die));
    allocMap.set(k, g);
  }
  const allAllocs = [...allocMap.values()];
  const focusAllocs = workflowId ? allAllocs.filter(a => a.wfId === workflowId) : allAllocs;
  const otherTaskBusyCount = workflowId
    ? allAllocs.filter(a => a.wfId !== workflowId).reduce((acc, a) => acc + a.dies.length, 0)
    : 0;

  // Separate candidate standby servers (for Layer 2) vs general standby pool, matching resource_id / label / host:port
  const normHost = (v: string) => v.trim().split(':')[0];
  const candOrder = new Map<string, number>();
  (candidateResources || []).forEach((c, idx) => {
    const keys = [String(c.resource_id || '').trim(), String(c.label || '').trim(), String(c.node || '').trim()];
    for (const raw of keys) {
      if (!raw) continue;
      if (!candOrder.has(raw)) candOrder.set(raw, idx);
      const h = normHost(raw);
      if (h && !candOrder.has(h)) candOrder.set(h, idx);
    }
  });
  const serverSummaries = resources.map(r => {
    const ridStr = String(r.id || '').trim();
    const labelStr = String(r.label || r.node || '').trim();
    const nodeStr = String(r.node || '').trim();
    const slots = slotsByResId.get(ridStr) || pool.filter(item => item.server === labelStr);
    const total = Number.isFinite(Number(r.total_dies)) && Number(r.total_dies) > 0 ? Number(r.total_dies) : slots.length;
    const idles = Number.isFinite(Number(r.idle_dies)) ? Number(r.idle_dies) : slots.filter(item => item.state === 'idle').length;
    const busy = Math.max(0, total - idles);
    const candIdx = candOrder.has(ridStr)
      ? candOrder.get(ridStr)!
      : candOrder.has(labelStr)
        ? candOrder.get(labelStr)!
        : candOrder.has(nodeStr)
          ? candOrder.get(nodeStr)!
          : candOrder.has(normHost(nodeStr))
            ? candOrder.get(normHost(nodeStr))!
            : -1;
    return {
      id: r.id,
      node: nodeStr,
      label: labelStr,
      chip: String(r.chip || r.label || '型号未知'),
      total,
      idle: idles,
      busy,
      isCandidate: candIdx >= 0,
      candIdx,
    };
  }).sort((a, b) => {
    if (a.isCandidate !== b.isCandidate) return Number(b.isCandidate) - Number(a.isCandidate);
    if (b.idle !== a.idle) return b.idle - a.idle;
    if (a.isCandidate && b.isCandidate && a.candIdx !== b.candIdx) return a.candIdx - b.candIdx;
    return a.label.localeCompare(b.label);
  });

  const visibleServers = showAllStandby ? serverSummaries : serverSummaries.slice(0, 6);
  const hiddenCount = Math.max(0, serverSummaries.length - visibleServers.length);

  const controls = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <div className="pool-tabs">
        <button type="button" className={tab === 'live' ? 'active' : ''} onClick={() => setTab('live')}>当前借用</button>
        <button type="button" className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
          用卡历史 ({leaseHistory.length})
        </button>
      </div>
      <Link to="/resources" className="button small">管理计算资源</Link>
    </div>
  );

  const body = tab === 'live' ? (
    resources.length === 0 ? (
      <Empty title="尚未登记共享算力服务器" description="前往左侧「计算资源」登记共享 NPU/GPU 服务器。" />
    ) : (
      <div className="pool-compact-wrap" data-testid="compact-resource-pool">
        {/* 1. Compact Active Usage Row */}
        <div className="pool-summary-row">
          <span className="pool-row-label">
            {workflowId ? `TASK-${taskNumber ?? ''} 当前占用` : '任务当前占用'}
          </span>
          <div className="pool-row-chips">
            {focusAllocs.length === 0 ? (
              <span className="muted" style={{ fontSize: '.78rem' }}>
                {workflowId
                  ? '当前未借卡'
                  : `当前暂无任务占卡（全池 ${idleDies}/${totalDies} 卡空闲可动态借用）`}
              </span>
            ) : (
              focusAllocs.map(a => (
                <span
                  key={a.key}
                  className={`pool-alloc-chip st-${a.state}`}
                  title={`${a.label} (${a.server}) · ${a.state}`}
                >
                  <span className={`dag-dot ${a.state === 'active' ? 'running' : a.state === 'stopping' ? 'waiting' : 'quarantined'}`} />
                  {!workflowId && a.taskNum ? <b>T{a.taskNum}·</b> : null}
                  <b>{a.branchKey}</b>
                  <span className="muted">{a.label}</span>
                  <code className="mono">{formatDieRange(a.dies)}</code>
                  {a.state === 'quarantined' && <span className="pool-state-tag danger">隔离冻结</span>}
                  {a.state === 'stopping' && <span className="pool-state-tag warn">停机中</span>}
                </span>
              ))
            )}
            {otherTaskBusyCount > 0 && (
              <span className="tuning-pill">其他任务在用 {otherTaskBusyCount} 卡</span>
            )}
          </div>
        </div>

        {/* 2. Compact Standby Pool Row (Chip Aggregates + Up to 6 Server Chips + Expand Toggle) */}
        <div className="pool-summary-row standby">
          <span className="pool-row-label">备用共享池</span>
          <div className="pool-row-chips">
            {[...chipSummary.values()].map(c => (
              <span key={c.chip} className="tuning-pill overlay" title={`${c.servers} 台 ${c.chip} 服务器`}>
                {c.chip} 空闲 {c.idle}/{c.total} ({c.servers}台)
              </span>
            ))}
            {quarantinedDies > 0 && <span className="tuning-pill danger">冻结 {quarantinedDies} 卡</span>}
            {stoppingDies > 0 && <span className="tuning-pill warn">停机确认中 {stoppingDies} 卡</span>}
            <span className="pool-divider" aria-hidden="true">|</span>
            {visibleServers.map(s => (
              <span
                key={s.id}
                className={`pool-node-pill ${s.isCandidate ? 'cand' : ''} ${s.idle === 0 ? 'full' : ''}`}
                title={`${s.label} (${s.node}) · ${s.chip} · 在用 ${s.busy} / 空闲 ${s.idle} / 共 ${s.total} 卡`}
              >
                {s.isCandidate && <em className="cand-star">备选</em>}
                <strong>{s.label}</strong>
                <small className="muted">{s.chip}</small>
                <span className={s.idle > 0 ? 'kpi-ok-txt' : 'kpi-miss-txt'}>闲 {s.idle}/{s.total}</span>
              </span>
            ))}
            {hiddenCount > 0 && (
              <button type="button" className="dag-mini-btn" onClick={() => setShowAllStandby(true)}>
                展开其余 {hiddenCount} 台…
              </button>
            )}
            {showAllStandby && serverSummaries.length > 6 && (
              <button type="button" className="dag-mini-btn" onClick={() => setShowAllStandby(false)}>
                收起
              </button>
            )}
          </div>
        </div>
      </div>
    )
  ) : leaseHistory.length === 0 ? (
    <Empty title="暂无用卡历史" description="任务结束、暂停放卡或切机后会自动保留历史记录。" />
  ) : (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>归还/变更时间</th>
            <th>关联任务</th>
            <th>执行分支</th>
            <th>共享节点 / 卡位</th>
            <th>结束状态</th>
          </tr>
        </thead>
        <tbody>
          {leaseHistory.map(h => (
            <tr key={h.id}>
              <td>{chineseDate(h.updated_at)}</td>
              <td><Link to={`/tuning/${h.workflow_id}`}>TASK-{h.task_number}</Link> · {h.workflow_title}</td>
              <td className="mono">{h.branch_key}</td>
              <td className="mono">{h.server_id}:Die{h.die_id}</td>
              <td>
                <span className={`tuning-pill ${h.state === 'preempted' ? 'warn' : 'overlay'}`}>
                  {h.state === 'preempted' ? '被抢占已切机释放' : '已归还释放'}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (embedded) {
    return (
      <div className="pool-embedded-wrap">
        <div className="pool-embedded-head">
          <small className="muted">
            全池 {resources.length} 台 · {totalDies} 卡（在用 {busyDies} · 空闲 {idleDies}）
          </small>
          {controls}
        </div>
        {body}
      </div>
    );
  }

  return (
    <Panel
      title={`共享算力池（${resources.length} 台 · ${totalDies} 卡 · 在用 ${busyDies} / 空闲 ${idleDies}）`}
      aside={controls}
    >
      {body}
    </Panel>
  );
}

function stepSummary(branch: Row) {
  const nodes: Row[] = branch.skill_graph?.nodes || [];
  const done = nodes.filter(node => node.status === 'done').length;
  const skipped = nodes.filter(node => node.status === 'skipped').length;
  const active = nodes.find(node => node.status === 'active');
  const text = [`完成 ${done}/${nodes.length}`, skipped ? `跳过 ${skipped}` : '', active?.title].filter(Boolean).join(' · ');
  return { total: nodes.length, active, text };
}

function LeaseStatus({ leases, branchKey }: { leases: Row[]; branchKey: string }) {
  const records = leases.filter(l => l.branch_key === branchKey);
  const borrowed = records.filter(l => l.state === 'active');
  const frozen = records.filter(l => l.state === 'quarantined');
  const stopping = records.filter(l => l.state === 'stopping');
  const describe = (group: Row[]) => group.map(l => `${l.server_id}#${l.die_id}`).join(' · ');
  return (
    <>
      {frozen.length > 0 && <span className="tuning-pill danger" title={describe(frozen)}>冻结 {frozen.length}卡</span>}
      {stopping.length > 0 && <span className="tuning-pill warn" title={describe(stopping)}>停机中 {stopping.length}卡</span>}
      {borrowed.length > 0 && <span className="tuning-pill overlay" title={describe(borrowed)}>借用 {borrowed.length}卡</span>}
      {!borrowed.length && !stopping.length && !frozen.length && (
        <span className="tuning-pill">{!records.length ? '未借卡' : records[0].state === 'preempted' ? '已被抢占' : '已释卡'}</span>
      )}
    </>
  );
}

/** Interactive Macro Workflow Logic Graph (DAG) inside Layer 2 Workbench:
 *  - Click any branch card -> compact SubtaskProgressModal (Summary + Subtask Skill Flow Graph)
 *  - Inline Harness dropdown on every node -> QuickHandoffModal (Codex <-> DSH <-> AGY)
 *  - Inline "修改" button on every node -> EditSubtaskModal (Skills / AGENTS.md / directory) */
function WorkflowLogicGraph({
  wf,
  branches,
  leases,
  goalEval,
  closeoutState,
  canManageWorkflow = true,
  editableBranchKeys,
  pendingDelegateBranchKeys,
  isReadOnlyGraph = false,
  onEditObjectivePool,
  onInspectBranch,
  onDelegateBranch,
  onEditBranch,
  onSwitchHarness,
  onOpenCloseout,
  onAddBranch,
}: {
  wf: Row;
  branches: Row[];
  leases: Row[];
  goalEval?: Row;
  closeoutState?: Row;
  canManageWorkflow?: boolean;
  editableBranchKeys?: string[];
  pendingDelegateBranchKeys?: string[];
  isReadOnlyGraph?: boolean;
  onEditObjectivePool?: () => void;
  onInspectBranch: (branch: Row) => void;
  onDelegateBranch?: (branch: Row) => void;
  onEditBranch: (branch: Row) => void;
  onSwitchHarness: (branch: Row, nextHarness: 'dsh' | 'codex' | 'agy') => void;
  onOpenCloseout?: () => void;
  onAddBranch?: () => void;
}) {
  const editableSet = new Set<string>(editableBranchKeys || []);
  const pendingSet = new Set<string>(pendingDelegateBranchKeys || []);
  const obj = wf.objective_json || {};
  const best = currentCandidate(wf);
  const cands: Row[] = Array.isArray(wf.candidate_resources_json) ? wf.candidate_resources_json : [];
  const poolSummary = buildCompactPoolSummary(cands, leases, String(wf.hardware_profile || ''));
  const master = branches.find(b => b.role === 'master');
  const workers = branches.filter(b => b.id !== master?.id);
  const topLevelWorkers = workers.filter(b => !b.parent_branch_key);
  const shardsByParent = new Map<string, Row[]>();
  for (const w of workers) {
    if (w.parent_branch_key) {
      const pk = String(w.parent_branch_key);
      if (!shardsByParent.has(pk)) shardsByParent.set(pk, []);
      shardsByParent.get(pk)!.push(w);
    }
  }
  const topKeys = new Set(topLevelWorkers.map(w => String(w.branch_key)));
  const orphanShards = workers.filter(w => w.parent_branch_key && !topKeys.has(String(w.parent_branch_key)));
  const runningCount = branches.filter(b => b.status === 'running').length;

  function renderBranchCard(b: Row, isMaster = false, isShardChild = false) {
    const h = ((b.harness || 'dsh').toLowerCase()) as 'dsh' | 'codex' | 'agy';
    const st = stepSummary(b);
    const hasQuarantine = b.status === 'quarantined' || Number(b.quarantined_leases_count) > 0;
    const selected = best.experiment_id && best.branch_key === b.branch_key;
    const hCount = Array.isArray(b.handoff_history_json) ? b.handoff_history_json.length : 0;
    const fullTitle = isMaster ? `主控 · ${b.branch_key}` : `${b.branch_key} · ${b.title}`;
    const childShards = !isMaster && !isShardChild ? (shardsByParent.get(String(b.branch_key)) || []) : [];
    const activeChildCount = childShards.filter(c => !['cancelled', 'completed'].includes(c.status)).length;
    const backupList: Row[] = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
    const acceptedBackups = backupList.filter(x => x?.status === 'accepted').length;
    const branchEditable = canManageWorkflow || editableSet.has(String(b.branch_key));
    const hasPendingInviteForMe = pendingSet.has(String(b.branch_key));
    const showDelegateBtn = !isMaster && Boolean(onDelegateBranch) && (canManageWorkflow || hasPendingInviteForMe);
    const ulRaw = b.runtime_context_json?.usage_limit_alert;
    const isUsageLimited = Boolean(
      ulRaw?.active === true
      && (!ulRaw.session_id || String(ulRaw.session_id) === String(b.session_id || ''))
      && (!ulRaw.harness || String(ulRaw.harness) === String(b.harness || ''))
      && (!ulRaw.target_agent_id || String(ulRaw.target_agent_id) === String(b.target_agent_id || wf.target_agent_id || '')),
    );
    const usageResetHint = isUsageLimited ? String(ulRaw?.reset_hint || '').trim() : '';

    return (
      <div
        key={b.id}
        role="button"
        tabIndex={0}
        className={`dag-node-card status-${hasQuarantine ? 'quarantined' : b.status}${isShardChild ? ' dag-shard-child' : ''}${isUsageLimited ? ' is-usage-limited' : ''}`}
        onClick={() => onInspectBranch(b)}
        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onInspectBranch(b); } }}
        data-testid={`dag-node-${wf.task_number}-${b.branch_key}`}
      >
        <div className="dag-node-top">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span className={`dag-dot ${hasQuarantine ? 'quarantined' : b.status}`} />
            <span className="dag-node-title" title={fullTitle}>{fullTitle}</span>
          </span>
          <div className="dag-node-controls" onClick={e => e.stopPropagation()}>
            {branchEditable ? (
              <select
                aria-label={`切换 ${b.branch_key} Harness`}
                className={`dag-harness-select h-${h}`}
                value={h}
                disabled={hasQuarantine}
                title={hasQuarantine ? '隔离分支须先点击节点完成「核对放卡」后才可切换 Harness' : undefined}
                data-testid={`node-harness-${b.branch_key}`}
                onChange={e => {
                  const nextH = e.target.value as 'dsh' | 'codex' | 'agy';
                  if (nextH !== h) onSwitchHarness(b, nextH);
                }}
              >
                <option value="dsh">DSH</option>
                <option value="codex">Codex</option>
                <option value="agy">AGY</option>
              </select>
            ) : (
              <span
                className={`tuning-pill dag-harness-static h-${h}`}
                data-testid={`node-harness-readonly-${b.branch_key}`}
                title="只读权限，不可切换该节点 Harness"
              >
                {h.toUpperCase()}
              </span>
            )}
            {showDelegateBtn && (
              <button
                type="button"
                className="dag-mini-btn"
                data-testid={`node-delegate-${b.branch_key}`}
                disabled={hasQuarantine || wf.status === 'completed' || (b.status === 'cancelled' && b.delegation_status !== 'accepted' && b.delegation_status !== 'pending_acceptance')}
                onClick={() => onDelegateBranch?.(b)}
                title={
                  wf.status === 'completed'
                    ? '工作流已结项，需先修改目标开启新一轮后再委派'
                    : hasQuarantine
                      ? '隔离分支须先核对放卡后再委派'
                      : b.status === 'cancelled'
                        ? '已取消分支请先点「修改」重新激活后再委派'
                        : b.delegation_status === 'accepted'
                          ? `同事 @${b.assignee_member_id} 协作中（点击直达同事 CodexWeb 或撤销授权）`
                          : b.delegation_status === 'pending_acceptance'
                            ? `待同事 @${b.delegation_json?.to_member_id} 接收并授权 CodexWeb`
                            : '委派或转让此子任务给同事（接入其 CodexWeb 实现 A2A）'
                }
              >
                {b.delegation_status === 'accepted' ? '🤝同事' : b.delegation_status === 'pending_acceptance' ? '📩待接' : '委派'}
              </button>
            )}
            {branchEditable && (
              <button
                type="button"
                className="dag-mini-btn"
                data-testid={`node-edit-${b.branch_key}`}
                onClick={() => onEditBranch(b)}
                title="修改子任务 Skills / AGENTS.md / 目录 / 委派同事"
              >
                修改
              </button>
            )}
          </div>
        </div>
        <div className="tuning-tags dag-state-tags">
          <span className={`tuning-pill ${hasQuarantine ? 'danger' : b.track === 'track_fast' ? 'fast' : b.track === 'track_formal' ? 'formal' : ''}`}>
            {branchStatus(b)}
          </span>
          {isUsageLimited && (
            <span
              className="tuning-pill danger"
              data-testid={`node-usage-limited-${b.branch_key}`}
              title={`账号额度耗尽：${String(ulRaw?.error || 'usage_limited')}（请点击「修改」切换执行实例或切 Harness）`}
            >
              💳 额度耗尽{usageResetHint ? ` · ${usageResetHint}` : ''}
            </span>
          )}
          {formatModelEffortBadge(b) && (
            <span className="tuning-pill mono" data-testid={`node-model-${b.branch_key}`} title={`执行模型: ${b.llm_model || '默认'} | 思考强度: ${b.reasoning_effort || '默认'}`}>
              🧠 {formatModelEffortBadge(b)}
            </span>
          )}
          <ExperimentStatus branch={b} wf={wf} />
          {st.total > 0 && (
            <span className={`tuning-pill dag-projected-progress ${st.active ? 'formal' : ''}`} title={st.text}>
              {st.text}
            </span>
          )}
          {(!isMaster || leases.some(l => l.branch_key === b.branch_key)) && <LeaseStatus leases={leases} branchKey={b.branch_key} />}
          {selected && <span className="tuning-pill formal" title={best.run_label}>{wf.status === 'completed' ? '已采纳' : wf.status === 'waiting_review' ? '送审候选' : '当前候选'}</span>}
          {b.delegation_status === 'accepted' && b.assignee_member_id && (
            <span className="tuning-pill overlay" data-testid={`node-delegated-${b.branch_key}`} title={`同事 ${b.assignee_member_name || b.assignee_member_id} 接手 (${b.target_agent_name || '已授权 CodexWeb'})`}>
              🤝 @{b.assignee_member_id}
            </span>
          )}
          {b.target_agent_id && String(b.target_agent_id) !== String(wf.target_agent_id || '') && b.target_agent_name && (
            <span
              className={`tuning-pill ${b.target_agent_kind === 'external' ? 'ext' : 'overlay'}`}
              data-testid={`node-agent-${b.branch_key}`}
              title={`该子任务运行在独立 CodexWeb 实例「${b.target_agent_name}」`}
            >
              🖥️ {b.target_agent_name}
            </span>
          )}
          {b.delegation_status === 'pending_acceptance' && b.delegation_json?.to_member_id && (
            <span className="tuning-pill warn" data-testid={`node-delegation-pending-${b.branch_key}`}>
              📩 待 @{b.delegation_json.to_member_id} 接收
            </span>
          )}
          {isShardChild && b.parent_branch_key && (
            <span className="tuning-pill formal" data-testid={`node-shard-parent-${b.branch_key}`}>
              ↳ 分裂自 {b.parent_branch_key}
            </span>
          )}
          {b.scope_contract && (
            <span
              className="tuning-pill"
              style={{ maxWidth: 168, overflow: 'hidden', textOverflow: 'ellipsis' }}
              title={`独占范围：${b.scope_contract}${b.termination_criteria ? `\n终止条件：${b.termination_criteria}` : ''}`}
            >
              🧭 {String(b.scope_contract).slice(0, 26)}{String(b.scope_contract).length > 26 ? '…' : ''}
            </span>
          )}
          {!isMaster && !isShardChild && b.allow_split && (
            <span
              className={`tuning-pill ${activeChildCount > 0 ? 'formal' : ''}`}
              data-testid={`node-split-quota-${b.branch_key}`}
              title={`主控可自主动态分裂该子任务：当前活跃分片 ${activeChildCount} / 上限 ${b.max_splits || 2}`}
            >
              ⚡ 分裂 {activeChildCount}/{b.max_splits || 2}
            </span>
          )}
          {!isMaster && !isShardChild && backupList.length > 0 && (
            <span
              className={`tuning-pill ${acceptedBackups > 0 ? 'overlay' : 'warn'}`}
              data-testid={`node-backup-pool-${b.branch_key}`}
              title={`备选并行委派池：已就位 ${acceptedBackups}/${backupList.length}（${backupList.map(x => `@${x.member_id}:${x.status}`).join(', ')}）`}
            >
              👥 备选池 {acceptedBackups}/{backupList.length}
            </span>
          )}
          {isMaster && <span className="tuning-pill">{fmtTokens(b.tokens_used)} tok</span>}
          {(() => {
            const ctxUsed = Number(b.runtime_context_json?.token_breakdown?.context_used || 0);
            const ctxWin = Number(b.runtime_context_json?.token_breakdown?.context_window || 0);
            const threshold = Number(wf.cost_guard?.context_rotate_threshold ?? 450000);
            const rotPending = Boolean(b.runtime_context_json?.pending_context_rotation);
            const rotCnt = Number(b.runtime_context_json?.context_rotations_count || 0);
            const bloated = threshold > 0 && ctxUsed >= threshold;
            return (
              <>
                {ctxUsed > 0 && (
                  <span
                    className={`tuning-pill mono ${rotPending || bloated ? 'warn' : ''}`}
                    data-testid={`node-ctx-${b.branch_key}`}
                    title={`当前单会话上下文窗口：${fmtTokens(ctxUsed)}${ctxWin > 0 ? ` / ${fmtTokens(ctxWin)}` : ''}（自动原地压缩 /compact 阈值 ${threshold > 0 ? fmtTokens(threshold) : '关闭'}）${rotPending ? '\n已预约本轮结束后在原会话原地执行 /compact 压缩' : ''}`}
                  >
                    {rotPending ? '🗜️待压缩 ' : ''}ctx {fmtTokens(ctxUsed)}{ctxWin > 0 ? `/${fmtTokens(ctxWin)}` : ''}
                  </span>
                )}
                {rotCnt > 0 && (
                  <span className="tuning-pill overlay" title={`已完成 ${rotCnt} 次原会话原生 /compact 压缩（不新增临时会话）`}>压缩 ×{rotCnt}</span>
                )}
              </>
            );
          })()}
          {!isShardChild && !b.parent_branch_key && (() => {
            const sq = b.runtime_context_json?.subscription_quota;
            if (!sq || typeof sq !== 'object') return null;
            if (String(sq.harness || '').toLowerCase() !== String(b.harness || '').toLowerCase()) return null;
            const effAgentId = String(b.target_agent_id || wf.target_agent_id || '');
            if (sq.target_agent_id && effAgentId && String(sq.target_agent_id) !== effAgentId) return null;
            const wins: Array<{ label?: string; remaining_percent?: number; used_percent?: number; reset_at?: string | null }> = Array.isArray(sq.windows) ? sq.windows : [];
            if (!wins.length && !sq.unlimited) return null;
            const sev = sq.severity === 'danger' ? 'danger' : sq.severity === 'warn' ? 'warn' : 'quota-ok';
            const icon = sev === 'quota-ok' ? '🔋' : '🪫';
            let pillText = '';
            if (sq.unlimited && !wins.length) {
              pillText = `${icon} 订阅 无限`;
            } else if (wins.length >= 2) {
              pillText = `${icon} 订阅余 ${wins.slice(0, 2).map(w => `${w.label || ''} ${Math.round(Number(w.remaining_percent ?? 0))}%`.trim()).join(' · ')}`;
            } else {
              const w0 = wins[0];
              pillText = `${icon} 订阅余 ${Math.round(Number(w0.remaining_percent ?? sq.remaining_percent ?? 0))}%${w0.label ? ` (${w0.label})` : ''}`;
            }
            const tipLines = [
              `${String(sq.harness || '').toUpperCase()} 订阅剩余用量${sq.plan_type ? `（${sq.plan_type}）` : sq.group_name ? `（${sq.group_name}）` : ''}`,
              ...wins.map(w => {
                const resetStr = w.reset_at ? ` · 重置 ${chineseDate(w.reset_at)}` : '';
                return `- ${w.label || '窗口'}：剩余 ${Math.round(Number(w.remaining_percent ?? 0))}%（已用 ${Math.round(Number(w.used_percent ?? 0))}%）${resetStr}`;
              }),
              ...(sq.credits_remaining != null ? [`- 额外积分余额：${sq.credits_remaining}`] : []),
              ...(sq.updated_at ? [`最近同步：${chineseDate(sq.updated_at)}`] : []),
              '额度偏低时可点击「修改」或执行器下拉框提前切流/换实例',
            ];
            return (
              <span
                className={`tuning-pill mono ${sev}`}
                data-testid={`node-sub-quota-${b.branch_key}`}
                title={tipLines.join('\n')}
              >
                {pillText}
              </span>
            );
          })()}
          {!isShardChild && !b.parent_branch_key && (() => {
            const qfs: Row[] = Array.isArray(b.runtime_context_json?.quota_fallbacks) ? b.runtime_context_json.quota_fallbacks : [];
            const readyQfs = qfs.filter(q => q?.status === 'ready');
            const pendingQfs = qfs.filter(q => q?.status === 'pending_acceptance');
            const foHist: Row[] = Array.isArray(b.runtime_context_json?.quota_failover_history) ? b.runtime_context_json.quota_failover_history : [];
            if (!qfs.length && !foHist.length) return null;
            const tip = [
              `额度耗尽自动备选（已就绪 ${readyQfs.length}/${qfs.length}）`,
              ...qfs.map((q, i) => `#${i + 1} [${q.status === 'ready' ? '就绪' : q.status === 'pending_acceptance' ? '待同事确认' : '已谢绝'}] ${q.source === 'colleague' ? `@${q.member_id}·` : ''}${q.agent_name || '待选实例'} · ${String(q.harness || '').toUpperCase()}${q.llm_model ? ` · ${q.llm_model}` : ''}${q.reasoning_effort ? ` (${q.reasoning_effort})` : ''}`),
              ...(foHist.length ? [`已自动容灾切换 ${foHist.length} 次（最近：${chineseDate(foHist[foHist.length - 1]?.at)}）`] : []),
            ].join('\n');
            return (
              <>
                {qfs.length > 0 && (
                  <span
                    className={`tuning-pill ${readyQfs.length > 0 ? 'formal' : 'warn'}`}
                    data-testid={`node-quota-fallbacks-${b.branch_key}`}
                    title={tip}
                  >
                    🛡️ 备选 {readyQfs.length}{pendingQfs.length > 0 ? `(+${pendingQfs.length}待确认)` : ''}
                  </span>
                )}
                {foHist.length > 0 && (
                  <span
                    className="tuning-pill overlay"
                    data-testid={`node-quota-failover-count-${b.branch_key}`}
                    title={tip}
                  >
                    🔄 容灾 ×{foHist.length}
                  </span>
                )}
              </>
            );
          })()}
          {hCount > 0 && <span className="tuning-pill warn">切流 ×{hCount}</span>}
        </div>
        {(() => {
          const extJob = b.runtime_context_json?.external_job && typeof b.runtime_context_json.external_job === 'object' && b.runtime_context_json.external_job.job_id
            ? b.runtime_context_json.external_job
            : null;
          const extAtMs = extJob ? Date.parse(String(extJob.heartbeat_at || extJob.updated_at || '')) || 0 : 0;
          const sumAtMs = b.runtime_context_json?.summary_meta?.at ? (Date.parse(String(b.runtime_context_json.summary_meta.at)) || 0) : 0;
          const extActive = Boolean(extJob && ['started', 'starting', 'heartbeat', 'running', 'queued', 'stopping', 'stale'].includes(String(extJob.status || '')));
          const preferExtSub = Boolean(extJob && extJob.summary && (extActive || (extAtMs > 0 && extAtMs >= sumAtMs)));
          const cardSubText = preferExtSub
            ? `[外部作业·${extJob.phase || JOB_LABELS[extJob.status] || extJob.status}] ${extJob.summary}`
            : (b.last_summary || '点击查看进展摘要与 Skill 流程图');
          return <div className="dag-node-sub" title={cardSubText}>{cardSubText}</div>;
        })()}
      </div>
    );
  }

  return (
    <div>
      <div className="dag-workflow-head">
        <div>
          <div className="tuning-tags" style={{ marginBottom: 4 }}>
            <span className="tuning-pill formal">AM·TASK-{wf.task_number}</span>
            {wf.status === 'running' && wf.liveness?.state === 'stalled_no_workers' ? (
              <span className="tuning-pill danger" data-testid="wf-liveness-pill">⚠️ 无活跃分支·已停摆</span>
            ) : wf.status === 'running' && wf.liveness?.state === 'idle_no_sessions' ? (
              <span className="tuning-pill warn" data-testid="wf-liveness-pill">⏸️ 全员待命·0 会话运行</span>
            ) : (
              <Badge value={wf.status === 'completed' ? 'accepted' : wf.status === 'waiting_review' ? 'in_review' : wf.status === 'paused' ? 'blocked' : 'in_progress'} />
            )}
            <span className={`tuning-pill ${wf.target_agent_kind === 'external' ? 'ext' : ''}`}>
              {wf.target_agent_kind === 'external' ? '外部' : '托管'} CodexWeb · {wf.target_agent_name || '默认'}
            </span>
            <span className="tuning-pill" data-testid="workflow-stage">
              {STAGE_LABELS[wf.stage] || wf.stage}{runningCount > 0 ? ` · ${runningCount} 个会话执行中` : ''}
            </span>
          </div>
          <small className="muted">
            {isReadOnlyGraph
              ? '只读查看模式：可点击节点查阅进展与 Skill 流程图，不可操作流程图节点或恢复/暂停任务；请使用下方「独立监管与对抗」发送监管消息。'
              : '点击节点查看 Skill 步骤和证据。完成数按节点统计，会话与实验分别跟踪。'}
          </small>
        </div>
        <div className="row-actions">
          {onAddBranch && (
            <button type="button" className="button" onClick={onAddBranch}>
              <Icon name="plus" /> 新增子任务
            </button>
          )}
          <Link to={`/tasks/${wf.task_id}`} className="button">TASK-{wf.task_number}</Link>
        </div>
      </div>

      <div className="dag-canvas" role="group" aria-label={`TASK-${wf.task_number} 调优逻辑图`}>
        {/* Col 1: Objective & Shared Pool (Clickable -> Edit Objective & Candidate Pool Modal; Compact Summary Only) */}
        <div className="dag-col">
          <div className="dag-col-label">1. 目标与候选算力池</div>
          <div
            className={`dag-node dag-node-objective${onEditObjectivePool ? ' is-clickable' : ''}`}
            data-testid="dag-node-objective"
            role={onEditObjectivePool ? 'button' : undefined}
            tabIndex={onEditObjectivePool ? 0 : undefined}
            title={poolSummary.tooltip}
            onClick={() => onEditObjectivePool?.()}
            onKeyDown={e => {
              if (onEditObjectivePool && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onEditObjectivePool();
              }
            }}
          >
            {(() => {
              const hasNumeric = obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null;
              const goalTxt = String(obj.goal_prompt || '').trim();
              return (
                <>
                  <div className="dag-node-top">
                    <span className="dag-node-title">{hasNumeric ? `性能目标 (v${wf.objective_version})` : `任务目标 (v${wf.objective_version})`}</span>
                    {onEditObjectivePool && (
                      <button
                        type="button"
                        className="dag-mini-btn"
                        data-testid="dag-node-objective-edit-btn"
                        onClick={e => { e.stopPropagation(); onEditObjectivePool(); }}
                      >
                        修改
                      </button>
                    )}
                  </div>
                  {goalTxt && (
                    <div className="dag-node-sub" title={goalTxt} style={{ WebkitLineClamp: hasNumeric ? 2 : 3 }}>
                      {goalTxt}
                    </div>
                  )}
                  {hasNumeric ? (
                    <div className="dag-node-sub">
                      TTFT ≤ {fmtNum(obj.ttft_ms, 'ms')} · TPOT ≤ {fmtNum(obj.tpot_ms, 'ms')} · TPS ≥ {fmtNum(obj.throughput_tps)}
                    </div>
                  ) : !goalTxt ? (
                    <div className="dag-node-sub">{obj.accuracy_gate || '按任务目标核验'}</div>
                  ) : null}
                </>
              );
            })()}
            <div className="dag-pool-compact-summary" data-testid="objective-pool-summary">
              <div className="dag-pool-compact-line">
                <span className="tuning-pill formal">🖥 {poolSummary.headline}</span>
                {poolSummary.chipsText && <span className="tuning-pill">{poolSummary.chipsText}</span>}
                {poolSummary.totalCards > 0 && <span className="tuning-pill mono">{poolSummary.totalCards} 卡</span>}
                {poolSummary.activeLeased > 0 && <span className="tuning-pill fast">已借用 {poolSummary.activeLeased} 卡</span>}
                {Array.isArray(obj.goal_attachments) && obj.goal_attachments.length > 0 && (
                  <span
                    className="tuning-pill overlay"
                    data-testid="dag-objective-attachments-pill"
                    title={`交接附件：${obj.goal_attachments.map((a: Row) => a.filename).join('、')}`}
                  >
                    📎 {obj.goal_attachments.length} 份交接附件
                  </span>
                )}
              </div>
              {onEditObjectivePool && (
                <div className="dag-pool-compact-hint">点击修改目标、查看/补充交接附件或调整候选算力池</div>
              )}
            </div>
          </div>
        </div>

        <div className="dag-connector" aria-hidden="true">→</div>

        {/* Col 2: Master Coordinator Node */}
        <div className="dag-col">
          <div className="dag-col-label">2. 主控编排节点</div>
          {master ? renderBranchCard(master, true) : <span className="muted">未配置主控</span>}
        </div>

        <div className="dag-connector" aria-hidden="true">⇢</div>

        {/* Col 3: Parallel Execution Child Branches (Parent + Nested Split Shards) */}
        <div className="dag-col">
          <div className="dag-col-label">
            <span>3. 并行子任务节点</span>
          </div>
          {workers.length === 0 ? (
            <div className="dag-node status-queued"><span className="dag-node-sub">无独立子分支</span></div>
          ) : (
            <>
              {topLevelWorkers.map(parent => {
                const kids = shardsByParent.get(String(parent.branch_key)) || [];
                if (kids.length === 0) return renderBranchCard(parent, false, false);
                return (
                  <div key={`grp-${parent.id}`} className="dag-shard-group" data-testid={`dag-shard-group-${parent.branch_key}`}>
                    {renderBranchCard(parent, false, false)}
                    <div className="dag-shard-children">
                      {kids.map(ch => renderBranchCard(ch, false, true))}
                    </div>
                  </div>
                );
              })}
              {orphanShards.map(ch => renderBranchCard(ch, false, true))}
            </>
          )}
        </div>

        <div className="dag-connector" aria-hidden="true">→</div>

        {/* Col 4: Post-Achievement Closeout -> Independent Review Closure */}
        <div className="dag-col">
          <div className="dag-col-label">4. 交付收尾与闭环</div>
          {(() => {
            const coSt = String(closeoutState?.status || 'not_started');
            const coSteps = Number(closeoutState?.completed_steps || 0);
            const coRounds = Number(closeoutState?.rounds_count || 0);
            const coWaived = Boolean(closeoutState?.waived);
            const goalMet = Boolean(goalEval?.met);
            const coCardStatus = closeoutState?.oversight_hold ? 'waiting_answer' : coSt === 'completed' || coSt === 'legacy_completed'
              ? 'completed'
              : coSt === 'in_progress'
                ? 'running'
                : coSt === 'invalidated' || (goalMet && !coWaived)
                  ? 'waiting_answer'
                  : 'queued';
            const coTitle = coSt === 'completed'
              ? (closeoutState?.oversight_hold ? '材料已齐 · 收尾待复核' : '交付收尾已完成')
              : coSt === 'legacy_completed'
                ? '历史已结项'
                : coWaived
                  ? '收尾已人工豁免'
                  : coSt === 'in_progress'
                    ? `交付收尾中 (${coSteps}/3)`
                    : coSt === 'invalidated'
                      ? '收尾已失效 · 需重做'
                      : goalMet
                        ? '待交付收尾（已达标）'
                        : '交付收尾（达标后）';
            const coSub = coSt === 'completed'
              ? `填报包完整 · 独立复现 · 稳态 ${coRounds} 轮`
              : coSt === 'legacy_completed'
                ? '收尾流程上线前已完成签收'
                : coWaived
                  ? '本次人工豁免已覆盖收尾流程'
                  : coSt === 'invalidated'
                    ? String(closeoutState?.stale_reason || '目标或最优候选已变更')
                    : coSt === 'in_progress'
                      ? `收尾进度 ${coSteps}/3 项${closeoutState?.missing?.length ? `（待补 ${closeoutState.missing.length} 项）` : ''}`
                      : goalMet
                        ? '点击准备复现包并跑 1–2 轮稳态复测'
                        : '达标后核查复现包并复测 1–2 轮';
            return onOpenCloseout ? (
              <button
                type="button"
                className={`dag-node status-${coCardStatus}`}
                data-testid="dag-closeout-node"
                onClick={() => onOpenCloseout()}
                title="点击查看或执行交付收尾（复现包完整性核查 + 独立复现 + 1–2 轮收益稳定性）"
              >
                <div className="dag-node-top">
                  <span className="dag-node-title">{coTitle}</span>
                  <span className={`dag-dot ${coCardStatus === 'queued' ? '' : coCardStatus}`} />
                </div>
                <div className="dag-node-sub">{coSub}</div>
              </button>
            ) : (
              <div
                className={`dag-node status-${coCardStatus}`}
                style={{ cursor: 'default' }}
                data-testid="dag-closeout-node"
                title="仅管理员或任务创建人可操作交付收尾"
              >
                <div className="dag-node-top">
                  <span className="dag-node-title">{coTitle}</span>
                  <span className={`dag-dot ${coCardStatus === 'queued' ? '' : coCardStatus}`} />
                </div>
                <div className="dag-node-sub">{coSub}</div>
              </div>
            );
          })()}
          <div className="dag-v-connector" aria-hidden="true">↓</div>
          <div className={`dag-node status-${wf.status === 'completed' ? 'completed' : wf.status === 'waiting_review' ? 'waiting_answer' : 'queued'}`} style={{ cursor: 'default' }} data-testid="dag-review-node">
            <div className="dag-node-top">
              <span className="dag-node-title">
                {wf.status === 'completed'
                  ? '独立验收已签收'
                  : wf.status === 'waiting_review'
                    ? '待独立审核签收'
                    : wf.status === 'paused'
                      ? '暂停中'
                      : closeoutState?.status === 'completed'
                        ? (closeoutState.oversight_hold ? '尚未送审 · 收尾待复核' : '收尾完成 · 待送审')
                        : '尚未送审'}
              </span>
              <span className={`dag-dot ${wf.status === 'completed' ? 'completed' : wf.status === 'waiting_review' ? 'waiting_answer' : ''}`} />
            </div>
            <div className="dag-node-sub dag-acceptance">
              {obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null || best.ttft_ms != null || best.tpot_ms != null || best.throughput_tps != null
                ? `${wf.status === 'completed' ? '签收快照' : wf.status === 'waiting_review' ? '送审快照' : '当前候选'} · ${best.run_label || '暂无'} · TTFT ${fmtNum(best.ttft_ms, 'ms')} · TPOT ${fmtNum(best.tpot_ms, 'ms')} · TPS ${fmtNum(best.throughput_tps)}`
                : `${wf.status === 'completed' ? '签收快照' : wf.status === 'waiting_review' ? '送审快照' : '当前交付'} · ${best.run_label || '暂无'} · 核验 ${best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未过' : '待核验'}`}
            </div>
            {wf.delivery_review_json?.decision === 'accepted' && wf.delivery_review_json?.reviewed_by && (
              <span className="tuning-pill overlay">审核人：{wf.delivery_review_json.reviewed_by}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

type DraftBranch = {
  enabled: boolean;
  branch_key: string;
  title: string;
  role: 'master' | 'framework' | 'operator' | 'verifier';
  track: 'lead' | 'track_fast' | 'track_formal' | 'standalone_op';
  harness: 'dsh' | 'codex' | 'agy';
  target_agent_id: string;
  llm_provider: string;
  llm_model: string;
  reasoning_effort: string;
  project_path: string;
  skills: string[];
  agents_preset_mode: 'overlay' | 'project_write';
  agents_preset_text: string;
  design_ready: boolean;
  delegate_to_member_id: string;
  delegation_mode: 'assign' | 'transfer';
  delegation_note: string;
  allow_split: boolean;
  max_splits: number;
  backup_delegates: BackupDelegateDraft[];
  template_name?: string;
};

/** Helper to load live models/projects/skills for a subtask bound to a non-default CodexWeb instance. */
function WizardSubtaskModelProjectFields({
  branch,
  leadAgentId,
  leadCatalog,
  customTemplates,
  busy,
  onUpdate,
}: {
  branch: DraftBranch;
  leadAgentId: string;
  leadCatalog: Row | undefined;
  customTemplates: TaskTemplate[];
  busy: boolean;
  onUpdate: (patch: Partial<DraftBranch>) => void;
}) {
  const ownAgentId = !branch.delegate_to_member_id && branch.target_agent_id && branch.target_agent_id !== leadAgentId
    ? branch.target_agent_id
    : '';
  const ownCatQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(ownAgentId)}`,
    Boolean(ownAgentId),
    0,
  );
  const effCatalog = ownAgentId ? ownCatQ.data : leadCatalog;
  const effProjects: Row[] = effCatalog?.projects || [];
  const effModels: ModelsByHarness = effCatalog?.models_by_harness || {};

  return (
    <>
      <div className="tuning-form-grid">
        <Field label={branch.role === 'master' ? '主控名称' : '子任务名称'}>
          <input value={branch.title} onChange={e => onUpdate({ title: e.target.value })} />
        </Field>
        <Field label="CodexWeb 大类 Project（AM- 复用 · 自动建任务号+任务名子目录）">
          {effProjects.length > 0 ? (
            <select value={branch.project_path} onChange={e => onUpdate({ project_path: e.target.value })}>
              {!effProjects.some(p => p.path === 'projects/AM-推理框架调优') && (
                <option value="projects/AM-推理框架调优">✨ AM-推理框架调优（自动建/复用 · projects/AM-推理框架调优）</option>
              )}
              {!effProjects.some(p => p.path === 'projects/AM-算子调优') && (
                <option value="projects/AM-算子调优">✨ AM-算子调优（自动建/复用 · projects/AM-算子调优）</option>
              )}
              {customTemplates.filter(ct => !effProjects.some(p => p.path === ct.project_path)).map(ct => (
                <option value={ct.project_path} key={ct.id}>✨ {ct.am_project_name}（自定义模板 · {ct.project_path}）</option>
              ))}
              {effProjects.map(p => <option value={p.path} key={p.id}>{p.name} ({p.path})</option>)}
              {!effProjects.some(p => p.path === branch.project_path)
                && branch.project_path !== 'projects/AM-推理框架调优'
                && branch.project_path !== 'projects/AM-算子调优'
                && !customTemplates.some(ct => ct.project_path === branch.project_path) && (
                  <option value={branch.project_path}>{branch.project_path}</option>
              )}
            </select>
          ) : (
            <input value={branch.project_path} onChange={e => onUpdate({ project_path: e.target.value })} />
          )}
        </Field>
      </div>
      <HarnessModelEffortPicker
        harness={branch.harness}
        modelsByHarness={effModels}
        model={branch.llm_model}
        effort={branch.reasoning_effort}
        loading={Boolean(ownAgentId && ownCatQ.isLoading)}
        disabled={busy}
        testIdPrefix={`wizard-model-${branch.branch_key}`}
        onChange={next => onUpdate(next)}
      />
    </>
  );
}

const AM_CATEGORY_DEFAULT_AGENTS: Record<string, string> = {
  'projects/AM-推理框架调优': [
    '# AM-推理框架调优（AgentMesh 托管大类项目）',
    '',
    '- 由 AgentMesh 自动创建与复用，与用户自建 Project 通过 `AM-` 前缀明确隔离。',
    '- 适用范围：主控协调（`lead`）与推理框架调优（`fw-*`），自动挂载并复用推理框架调优 Skills。',
    '- 每个任务自动在本项目下建立 `TASK-<编号>-<任务名>` 独立子目录存放各自会话与实验记录。',
    '- 遵循目标导向执行、同口径实测对照与「监管先主控裁决防互踩」铁律。',
  ].join('\n'),
  'projects/AM-算子调优': [
    '# AM-算子调优（AgentMesh 托管大类项目）',
    '',
    '- 由 AgentMesh 自动创建与复用，与用户自建 Project 通过 `AM-` 前缀明确隔离。',
    '- 适用范围：算子快速探索（Track-Fast）、算子融合正式集成（Track-Formal）与独立算子开发，自动复用算子调优 Skills。',
    '- 每个任务自动在本项目下建立 `TASK-<编号>-<任务名>` 独立子目录存放各自会话与实验产物。',
    '- 严格执行动态 Shape 泛化、精度优先与正式入线前 `DESIGN_READY` 门禁。',
  ].join('\n'),
};

const FALLBACK_BUILTIN_TEMPLATES: TaskTemplate[] = [
  {
    id: 'preset-inference-tuning',
    name: '模型联合推理调优',
    branch_key_prefix: 'fw',
    default_branch_key: 'fw-main',
    am_project_name: 'AM-推理框架调优',
    project_path: 'projects/AM-推理框架调优',
    description: '登录目标机器自动探测硬件拓扑、权重与推理框架栈，开展端到端联合调优与复现交付。',
    default_role: 'framework',
    default_track: 'track_formal',
    default_harness: 'dsh',
    design_ready: true,
    skills: ['agent-led-inference-tuner', 'inference-request-trace', 'inference-reproduction', 'megakernel-integration'],
    agents_md_text: AM_CATEGORY_DEFAULT_AGENTS['projects/AM-推理框架调优'],
    is_builtin: true,
    requires_skill_import: false,
    requires_skill_import_by_default: false,
  },
  {
    id: 'preset-operator-discovery',
    name: '算子发现与快速探索',
    branch_key_prefix: 'op-fast',
    default_branch_key: 'op-fast-1',
    am_project_name: 'AM-算子调优',
    project_path: 'projects/AM-算子调优',
    description: '针对瓶颈热点算子与融合边界开展单卡沙箱原型探索、数学等价重写与最小 Golden / micro-bench 快速验证。',
    default_role: 'operator',
    default_track: 'track_fast',
    default_harness: 'dsh',
    design_ready: true,
    skills: [],
    agents_md_text: AM_CATEGORY_DEFAULT_AGENTS['projects/AM-算子调优'],
    is_builtin: true,
    requires_skill_import: true,
    requires_skill_import_by_default: true,
  },
  {
    id: 'preset-operator-fusion',
    name: '算子融合正式执行',
    branch_key_prefix: 'op-formal',
    default_branch_key: 'op-formal-1',
    am_project_name: 'AM-算子调优',
    project_path: 'projects/AM-算子调优',
    description: '基于动态 Shape 契约与 DESIGN_READY 门禁完成融合算子 / MegaKernel 正式实现与验收。',
    default_role: 'operator',
    default_track: 'track_formal',
    default_harness: 'dsh',
    design_ready: false,
    skills: [],
    agents_md_text: AM_CATEGORY_DEFAULT_AGENTS['projects/AM-算子调优'],
    is_builtin: true,
    requires_skill_import: true,
    requires_skill_import_by_default: true,
  },
];

function defaultMasterOnlyBranches(): DraftBranch[] {
  return [
    {
      enabled: true,
      branch_key: 'lead',
      title: '主控协调与任务规划',
      role: 'master',
      track: 'lead',
      harness: 'dsh',
      target_agent_id: '',
      llm_provider: '',
      llm_model: '',
      reasoning_effort: '',
      project_path: 'projects/AM-推理框架调优',
      skills: ['long-context-orchestrator', 'inference-kb', 'inference-reproduction'],
      agents_preset_mode: 'overlay',
      agents_preset_text: '',
      design_ready: true,
      delegate_to_member_id: '',
      delegation_mode: 'assign',
      delegation_note: '',
      allow_split: false,
      max_splits: 1,
      backup_delegates: [],
    },
  ];
}

function allocateBranchKeyFromTemplate(tpl: TaskTemplate, existingKeys: string[]): string {
  const used = new Set(existingKeys);
  if (tpl.default_branch_key && !used.has(tpl.default_branch_key)) return tpl.default_branch_key;
  const prefix = String(tpl.branch_key_prefix || 'mod').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'mod';
  let idx = 1;
  while (used.has(`${prefix}-${idx}`)) idx++;
  return `${prefix}-${idx}`;
}

function LaunchWorkflowWizard({
  me,
  resources,
  pool,
  members = [],
  onClose,
}: {
  me: Identity;
  resources: Row[];
  pool: Row[];
  members?: Row[];
  onClose: () => void;
}) {
  const cache = useQueryClient();
  const colleagues = members.filter(m => String(m.id) !== me.member.id);
  const [overseerMemberId, setOverseerMemberId] = useState<string>('');
  const [overseerScope, setOverseerScope] = useState<string>('workflow');
  const [overseerNote, setOverseerNote] = useState<string>('');
  const instancesQ = useData('/tuning/codexweb/instances', true);
  const instances: Row[] = instancesQ.data?.instances || [];
  const [targetAgentId, setTargetAgentId] = useState<string>('');
  useEffect(() => {
    if (!instances.length) return;
    if (!targetAgentId || !instances.some(i => String(i.id) === targetAgentId)) {
      const firstReady = instances.find(i => i.state === 'ready') || instances[0];
      if (firstReady?.id) setTargetAgentId(String(firstReady.id));
    }
  }, [instances, targetAgentId]);
  const catalogQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(targetAgentId)}`,
    Boolean(targetAgentId),
    5000,
  );
  const templatesQ = useData('/tuning/templates', true, 10000);
  const catalog = catalogQ.data;
  const cwProjects: Row[] = catalog?.projects || [];
  const cwSkills: Row[] = catalog?.skills || [];
  const harnesses = catalog?.harnesses || {};
  const modelsByHarness: ModelsByHarness = catalog?.models_by_harness || {};
  const templates: TaskTemplate[] = Array.isArray(templatesQ.data?.templates) && templatesQ.data.templates.length
    ? templatesQ.data.templates
    : FALLBACK_BUILTIN_TEMPLATES;
  const builtinTemplates = templates.filter(t => t.is_builtin);
  const customTemplates = templates.filter(t => !t.is_builtin);

  const writableProjects = (me.projects || []).filter(p => !p.personal);
  const defaultProject = (
    writableProjects.find(p => String(p.name || '').includes('推理框架')) ||
    writableProjects[0] ||
    me.projects?.[0]
  )?.id || '';

  const [selectedResources, setSelectedResources] = useState<string[]>(() => resources.map(r => String(r.node)));
  const [reserveOnLaunch, setReserveOnLaunch] = useState<boolean>(false);
  const [drafts, setDrafts] = useState<DraftBranch[]>(defaultMasterOnlyBranches);
  const [wizardTitle, setWizardTitle] = useState<string>('');
  const [wizardMode, setWizardMode] = useState<'free_collab' | 'dual_audit'>('free_collab');
  const [goalAttachments, setGoalAttachments] = useState<GoalAttachmentItem[]>([]);
  const [attUploading, setAttUploading] = useState<boolean>(false);
  const [dualDevHarness, setDualDevHarness] = useState<'agy' | 'codex' | 'dsh'>('agy');
  const [dualDevProvider, setDualDevProvider] = useState<string>('');
  const [dualDevModel, setDualDevModel] = useState<string>('');
  const [dualDevEffort, setDualDevEffort] = useState<string>('');
  const [dualDevProject, setDualDevProject] = useState<string>('projects/AM-双核开发');
  const [dualAuditMode, setDualAuditMode] = useState<'colleague' | 'self'>('colleague');
  const [dualAuditMemberId, setDualAuditMemberId] = useState<string>('');
  const [dualAuditNote, setDualAuditNote] = useState<string>('');
  const [dualAuditAgentId, setDualAuditAgentId] = useState<string>('');
  const [dualAuditHarness, setDualAuditHarness] = useState<'agy' | 'codex' | 'dsh'>('codex');
  const [dualAuditProvider, setDualAuditProvider] = useState<string>('');
  const [dualAuditModel, setDualAuditModel] = useState<string>('');
  const [dualAuditEffort, setDualAuditEffort] = useState<string>('');
  const [dualAuditProject, setDualAuditProject] = useState<string>('projects/AM-独立监管审计');
  const [dualDevGoalMode, setDualDevGoalMode] = useState<boolean>(true);
  const [dualAuditPrompt, setDualAuditPrompt] = useState<string>(DEFAULT_DUAL_AUDIT_PROMPT);
  const [dualFixPrompt, setDualFixPrompt] = useState<string>(DEFAULT_DUAL_FIX_PROMPT);
  const [dualPassMarker, setDualPassMarker] = useState<string>('[AUDIT_PASS]');
  const [dualBlockedMarker, setDualBlockedMarker] = useState<string>('[AUDIT_BLOCKED]');
  const [dualAdvancedOpen, setDualAdvancedOpen] = useState<boolean>(false);
  const [dualBindPool, setDualBindPool] = useState<boolean>(false);
  const dualAuditCatalogQ = useData(
    `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(dualAuditAgentId || targetAgentId)}&models_only=1`,
    Boolean(wizardMode === 'dual_audit' && dualAuditMode === 'self' && (dualAuditAgentId || targetAgentId)),
    0,
  );
  const dualAuditModels: ModelsByHarness = (dualAuditAgentId && dualAuditAgentId !== targetAgentId)
    ? (dualAuditCatalogQ.data?.models_by_harness || {})
    : modelsByHarness;
  const [rulesEditorOpen, setRulesEditorOpen] = useState<boolean>(false);
  const [rulesText, setRulesText] = useState<string>('');
  const [storageRootText, setStorageRootText] = useState<string>('');
  const [rulesTouched, setRulesTouched] = useState<boolean>(false);
  const [storageRootTouched, setStorageRootTouched] = useState<boolean>(false);
  const defaultRulesQ = useData(
    `/tuning/default-rules?title=${encodeURIComponent(wizardTitle)}`,
    true,
    0,
  );
  useEffect(() => {
    const d = defaultRulesQ.data;
    if (!d) return;
    if (!storageRootTouched && d.remote_storage_root) {
      setStorageRootText(String(d.remote_storage_root));
    }
    if (!rulesTouched && d.orchestration_rules) {
      setRulesText(String(d.orchestration_rules));
    }
  }, [defaultRulesQ.data, rulesTouched, storageRootTouched]);
  const [templatePickerOpen, setTemplatePickerOpen] = useState<boolean>(true);
  const [customTplModalOpen, setCustomTplModalOpen] = useState<boolean>(false);
  const [configuringPreset, setConfiguringPreset] = useState<TaskTemplate | null>(null);
  const [tplNotice, setTplNotice] = useState<string>('');
  const [editingPresetKey, setEditingPresetKey] = useState<string | null>(null);
  const [presetSaveMsg, setPresetSaveMsg] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const leadDraft = drafts.find(d => d.branch_key === 'lead');
  const subtaskDrafts = drafts.filter(d => d.role !== 'master');
  const leadHarness = leadDraft?.harness || 'dsh';

  function updateDraft(branchKey: string, patch: Partial<DraftBranch>) {
    setDrafts(prev => prev.map(b => b.branch_key === branchKey ? { ...b, ...patch } : b));
  }

  function addBranchFromTemplate(tpl: TaskTemplate) {
    setDrafts(prev => {
      if (prev.length >= 12) return prev;
      const key = allocateBranchKeyFromTemplate(tpl, prev.map(d => d.branch_key));
      const next: DraftBranch = {
        enabled: true,
        branch_key: key,
        title: tpl.name,
        role: tpl.default_role || 'framework',
        track: tpl.default_track || 'track_fast',
        harness: tpl.default_harness || 'dsh',
        target_agent_id: '',
        llm_provider: tpl.default_llm_provider || '',
        llm_model: tpl.default_llm_model || '',
        reasoning_effort: tpl.default_reasoning_effort || '',
        project_path: tpl.project_path || `projects/${tpl.am_project_name}`,
        skills: Array.isArray(tpl.skills) && tpl.skills.length ? [...tpl.skills] : ['agent-led-inference-tuner'],
        agents_preset_mode: 'overlay',
        agents_preset_text: tpl.agents_md_text || '',
        design_ready: tpl.design_ready !== false,
        delegate_to_member_id: '',
        delegation_mode: 'assign',
        delegation_note: '',
        allow_split: true,
        max_splits: 2,
        backup_delegates: [],
        template_name: tpl.name,
      };
      return [...prev, next];
    });
  }

  function removeDraft(branchKey: string) {
    setDrafts(prev => prev.filter(b => b.branch_key !== branchKey || b.role === 'master'));
    if (editingPresetKey === branchKey) setEditingPresetKey(null);
    if (overseerScope === branchKey) setOverseerScope('workflow');
  }

  async function onDeleteCustomTemplate(tpl: TaskTemplate) {
    if (!window.confirm(`确认删除自定义模板「${tpl.name}」（对应 CodexWeb 目录 ${tpl.project_path} 的已有文件将保留不被物理删除）？`)) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/tuning/templates/${tpl.id}`, 'DELETE');
      setTplNotice(`已移除自定义模板「${tpl.name}」`);
      await templatesQ.refetch();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  function toggleSkill(branchKey: string, skillName: string) {
    setDrafts(prev => prev.map(b => {
      if (b.branch_key !== branchKey) return b;
      const has = b.skills.includes(skillName);
      return { ...b, skills: has ? b.skills.filter(s => s !== skillName) : [...b.skills, skillName] };
    }));
  }

  function openAgentsPreset(b: DraftBranch) {
    setPresetSaveMsg('');
    if (editingPresetKey === b.branch_key) {
      setEditingPresetKey(null);
      return;
    }
    if (!b.agents_preset_text) {
      const matched = cwProjects.find(p => p.path === b.project_path);
      const matchedTpl = templates.find(t => t.project_path === b.project_path);
      if (matched?.agents_md) {
        updateDraft(b.branch_key, { agents_preset_text: String(matched.agents_md) });
      } else if (matchedTpl?.agents_md_text) {
        updateDraft(b.branch_key, { agents_preset_text: matchedTpl.agents_md_text });
      } else if (AM_CATEGORY_DEFAULT_AGENTS[b.project_path]) {
        updateDraft(b.branch_key, { agents_preset_text: AM_CATEGORY_DEFAULT_AGENTS[b.project_path] });
      } else {
        const fallbackBase = b.role === 'operator'
          ? cwProjects.find(p => p.path === 'projects/算子调优/Mega Kernel 调优' || p.path === 'projects/算子调优')
          : cwProjects.find(p => p.path === 'projects/推理框架优化');
        if (fallbackBase?.agents_md) {
          updateDraft(b.branch_key, { agents_preset_text: String(fallbackBase.agents_md) });
        }
      }
    }
    setEditingPresetKey(b.branch_key);
  }

  async function saveProjectAgentsMd(b: DraftBranch) {
    const matched = cwProjects.find(p => p.path === b.project_path);
    if (!matched) {
      setPresetSaveMsg('未在目标 CodexWeb 中匹配到该项目目录');
      return;
    }
    setBusy(true);
    setPresetSaveMsg('');
    try {
      await api('/tuning/codexweb/agents-preset', 'PUT', {
        agent_id: targetAgentId,
        project_id: matched.id,
        text: b.agents_preset_text,
        revision: matched.agents_revision || 'missing',
      });
      await cache.invalidateQueries({ queryKey: ['hub'] });
      setPresetSaveMsg(`已通过乐观锁写入目标 CodexWeb 项目「${matched.name}」的 AGENTS.md`);
    } catch (e) {
      setPresetSaveMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (attUploading) {
      setErr(new Error('交接附件正在上传中，请稍候上传完成后再发起任务'));
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      const fd = new FormData(event.currentTarget);
      const goalPrompt = String(fd.get('goal_prompt') || '').trim();
      const rawTitle = String(fd.get('title') || '').trim();
      const derivedTitle = rawTitle || Array.from(goalPrompt.split(/\r?\n/)[0] || '').slice(0, 48).join('').trim();
      if (goalPrompt.length < 4 && !rawTitle) {
        throw new Error('请使用自然语言清晰描述任务目标与指令（至少 4 个字符）');
      }
      if (derivedTitle.length < 2) {
        throw new Error('请填写任务标题或在自然语言目标中说明本次任务主题');
      }

      if (wizardMode === 'dual_audit') {
        const chosenColleagueId = dualAuditMode === 'colleague' ? (dualAuditMemberId || colleagues[0]?.id || '') : '';
        if (dualAuditMode === 'colleague' && !chosenColleagueId) {
          throw new Error('请选择一位同事成员担任对抗审计方，或切换为「自己双核互审」模式');
        }
        const autoKickDual = fd.get('dual_auto_kickoff') !== 'off';
        const dualChosenRes = dualBindPool
          ? resources
              .filter(r => selectedResources.includes(String(r.node)))
              .map(r => ({
                resource_id: r.id,
                label: r.label,
                node: r.node,
                chip: r.chip,
                cards: Array.isArray(r.cards) ? r.cards : [],
              }))
          : [];
        const dualPayload: Record<string, unknown> = {
          project_id: String(fd.get('project_id') || defaultProject),
          title: derivedTitle,
          workflow_mode: 'dual_audit',
          target_agent_id: targetAgentId,
          hardware_profile: dualChosenRes.length
            ? `候选共享池 (${dualChosenRes.length} 台): ${dualChosenRes.slice(0, 3).map(c => c.label).join(' / ')}`
            : '双核对抗审计工作区（按需使用本地或授权环境）',
          candidate_resources: dualChosenRes,
          objective: {
            goal_prompt: goalPrompt || derivedTitle,
            ...(goalAttachments.length > 0 ? { goal_attachments: toGoalAttachmentPayload(goalAttachments) } : {}),
            workflow_mode: 'dual_audit',
            auto_kickoff: autoKickDual,
            delivery_kind: dualChosenRes.length > 0 ? 'auto' : 'file_artifact',
          },
          dual_config: {
            mode: 'peer_goal_steer',
            dev_goal_mode: dualDevHarness !== 'dsh' && dualDevGoalMode,
            max_rounds: 5,
            audit_prompt: dualAuditPrompt.trim() || DEFAULT_DUAL_AUDIT_PROMPT,
            fix_prompt: dualFixPrompt.trim() || DEFAULT_DUAL_FIX_PROMPT,
            pass_marker: dualPassMarker.trim() || '[AUDIT_PASS]',
            blocked_marker: dualBlockedMarker.trim() || '[AUDIT_BLOCKED]',
            dev_harness: dualDevHarness,
            dev_agent_id: targetAgentId,
            dev_llm_provider: dualDevProvider,
            dev_llm_model: dualDevModel,
            dev_reasoning_effort: dualDevEffort,
            dev_project_path: dualDevProject.trim() || 'projects/AM-双核开发',
            dev_skills: [],
            audit_mode: dualAuditMode,
            ...(dualAuditMode === 'colleague' ? {
              audit_member_id: chosenColleagueId,
              audit_note: dualAuditNote.trim(),
            } : {
              audit_agent_id: dualAuditAgentId || targetAgentId,
            }),
            audit_harness: dualAuditHarness,
            audit_llm_provider: dualAuditProvider,
            audit_llm_model: dualAuditModel,
            audit_reasoning_effort: dualAuditEffort,
            audit_project_path: dualAuditProject.trim() || 'projects/AM-独立监管审计',
            audit_skills: [],
          },
        };
        const resDual = await api('/tuning/workflows', 'POST', dualPayload);
        await cache.invalidateQueries({ queryKey: ['hub'] });
        onClose();
        if (resDual.workflow?.id) go(`/tuning/${resDual.workflow.id}`);
        return;
      }

      const modelName = String(fd.get('model_name') || '').trim();
      const fwName = String(fd.get('framework_name') || '').trim();
      const customNotes = String(fd.get('custom_notes') || '').trim();
      const accuracyGate = String(fd.get('accuracy_gate') || '').trim();
      const autoKickoff = leadHarness === 'dsh'
        ? (fd.get('auto_kickoff') === 'on')
        : (fd.get('auto_patrol') !== 'off');
      const autoPatrol = leadHarness === 'dsh'
        ? autoKickoff
        : (fd.get('auto_patrol') !== 'off');

      const parseOptPos = (raw: FormDataEntryValue | null, label: string, maxVal: number) => {
        const s = String(raw ?? '').trim();
        if (!s) return null;
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0 || n > maxVal) {
          throw new Error(`${label} 若填写则须为 (0, ${maxVal}] 范围内的有效正数`);
        }
        return n;
      };
      const optTtft = parseOptPos(fd.get('ttft_ms'), '目标 TTFT', 1_000_000);
      const optTpot = parseOptPos(fd.get('tpot_ms'), '目标 TPOT', 1_000_000);
      const optTps = parseOptPos(fd.get('throughput_tps'), '目标吞吐', 10_000_000);

      const chosenResObjs = resources
        .filter(r => selectedResources.includes(String(r.node)))
        .map(r => ({
          resource_id: r.id,
          label: r.label,
          node: r.node,
          chip: r.chip,
          cards: Array.isArray(r.cards) ? r.cards : [],
        }));
      const primaryNode = chosenResObjs[0]?.node || null;
      const idleOnPrimary = primaryNode
        ? pool.filter(s => s.server === primaryNode && s.state === 'idle').map(s => Number(s.die)).sort((a, b) => a - b)
        : [];

      const activeDrafts = drafts.filter(d => d.enabled);
      if (!activeDrafts.length) throw new Error('请至少保留主控节点 (lead)');

      let cursor = 0;
      const branches = activeDrafts.map(d => {
        let dies: Array<{ server: string; die: number }> = [];
        if (reserveOnLaunch && primaryNode && d.role !== 'master' && d.design_ready !== false) {
          const want = d.role === 'framework' ? Math.min(4, Math.max(0, idleOnPrimary.length - cursor)) : Math.min(1, Math.max(0, idleOnPrimary.length - cursor));
          dies = idleOnPrimary.slice(cursor, cursor + want).map(die => ({ server: primaryNode, die }));
          cursor += want;
        } else if (reserveOnLaunch && primaryNode && d.track === 'track_fast' && cursor < idleOnPrimary.length) {
          dies = [{ server: primaryNode, die: idleOnPrimary[cursor++]! }];
        }
        return {
          branch_key: d.branch_key,
          title: d.title,
          role: d.role,
          track: d.track,
          harness: d.harness,
          ...(d.llm_provider ? { llm_provider: d.llm_provider } : {}),
          ...(d.llm_model ? { llm_model: d.llm_model } : {}),
          ...(d.reasoning_effort ? { reasoning_effort: d.reasoning_effort } : {}),
          project_path: d.project_path,
          skill_ref: d.skills[0] || 'agent-led-inference-tuner',
          skills: d.skills.length ? d.skills : ['agent-led-inference-tuner'],
          agents_preset_mode: d.agents_preset_mode,
          agents_preset_text: d.agents_preset_text,
          design_ready: d.design_ready,
          dies,
          ...(d.role !== 'master' ? {
            allow_split: d.allow_split,
            max_splits: d.max_splits,
            ...(!d.delegate_to_member_id && d.target_agent_id && d.target_agent_id !== targetAgentId ? { target_agent_id: d.target_agent_id } : {}),
            ...(d.backup_delegates.length > 0 ? {
              backup_delegates: d.backup_delegates
                .filter(bk => bk.member_id && bk.member_id !== d.delegate_to_member_id)
                .map(bk => ({ member_id: bk.member_id, note: (bk.note || '').trim() })),
            } : {}),
          } : {}),
          ...(d.role !== 'master' && d.delegate_to_member_id ? {
            delegate_to_member_id: d.delegate_to_member_id,
            delegation_mode: d.delegation_mode,
            delegation_note: d.delegation_note.trim(),
          } : {}),
        };
      });

      const bTtft = String(fd.get('base_ttft_ms') || '').trim();
      const bTpot = String(fd.get('base_tpot_ms') || '').trim();
      const bTps = String(fd.get('base_tps') || '').trim();
      const hasBaseline = Boolean(bTtft || bTpot || bTps);

      const offlineGoalHint = /(?:禁止联网|禁止登录|不要登录|不得联网|不得登录|本地目录|离线|不依赖远端|只读当前目录|CSV)/i.test(`${goalPrompt}\n${customNotes}`);
      const isInferenceGoal = Boolean(
        chosenResObjs.length > 0
        || optTtft != null
        || optTpot != null
        || optTps != null
        || /(?:910[bc]|npu|gpu|vllm|sglang|deepinfer|triton|ascend|推理框架|镜像|docker|吞吐|ttft|tpot)/i.test(`${goalPrompt}\n${modelName}\n${fwName}`),
      );
      const isOfflineLocalTask = chosenResObjs.length === 0 && (offlineGoalHint || !isInferenceGoal);

      const objectivePayload: Record<string, unknown> = {
        goal_prompt: goalPrompt,
        ...(goalAttachments.length > 0 ? { goal_attachments: toGoalAttachmentPayload(goalAttachments) } : {}),
        ...(optTtft != null ? { ttft_ms: optTtft } : {}),
        ...(optTpot != null ? { tpot_ms: optTpot } : {}),
        ...(optTps != null ? { throughput_tps: optTps } : {}),
        ...(accuracyGate ? { accuracy_gate: accuracyGate } : {}),
        custom_notes: customNotes,
        auto_kickoff: Boolean(autoKickoff),
        auto_patrol: Boolean(autoPatrol),
        delivery_kind: isOfflineLocalTask ? 'file_artifact' : 'auto',
      };

      const payload: Record<string, unknown> = {
        project_id: String(fd.get('project_id') || defaultProject),
        title: derivedTitle,
        ...(modelName ? { model_name: modelName } : {}),
        ...(fwName ? { framework_name: fwName } : {}),
        ...(rulesText.trim() ? { orchestration_rules: rulesText.trim() } : {}),
        ...(storageRootText.trim() ? { remote_storage_root: storageRootText.trim() } : {}),
        hardware_profile: chosenResObjs.length
          ? (chosenResObjs.length <= 3
              ? `候选共享池: ${chosenResObjs.map(c => `${c.label}(${c.node})`).join(' / ')}`.slice(0, 500)
              : `候选共享池 (${chosenResObjs.length} 台): ${chosenResObjs.slice(0, 3).map(c => c.label).join(' / ')} 等`.slice(0, 500))
          : (isOfflineLocalTask ? '本地离线工作区（不占用远端算力）' : '通用协作（按需动态借用算力）'),
        target_agent_id: targetAgentId,
        candidate_resources: chosenResObjs,
        objective: objectivePayload,
        ...(hasBaseline ? {
          baseline: {
            ...(bTtft ? { ttft_ms: Number(bTtft) } : {}),
            ...(bTpot ? { tpot_ms: Number(bTpot) } : {}),
            ...(bTps ? { throughput_tps: Number(bTps) } : {}),
            accuracy_ok: null,
            accuracy_note: '发起任务时手工录入的参考基线（仅作对比，未实测验收）',
          },
        } : {}),
        no_progress_review_rounds: Number(fd.get('k_rounds')) || 3,
        offline_failsafe_multiplier: 2,
        branches,
        ...(overseerMemberId ? {
          overseer_invites: [{
            member_id: overseerMemberId,
            scope: overseerScope || 'workflow',
            note: overseerNote.trim(),
          }],
        } : {}),
      };

      const res = await api('/tuning/workflows', 'POST', payload);
      const createdLeadDraft = activeDrafts.find(d => d.branch_key === 'lead');
      if (autoKickoff && res.workflow?.id && createdLeadDraft?.harness === 'dsh') {
        const numericSummary = [
          optTtft != null ? `TTFT <= ${optTtft}ms` : '',
          optTpot != null ? `TPOT <= ${optTpot}ms` : '',
          optTps != null ? `TPS >= ${optTps}` : '',
        ].filter(Boolean).join('，');
        const hasSubBranches = activeDrafts.some(d => d.branch_key !== 'lead');
        const envLine = isOfflineLocalTask
          ? '- 执行边界：本地离线工作区任务，严格在允许的本地目录内完成读写与验证，严禁擅自联网或登录外部机器'
          : (modelName || fwName
              ? `- 指定模型/框架提示：${modelName || '自动探测'} / ${fwName || '自动识别'}`
              : '- 环境与技术栈：未写死，请结合目标机器架构、权重与现有工具链自主选型');
        const actionDirective = hasSubBranches
          ? '请立即拆解方案并通过 `tuning_dispatch_branch` 向对应子任务下发首轮可执行指令（切勿仅输出口头规划就停在待命态）'
          : '当前仅组装了主控节点，请直接自主开始诊断、修复与验证，或按需调用 `tuning_decide(action="add_branch", ...)` 创建独立执行分支推进，务必产生实质下一步动作与可复验证据';
        const prompt = [
          `你是 AgentMesh A2A 协作主控（Harness=DSH）。新任务「${payload.title}」已启动，${actionDirective}：`,
          `- 用户自然语言目标与指令：${goalPrompt || derivedTitle}`,
          envLine,
          ...(!isOfflineLocalTask ? [`- 候选共享算力池：${payload.hardware_profile}`] : []),
          `- 已组装模块：${activeDrafts.map(d => `${d.branch_key}[${d.title}·${d.harness.toUpperCase()}·skills:${d.skills.join('+')}]`).join(' | ')}`,
          ...(numericSummary ? [`- 附加量化目标：${numericSummary}`] : []),
          ...(accuracyGate ? [`- 质量/精度要求：${accuracyGate}`] : []),
          ...(customNotes ? [`- 补充约束：${customNotes}`] : []),
        ].join('\n');
        const createdLead = Array.isArray(res.branches) ? res.branches.find((b: Row) => b.branch_key === 'lead') : null;
        try {
          await api(`/tuning/workflows/${res.workflow.id}/control`, 'POST', {
            action: 'dispatch_dsh',
            branch_key: 'lead',
            expected_objective_version: Number(res.workflow?.objective_version || 1),
            expected_branch_epoch: Number(createdLead?.epoch || 1),
            run_label: '主控首轮启动与推进 · DSH',
            prompt,
          });
        } catch (kickoffErr: any) {
          try {
            sessionStorage.setItem(`am_kickoff_err_${res.workflow.id}`, JSON.stringify({
              message: String(kickoffErr?.message || kickoffErr || '首轮自动派发失败'),
              prompt,
              expected_objective_version: Number(res.workflow?.objective_version || 1),
              expected_branch_epoch: Number(createdLead?.epoch || 1),
              at: new Date().toISOString(),
            }));
          } catch { /* ignore storage quota */ }
        }
      }
      await cache.invalidateQueries({ queryKey: ['hub'] });
      onClose();
      if (res.workflow?.id) go(`/tuning/${res.workflow.id}`);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <TuningModal title={wizardMode === 'dual_audit' ? '发起双核对抗审计任务（目标模式 + 插消息协同）' : '发起协作任务（A2A 多智能体编排）'} ariaLabel="发起任务" wide busy={busy} onClose={onClose}>
        <form onSubmit={onCreate}>
          <div className="dialog-body">
            {/* Mode Switcher: Free Collab vs Dual-Core Adversarial Audit */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 10, marginBottom: 14 }} data-testid="wizard-mode-switcher">
              <button
                type="button"
                data-testid="mode-free-collab"
                onClick={() => setWizardMode('free_collab')}
                style={{
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: wizardMode === 'free_collab' ? '2px solid #4f46e5' : '1px solid #d9d9e6',
                  background: wizardMode === 'free_collab' ? '#f5f3ff' : '#fff',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '.88rem', color: '#1e1b4b' }}>🤖 自由协作（主控 + 多子任务）</strong>
                  {wizardMode === 'free_collab' && <span className="tuning-pill formal">当前已选</span>}
                </div>
                <span className="muted" style={{ fontSize: '.75rem', lineHeight: 1.4 }}>
                  主控 Lead 统筹拆解 + 自由增删多路并行子任务 + 可选独立监管，适合复杂长程工程与算力编排。
                </span>
              </button>
              <button
                type="button"
                data-testid="mode-dual-audit"
                onClick={() => setWizardMode('dual_audit')}
                style={{
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: wizardMode === 'dual_audit' ? '2px solid #7c3aed' : '1px solid #d9d9e6',
                  background: wizardMode === 'dual_audit' ? '#faf5ff' : '#fff',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '.88rem', color: '#4c1d95' }}>⚔️ 双核对抗审计（目标模式 + 插消息协同）</strong>
                  {wizardMode === 'dual_audit' && <span className="tuning-pill overlay">当前已选</span>}
                </div>
                <span className="muted" style={{ fontSize: '.75rem', lineHeight: 1.4 }}>
                  开发方开启目标模式持续推进不空等；达到阶段里程碑时主动插消息送审，审计方独立核查后实时插话反馈或放行，审计不耽误开发。
                </span>
              </button>
            </div>

            {wizardMode === 'dual_audit' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="dual-audit-wizard-body">
                {/* Dual Section 1: Project + Goal */}
                <div className="tuning-form-section">
                  <div className="tuning-form-section-title">
                    <span>1. 任务目标与归属项目</span>
                  </div>
                  <div className="tuning-form-grid">
                    <Field label="任务标题（留空则自动取目标首句）">
                      <input
                        name="title"
                        value={wizardTitle}
                        onChange={e => setWizardTitle(e.target.value)}
                        placeholder="例如：修复 CSV 导出脚本并通过严格边界对抗验收"
                        data-testid="dual-wizard-title"
                      />
                    </Field>
                    <Field label="归属 AgentMesh 项目">
                      <select name="project_id" defaultValue={defaultProject} required>
                        {me.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
                      </select>
                    </Field>
                  </div>
                  <div className="field">
                    <b>自然语言任务目标与交付要求</b>
                    <div className="goal-prompt-composer">
                      <textarea
                        name="goal_prompt"
                        rows={4}
                        placeholder="清晰描述你要开发或调优的目标、约束、验收标准与证据要求…"
                        required
                        data-testid="dual-wizard-goal"
                      />
                      <GoalAttachmentsBar
                        items={goalAttachments}
                        onChange={setGoalAttachments}
                        disabled={busy}
                        onUploadingChange={setAttUploading}
                        testIdPrefix="dual-wizard-goal-att"
                        compactHint="支持上传交接文档/规范/测试集（单文件 ≤20 MiB），自动同步给开发方与对抗审计方"
                      />
                    </div>
                    <small>开发方将按此目标在目标模式下持续推进，达到阶段里程碑时通过工具主动插消息送审给审计方，审计不阻塞开发</small>
                  </div>
                </div>

                {/* Dual Section 2: Developer & Auditor Dual Cards */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12 }}>
                  {/* Dev Role */}
                  <div className="tuning-form-section" style={{ margin: 0, borderColor: '#c7d2fe', background: '#fafbff' }}>
                    <div className="tuning-form-section-title">
                      <span>💻 2A. 开发方（由您 @{me.member?.id} 负责开发）</span>
                    </div>
                    <Field label="开发方 CodexWeb 实例">
                      {instances.length > 0 ? (
                        <select value={targetAgentId} onChange={e => { setTargetAgentId(e.target.value); setDualDevModel(''); setDualDevEffort(''); }} required data-testid="dual-dev-agent">
                          {instances.map(inst => (
                            <option value={inst.id} key={inst.id}>
                              [{inst.kind === 'external' ? '外部' : '托管'}] {inst.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div className="tuning-pill warn">暂无可用 CodexWeb 实例，请先前往「智能体」页添加</div>
                      )}
                    </Field>
                    <Field label="开发方 Harness">
                      <select
                        value={dualDevHarness}
                        onChange={e => {
                          const nextH = e.target.value as 'agy' | 'codex' | 'dsh';
                          setDualDevHarness(nextH);
                          setDualDevProvider('');
                          setDualDevModel('');
                          setDualDevEffort('');
                          if (dualAuditMode === 'self' && dualAuditHarness === nextH) {
                            setDualAuditHarness(nextH === 'agy' ? 'codex' : 'agy');
                          }
                        }}
                        data-testid="dual-dev-harness"
                      >
                        <option value="agy">Antigravity (AGY · 推荐开发核)</option>
                        <option value="codex">Codex (GPT)</option>
                        <option value="dsh">DSH (DeepSeek)</option>
                      </select>
                    </Field>
                    <HarnessModelEffortPicker
                      harness={dualDevHarness}
                      modelsByHarness={modelsByHarness}
                      model={dualDevModel}
                      effort={dualDevEffort}
                      loading={catalogQ.isLoading}
                      disabled={busy}
                      testIdPrefix="dual-dev-picker"
                      onChange={next => {
                        setDualDevProvider(next.llm_provider);
                        setDualDevModel(next.llm_model);
                        setDualDevEffort(next.reasoning_effort);
                      }}
                    />
                    <Field label="开发工作区 Project 目录（AM- 规范复用）">
                      <input value={dualDevProject} onChange={e => setDualDevProject(e.target.value)} placeholder="projects/AM-双核开发" />
                    </Field>
                  </div>

                  {/* Audit Role */}
                  <div className="tuning-form-section" style={{ margin: 0, borderColor: '#ddd6fe', background: '#fcfaff' }}>
                    <div className="tuning-form-section-title">
                      <span>🛡️ 2B. 对抗审计方（独立验收、挑刺、打回整改）</span>
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                      <button
                        type="button"
                        className={`dag-mini-btn ${dualAuditMode === 'colleague' ? 'primary' : ''}`}
                        onClick={() => setDualAuditMode('colleague')}
                        data-testid="dual-audit-mode-colleague"
                      >
                        👥 邀请同事负责审计（推荐）
                      </button>
                      <button
                        type="button"
                        className={`dag-mini-btn ${dualAuditMode === 'self' ? 'primary' : ''}`}
                        onClick={() => setDualAuditMode('self')}
                        data-testid="dual-audit-mode-self"
                      >
                        ⚡ 自己双核互审
                      </button>
                    </div>

                    {dualAuditMode === 'colleague' ? (
                      <>
                        <Field
                          label="邀请同事成员担任审计方"
                          hint="系统将向该同事发送站内通知与邮件邀请；同事接收时自选其托管/外部 CodexWeb 与模型（隐私完全隔离），第 1 轮开发不阻塞立即开工"
                        >
                          <select
                            value={dualAuditMemberId || colleagues[0]?.id || ''}
                            onChange={e => setDualAuditMemberId(e.target.value)}
                            data-testid="dual-audit-colleague-select"
                          >
                            {colleagues.length === 0 ? (
                              <option value="">当前组织暂无其他同事成员（请切为「自己双核互审」）</option>
                            ) : (
                              colleagues.map(m => (
                                <option key={m.id} value={m.id}>{m.name} (@{m.id})</option>
                              ))
                            )}
                          </select>
                        </Field>
                        <Field label="给审计同事的邀请说明（可选）">
                          <input
                            value={dualAuditNote}
                            onChange={e => setDualAuditNote(e.target.value)}
                            placeholder="例如：请严格做边界用例对抗测试与数据复算，发现问题直接打回"
                            data-testid="dual-audit-colleague-note"
                          />
                        </Field>
                        <Field label="建议同事使用的审计 Harness（同事接收时可自由调整）">
                          <select value={dualAuditHarness} onChange={e => setDualAuditHarness(e.target.value as 'agy' | 'codex' | 'dsh')}>
                            <option value="codex">Codex (GPT · 推荐审计核)</option>
                            <option value="agy">Antigravity (AGY)</option>
                            <option value="dsh">DSH (DeepSeek)</option>
                          </select>
                        </Field>
                      </>
                    ) : (
                      <>
                        <Field label="审计方 CodexWeb 实例">
                          <select
                            value={dualAuditAgentId || targetAgentId}
                            onChange={e => { setDualAuditAgentId(e.target.value); setDualAuditModel(''); setDualAuditEffort(''); }}
                            data-testid="dual-audit-self-agent"
                          >
                            {instances.map(inst => (
                              <option value={inst.id} key={inst.id}>
                                [{inst.kind === 'external' ? '外部' : '托管'}] {inst.name}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <Field label="审计方 Harness（建议与开发方异构）">
                          <select
                            value={dualAuditHarness}
                            onChange={e => {
                              setDualAuditHarness(e.target.value as 'agy' | 'codex' | 'dsh');
                              setDualAuditProvider('');
                              setDualAuditModel('');
                              setDualAuditEffort('');
                            }}
                            data-testid="dual-audit-self-harness"
                          >
                            <option value="codex">Codex (GPT · 推荐审计核)</option>
                            <option value="agy">Antigravity (AGY)</option>
                            <option value="dsh">DSH (DeepSeek)</option>
                          </select>
                        </Field>
                        <HarnessModelEffortPicker
                          harness={dualAuditHarness}
                          modelsByHarness={dualAuditModels}
                          model={dualAuditModel}
                          effort={dualAuditEffort}
                          loading={dualAuditCatalogQ.isLoading}
                          disabled={busy}
                          testIdPrefix="dual-audit-picker"
                          onChange={next => {
                            setDualAuditProvider(next.llm_provider);
                            setDualAuditModel(next.llm_model);
                            setDualAuditEffort(next.reasoning_effort);
                          }}
                        />
                        <Field label="审计工作区 Project 目录">
                          <input value={dualAuditProject} onChange={e => setDualAuditProject(e.target.value)} placeholder="projects/AM-独立监管审计" />
                        </Field>
                      </>
                    )}
                  </div>
                </div>

                {/* Dual Section 3: Goal Mode & Peer Live-Steer Protocol */}
                <div className="tuning-form-section">
                  <div className="tuning-form-section-title">
                    <span>3. 目标模式与双边实时插消息送审协议</span>
                    <button type="button" className="dag-mini-btn" onClick={() => setDualAdvancedOpen(v => !v)}>
                      {dualAdvancedOpen ? '收起高级协议' : '自定义审计/整改提示词'}
                    </button>
                  </div>
                  <label className="checkline" style={{ marginBottom: 6 }}>
                    <input
                      type="checkbox"
                      checked={dualDevHarness !== 'dsh' && dualDevGoalMode}
                      disabled={dualDevHarness === 'dsh'}
                      onChange={e => setDualDevGoalMode(e.target.checked)}
                      data-testid="dual-wizard-goal-mode"
                    />
                    <span>
                      <strong>🎯 开发方开启目标模式（推荐）</strong>
                      {dualDevHarness === 'dsh'
                        ? '（当前选择了 DSH，自动降级为标准轮次 + 实时插消息送审）'
                        : '：开发方持续推进不被审计阻塞；送审后继续迭代，随时接收审计方实时插话反馈'}
                    </span>
                  </label>
                  <div className="muted" style={{ fontSize: '.77rem', lineHeight: 1.5, padding: '6px 10px', borderRadius: 8, background: '#f8f7ff', border: '1px solid #e5e0fb' }}>
                    双边互发通道：开发方调用 <code>tuning_dual_send(to="audit")</code> 里程碑送审，审计方核查后调用 <code>tuning_dual_send(to="dev", verdict="fix"|"pass"|"blocked")</code> 实时插话反馈；跨同事容器与同账号双核均无需停机等待，且支持运行中随时修改开发目标。
                  </div>
                  {dualAdvancedOpen && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                      <Field label="对抗审计提示词（开发 → 审计送审时附带）">
                        <textarea rows={4} value={dualAuditPrompt} onChange={e => setDualAuditPrompt(e.target.value)} />
                      </Field>
                      <Field label="开发整改提示词（审计 → 开发插话反馈时附带）">
                        <textarea rows={2} value={dualFixPrompt} onChange={e => setDualFixPrompt(e.target.value)} />
                      </Field>
                      <div className="tuning-form-grid">
                        <Field label="兼容通过标记（可选）">
                          <input value={dualPassMarker} onChange={e => setDualPassMarker(e.target.value)} />
                        </Field>
                        <Field label="兼容硬阻塞标记（可选）">
                          <input value={dualBlockedMarker} onChange={e => setDualBlockedMarker(e.target.value)} />
                        </Field>
                      </div>
                    </div>
                  )}
                  {resources.length > 0 && (
                    <label className="checkline" style={{ marginTop: 8 }}>
                      <input type="checkbox" checked={dualBindPool} onChange={e => setDualBindPool(e.target.checked)} />
                      <span>需要绑定远端共享算力池（默认纯本地/工作区执行；勾选后可使用候选池 {selectedResources.length}/{resources.length} 台算力机）</span>
                    </label>
                  )}
                </div>
                <ErrorMessage error={err} />
              </div>
            ) : (
            <>
            {/* Section 1: Natural-Language Goal Prompt + Project + Dynamic Shared Compute Pool */}
            <div className="tuning-form-section">
              <div className="tuning-form-section-title">
                <span>1. 自然语言任务目标（目标模式 · 无需写死框架/模型）与动态算力池</span>
                <Link to="/resources" style={{ fontSize: '.76rem' }}>维护计算资源 ↗</Link>
              </div>
              <div className="field">
                <b>任务目标与指令（自然语言下发）</b>
                <div className="goal-prompt-composer">
                  <textarea
                    name="goal_prompt"
                    data-testid="wizard-goal-prompt"
                    rows={4}
                    required
                    placeholder="例如：登录候选 910B1 服务器，自动检查本地模型权重、NPU 拓扑与已安装的推理框架/算子栈，针对目标模型把端到端吞吐提升至最优同时保证首字延迟与精度无回退，最后沉淀可复现交付包；遇他人占卡自动切换备机，任务完成立即释放算力。"
                  />
                  <GoalAttachmentsBar
                    items={goalAttachments}
                    onChange={setGoalAttachments}
                    disabled={busy}
                    onUploadingChange={setAttUploading}
                    testIdPrefix="wizard-goal-att"
                  />
                </div>
                <small>像目标模式一样自由描述你的目标、期望产出与约束；可随目标上传交接文档/脚本/配置，主控将获得完整交接信息并据此拆解派发子任务</small>
              </div>
              <div className="tuning-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))' }}>
                <Field label="任务标题（可选，留空自动从目标首句提炼）">
                  <input
                    name="title"
                    data-testid="wizard-title"
                    value={wizardTitle}
                    onChange={e => setWizardTitle(e.target.value)}
                    placeholder="例如：910B1 端到端推理联合优化 / 跨模块代码重构专项"
                  />
                </Field>
                <Field label="归属 AgentMesh 项目">
                  <select name="project_id" defaultValue={defaultProject} required>
                    {me.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
                  </select>
                </Field>
                <Field label="Token 柔性守护轮次 (K)" hint="无硬性断电；连续 K 轮无进展通知主控">
                  <input name="k_rounds" type="number" min="1" max="20" defaultValue="3" required />
                </Field>
              </div>

              {resources.length > 0 && (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: -4 }}>
                    <span style={{ fontSize: '.8rem', fontWeight: 600, color: '#3b3556' }}>
                      候选共享服务器池（已选 {selectedResources.length}/{resources.length} 台，一台被他人抢卡可无缝切换备机）
                    </span>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button
                        type="button"
                        className="dag-mini-btn"
                        onClick={() => setSelectedResources(resources.map(r => String(r.node)))}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        className="dag-mini-btn"
                        onClick={() => setSelectedResources([])}
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="cand-pool-grid">
                      {resources.map(r => {
                        const checked = selectedResources.includes(String(r.node));
                        return (
                          <label className={`cand-pool-item${checked ? ' checked' : ''}`} key={r.id}>
                            <input
                              type="checkbox"
                              checked={checked}
                              style={{ width: 'auto', marginTop: 2 }}
                              onChange={() =>
                                setSelectedResources(prev =>
                                  prev.includes(String(r.node))
                                    ? prev.filter(n => n !== String(r.node))
                                    : [...prev, String(r.node)],
                                )
                              }
                            />
                            <div>
                              <strong>{r.label}</strong>
                              <div className="muted mono" style={{ fontSize: '.74rem' }}>
                                {r.node} · {r.chip} · 空闲 {r.idle_dies}/{r.total_dies} 卡
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  <label className="checkline" style={{ margin: 0 }}>
                    <input type="checkbox" checked={!reserveOnLaunch} onChange={e => setReserveOnLaunch(!e.target.checked)} />
                    <span>仅登记候选算力池，实际跑实验时再动态临时借卡（推荐，避免空闲占位影响其他同事）</span>
                  </label>
                </>
              )}

              <details data-testid="wizard-advanced-metrics" style={{ border: '1px solid #e6e4f2', borderRadius: 8, padding: '8px 10px', background: '#fafafe' }}>
                <summary style={{ cursor: 'pointer', fontSize: '.81rem', fontWeight: 600, color: '#4c4570' }}>
                  附加量化验收指标 / 模型约束 / 初始参考基线（选填 · 留空由主控按自然语言目标自动拆解）
                </summary>
                <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                  <div className="tuning-form-grid">
                    <Field label="目标模型（选填，留空自动探测）">
                      <input name="model_name" placeholder="留空由主控登录机器自动探测权重" />
                    </Field>
                    <Field label="推理框架 / 技术栈（选填，留空自动识别）">
                      <input name="framework_name" placeholder="留空按目标机架构与环境自动选型" />
                    </Field>
                    <Field label="目标 TTFT 上限 (ms · 选填)"><input name="ttft_ms" type="number" step="any" min="0.001" placeholder="选填，如 450" /></Field>
                    <Field label="目标 TPOT 上限 (ms · 选填)"><input name="tpot_ms" type="number" step="any" min="0.001" placeholder="选填，如 45" /></Field>
                    <Field label="目标吞吐下限 (tok/s · 选填)"><input name="throughput_tps" type="number" step="any" min="0.001" placeholder="选填，如 110" /></Field>
                    <Field label="质量 / 精度门禁说明（选填）">
                      <input name="accuracy_gate" placeholder="例如：Golden 输出一致且无精度回退 / 全部单测通过" />
                    </Field>
                  </div>
                  <div className="tuning-form-grid">
                    <Field label="参考基线（选填，留空则首轮实测采集）">
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
                        <input name="base_ttft_ms" type="number" step="0.1" placeholder="TTFT ms" />
                        <input name="base_tpot_ms" type="number" step="0.1" placeholder="TPOT ms" />
                        <input name="base_tps" type="number" step="1" placeholder="TPS" />
                      </div>
                    </Field>
                    <Field label="补充约束说明（选填）">
                      <input name="custom_notes" placeholder="例如：遇抢卡自动切换备机、优先保留原权重目录只读" />
                    </Field>
                  </div>
                </div>
              </details>
            </div>

            {/* Section 2: Fixed Master + Modular `+` Template Subtask Composer (with Per-Node CodexWeb Instance Picker) */}
            <div className="tuning-form-section">
              <div className="tuning-form-section-title">
                <span>2. 主控 (Lead) 与子任务模块编排（每节点可自由选择自己名下不同 CodexWeb 实例或委派同事）</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <Link to="/agents" style={{ fontSize: '.75rem', marginRight: 2 }}>+ 添加外部 CodexWeb ↗</Link>
                  <button
                    type="button"
                    className="button small"
                    data-testid="wizard-add-subtask-btn"
                    onClick={() => setTemplatePickerOpen(v => !v)}
                  >
                    <Icon name="plus" /> {templatePickerOpen ? '收起模板库' : '添加子任务模块'}
                  </button>
                  <button
                    type="button"
                    className="button small"
                    data-testid="wizard-new-template-btn"
                    onClick={() => setCustomTplModalOpen(true)}
                  >
                    + 新建自定义模板 (AM-)
                  </button>
                </div>
              </div>

              {tplNotice && <div className="notice-ok" role="status" style={{ padding: '6px 10px', fontSize: '.79rem' }}>{tplNotice}</div>}

              {/* Render Master + Added Subtask Cards */}
              {drafts.map(b => {
                const matchedProj = cwProjects.find(p => p.path === b.project_path);
                const projectSkills: Row[] = matchedProj
                  ? [...(matchedProj.skills || []), ...(matchedProj.inherited_skills || [])]
                  : cwSkills;
                const availSkills = projectSkills.length ? projectSkills : cwSkills;
                const allSkillNames = [...new Set([...availSkills.map(s => String(s.name)), ...b.skills])];
                return (
                  <div className="branch-orch-card" key={b.branch_key} data-testid={`wizard-branch-${b.branch_key}`}>
                    <div className="branch-orch-head">
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 680 }}>
                        <span>{b.branch_key}</span>
                        <span className="tuning-pill">{b.role === 'master' ? '主控（必选）' : (b.template_name || TRACK_LABELS[b.track] || b.track)}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <select
                          aria-label={`${b.branch_key} Harness`}
                          value={b.harness}
                          style={{ height: 30, padding: '2px 8px', fontSize: '.8rem', width: 'auto' }}
                          onChange={e => updateDraft(b.branch_key, {
                            harness: e.target.value as DraftBranch['harness'],
                            llm_provider: '',
                            llm_model: '',
                            reasoning_effort: '',
                          })}
                        >
                          <option value="dsh">Harness: DSH (投影至 DSH)</option>
                          <option value="codex">Harness: Codex (投影至 Codex)</option>
                          <option value="agy">Harness: AGY (投影至 AGY)</option>
                        </select>
                        {b.role === 'master' && (
                          <button
                            type="button"
                            className="button"
                            data-testid="wizard-edit-rules-btn"
                            style={{ padding: '4px 9px', fontSize: '.76rem', borderColor: rulesTouched || storageRootTouched ? '#6b54dc' : undefined }}
                            onClick={() => setRulesEditorOpen(v => !v)}
                          >
                            📜 {rulesEditorOpen ? '收起默认规则' : '默认规则与落盘'}{rulesTouched || storageRootTouched ? ' (已修改)' : ''}
                          </button>
                        )}
                        <button
                          type="button"
                          className="button"
                          style={{ padding: '4px 9px', fontSize: '.76rem' }}
                          onClick={() => openAgentsPreset(b)}
                        >
                          {editingPresetKey === b.branch_key ? '收起 AGENTS.md 预设' : '编辑 AGENTS.md 预设'}
                        </button>
                        {b.role !== 'master' && (
                          <button
                            type="button"
                            className="button small subtle-danger"
                            data-testid={`remove-branch-${b.branch_key}`}
                            onClick={() => removeDraft(b.branch_key)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    </div>
                    {/* Per-Node CodexWeb Execution Engine Picker (Master: picks Lead instance + live probe; Subtask: picks own CodexWeb instance OR delegates to colleague) */}
                    {b.role === 'master' ? (
                      <div className="wizard-branch-exec-box" data-testid="wizard-lead-agent-box">
                        <Field label="🖥️ 主控执行的 CodexWeb 实例（托管容器 / 外部 CodexWeb）">
                          {instances.length > 0 ? (
                            <select
                              data-testid="wizard-lead-agent-select"
                              value={targetAgentId}
                              onChange={e => {
                                setTargetAgentId(e.target.value);
                                updateDraft(b.branch_key, { llm_provider: '', llm_model: '', reasoning_effort: '' });
                              }}
                              required
                            >
                              {instances.map(inst => (
                                <option value={inst.id} key={inst.id}>
                                  [{inst.kind === 'external' ? '外部' : '托管'}] {inst.name}{inst.url ? ` (${inst.url})` : ''}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <div className="tuning-pill warn" style={{ padding: '6px 10px', borderRadius: 8, whiteSpace: 'normal' }}>
                              {instancesQ.isLoading ? '正在加载您的 CodexWeb 实例…' : '您名下暂无可用 CodexWeb，请先返回「智能体」页创建托管智能体或添加外部 CodexWeb'}
                            </div>
                          )}
                        </Field>
                        <div className="tuning-tags" style={{ marginTop: 2 }}>
                          {catalogQ.isPending && catalogQ.failureCount === 0 ? (
                            <span className="tuning-pill">正在实时拉取 CodexWeb 项目、Skills 与模型列表…</span>
                          ) : catalog?.reachable && catalogQ.failureCount === 0 ? (
                            <>
                              <span className="tuning-pill overlay">
                                已实时读取 {cwProjects.length} 个项目 · {cwSkills.length} 个 Skills
                              </span>
                              <span className={`tuning-pill ${harnesses.dsh?.ready ? 'harness-dsh' : 'warn'}`}>
                                DSH: {harnesses.dsh?.ready ? '就绪' : (harnesses.dsh?.state || '未就绪')}
                              </span>
                              <span className="tuning-pill harness-codex">
                                Codex: {harnesses.codex?.state || '可选'}
                              </span>
                              <span className={`tuning-pill ${harnesses.agy?.ready ? 'harness-agy' : ''}`}>
                                AGY: {harnesses.agy?.ready ? '就绪' : (harnesses.agy?.state || '未配置')}
                              </span>
                            </>
                          ) : (
                            <>
                              <span className="tuning-pill danger">
                                待确认 · 目标不可直连（{catalogQ.error || catalogQ.failureCount > 0 ? '请求超时/网关异常' : (catalog?.error || '未探测到在线响应')}）
                              </span>
                              <button type="button" className="dag-mini-btn" onClick={() => void catalogQ.refetch()}>
                                重试探测
                              </button>
                              {(() => {
                                const managedAlt = instances.find(i => i.kind === 'managed' && String(i.id) !== targetAgentId && i.state === 'ready');
                                return managedAlt ? (
                                  <button type="button" className="dag-mini-btn" onClick={() => setTargetAgentId(String(managedAlt.id))}>
                                    切回托管默认
                                  </button>
                                ) : null;
                              })()}
                            </>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div
                        className="wizard-branch-exec-box"
                        style={{
                          background: b.delegate_to_member_id ? '#f6f2ff' : '#fafafd',
                          borderColor: b.delegate_to_member_id ? '#cbbdf5' : '#e4e0f2',
                        }}
                        data-testid={`wizard-exec-box-${b.branch_key}`}
                      >
                        <div className="tuning-form-grid">
                          <Field label="🖥️ 执行方式 / 自己的 CodexWeb 实例（支持与主控选不同实例）">
                            {b.delegate_to_member_id ? (
                              <div className="tuning-pill overlay" style={{ padding: '6px 10px', borderRadius: 8, whiteSpace: 'normal' }}>
                                已委派给同事 @{b.delegate_to_member_id}（对方接收后使用其名下 CodexWeb）
                              </div>
                            ) : (
                              <select
                                data-testid={`wizard-agent-${b.branch_key}`}
                                value={b.target_agent_id || ''}
                                onChange={e => updateDraft(b.branch_key, {
                                  target_agent_id: e.target.value,
                                  llm_provider: '',
                                  llm_model: '',
                                  reasoning_effort: '',
                                })}
                              >
                                {(() => {
                                  const leadInst = instances.find(i => String(i.id) === targetAgentId);
                                  return (
                                    <option value="">
                                      跟随主控默认（{leadInst ? `[${leadInst.kind === 'external' ? '外部' : '托管'}] ${leadInst.name}` : '主控实例'}）
                                    </option>
                                  );
                                })()}
                                {instances.map(inst => (
                                  <option value={inst.id} key={inst.id}>
                                    [{inst.kind === 'external' ? '外部' : '托管'}] {inst.name}{inst.url ? ` (${inst.url})` : ''}
                                  </option>
                                ))}
                              </select>
                            )}
                          </Field>
                          {colleagues.length > 0 && (
                            <Field label="🤝 或委派给其他同事执行（A2A · 可选）">
                              <select
                                data-testid={`wizard-delegate-${b.branch_key}`}
                                value={b.delegate_to_member_id}
                                onChange={e => {
                                  const nextPrimary = e.target.value;
                                  updateDraft(b.branch_key, {
                                    delegate_to_member_id: nextPrimary,
                                    ...(nextPrimary ? { target_agent_id: '' } : {}),
                                    backup_delegates: nextPrimary
                                      ? b.backup_delegates.filter(bk => bk.member_id !== nextPrimary)
                                      : b.backup_delegates,
                                  });
                                }}
                              >
                                <option value="">自己执行（使用左侧所选 CodexWeb 实例）</option>
                                {colleagues.map(m => (
                                  <option key={m.id} value={m.id}>邀请同事：{m.name} (@{m.id})</option>
                                ))}
                              </select>
                            </Field>
                          )}
                        </div>
                        {b.delegate_to_member_id && (
                          <div className="tuning-form-grid" style={{ marginTop: 4 }}>
                            <Field label="协作方式">
                              <select
                                value={b.delegation_mode}
                                onChange={e => updateDraft(b.branch_key, { delegation_mode: e.target.value as 'assign' | 'transfer' })}
                              >
                                <option value="assign">派发执行（主控持续协同）</option>
                                <option value="transfer">转让子任务负责权</option>
                              </select>
                            </Field>
                            <Field label="委派交接说明（可选）">
                              <input
                                value={b.delegation_note}
                                onChange={e => updateDraft(b.branch_key, { delegation_note: e.target.value })}
                                placeholder="例如：请用你的外部/托管 CodexWeb 负责本分支并回报主控"
                              />
                            </Field>
                          </div>
                        )}
                        {b.delegate_to_member_id && (
                          <small className="muted">启动后自动向 @{b.delegate_to_member_id} 发出邀请；对方接收后仅开通服务端 A2A 协作通道（隐私隔离，他人不可直跳进入对方 CodexWeb）。</small>
                        )}
                      </div>
                    )}
                    <WizardSubtaskModelProjectFields
                      branch={b}
                      leadAgentId={targetAgentId}
                      leadCatalog={catalog}
                      customTemplates={customTemplates}
                      busy={busy}
                      onUpdate={patch => updateDraft(b.branch_key, patch)}
                    />
                    {b.role !== 'master' && (
                      <BackupDelegatePoolSection
                        allowSplit={b.allow_split}
                        maxSplits={b.max_splits}
                        backupDelegates={b.backup_delegates}
                        colleagues={colleagues}
                        primaryMemberId={b.delegate_to_member_id}
                        disabled={busy}
                        testIdPrefix={`wizard-branch-${b.branch_key}`}
                        onChangeAllowSplit={v => updateDraft(b.branch_key, { allow_split: v })}
                        onChangeMaxSplits={v => updateDraft(b.branch_key, { max_splits: v })}
                        onChangeBackups={next => updateDraft(b.branch_key, { backup_delegates: next })}
                      />
                    )}
                    <div>
                      <small className="muted" style={{ display: 'block', marginBottom: 4 }}>
                        绑定 Skills（实时读取自 CodexWeb，已选 {b.skills.length} 个）：
                      </small>
                      <div className="skill-picker">
                        {allSkillNames.length > 0 ? allSkillNames.map(name => {
                          const s = availSkills.find(x => String(x.name) === name);
                          const sel = b.skills.includes(name);
                          return (
                            <button
                              type="button"
                              key={name}
                              className={`skill-chip-btn${sel ? ' selected' : ''}`}
                              title={s?.description || name}
                              onClick={() => toggleSkill(b.branch_key, name)}
                            >
                              {sel ? '✓ ' : '+ '}{name}
                            </button>
                          );
                        }) : (
                          <small className="muted">当前项目暂无已扫描的 Skill</small>
                        )}
                      </div>
                    </div>
                    {b.role === 'master' && rulesEditorOpen && (
                      <div
                        className="lead-rules-editor"
                        data-testid="wizard-rules-editor-panel"
                        style={{ marginTop: 4 }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: '.82rem' }}>📜 主控默认下发规则与算力机数据落盘规范（可修改或末尾追加）</strong>
                          <button
                            type="button"
                            className="dag-mini-btn"
                            data-testid="wizard-rules-reset-btn"
                            onClick={() => {
                              setRulesTouched(false);
                              setStorageRootTouched(false);
                              if (defaultRulesQ.data?.remote_storage_root) setStorageRootText(String(defaultRulesQ.data.remote_storage_root));
                              if (defaultRulesQ.data?.orchestration_rules) setRulesText(String(defaultRulesQ.data.orchestration_rules));
                            }}
                          >
                            恢复默认模板
                          </button>
                        </div>
                        <small className="muted">
                          包含：纯托管自主 A2A（禁止弹窗等人工）、候选池自由切机与 0-Die 恶意占卡判定、禁止容器挂载误判、算力机统一目录落盘、优先分裂少卡/零卡子任务等规则；发起后点流程图 lead 可随时热更新并平滑通知子任务。
                        </small>
                        <Field label="远端算力机统一落盘根目录" hint="创建任务后 <任务号> 会自动替换为真实任务号，各子任务自动隔离至 <根目录>/<branch_key>/">
                          <input
                            value={storageRootText}
                            onChange={e => { setStorageRootText(e.target.value); setStorageRootTouched(true); }}
                            data-testid="wizard-storage-root-input"
                            className="mono"
                            placeholder="/data/tiankuan/AM-TASK-<任务号>-<英文名>-<lead拼音>"
                          />
                        </Field>
                        <Field label="主控默认规则正文">
                          <textarea
                            rows={10}
                            value={rulesText}
                            onChange={e => { setRulesText(e.target.value); setRulesTouched(true); }}
                            data-testid="wizard-rules-textarea"
                            style={{ fontFamily: 'ui-monospace, monospace', fontSize: '.78rem', lineHeight: 1.48 }}
                            placeholder="正在载入默认规则模板…"
                          />
                        </Field>
                      </div>
                    )}
                    {editingPresetKey === b.branch_key && (
                      <div style={{ display: 'grid', gap: 8, padding: 10, background: '#f7f5fc', borderRadius: 8, border: '1px solid #e3dcf4' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: '.82rem' }}>AGENTS.md 预设编辑器（{b.project_path}）</strong>
                          <select
                            value={b.agents_preset_mode}
                            style={{ height: 30, fontSize: '.78rem', width: 'auto' }}
                            onChange={e => updateDraft(b.branch_key, { agents_preset_mode: e.target.value as 'overlay' | 'project_write' })}
                          >
                            <option value="overlay">仅本次会话叠加态预设（不改动原 AGENTS.md）</option>
                            <option value="project_write">允许显式同步写入目标 CodexWeb 项目 AGENTS.md</option>
                          </select>
                        </div>
                        <textarea
                          rows={5}
                          value={b.agents_preset_text}
                          onChange={e => updateDraft(b.branch_key, { agents_preset_text: e.target.value })}
                          placeholder="此处可查看或微调该分支的 AGENTS.md 规则预设…"
                          style={{ fontFamily: 'ui-monospace, monospace', fontSize: '.78rem' }}
                        />
                        {b.agents_preset_mode === 'project_write' && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <small className="muted">{presetSaveMsg || '点击右侧按钮通过乐观锁 (SHA-256 revision) 写入该 CodexWeb 项目 AGENTS.md'}</small>
                            <button type="button" className="button" disabled={busy} onClick={() => void saveProjectAgentsMd(b)}>
                              写入项目 AGENTS.md
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Modular `+` Template Selector Drawer (3 Built-in Presets + Custom AM-* Templates) */}
              {templatePickerOpen && (
                <div
                  data-testid="wizard-template-picker"
                  style={{ display: 'grid', gap: 8, padding: 10, border: '1px dashed #bfb5ea', borderRadius: 10, background: '#faf8ff' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '.82rem', color: '#453482' }}>
                      + 选择模板添加子任务（已组装 {subtasksCountLabel(subtaskDrafts.length)}，也可仅由主控独立推进）
                    </strong>
                    <small className="muted">每次点击追加一个独立子任务实例，同模板可重复添加</small>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 }}>
                    {builtinTemplates.map(tpl => {
                      const needsImport = Boolean(tpl.requires_skill_import);
                      return (
                        <div
                          key={tpl.id}
                          data-testid={`tpl-card-${tpl.id}`}
                          style={{
                            padding: '9px 11px',
                            borderRadius: 8,
                            border: needsImport ? '1px dashed #d99b38' : '1px solid #d9d2f2',
                            background: needsImport ? '#fffcf5' : '#fff',
                            display: 'grid',
                            gap: 4,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                            <button
                              type="button"
                              data-testid={`add-tpl-${tpl.id}`}
                              disabled={drafts.length >= 12}
                              onClick={() => {
                                if (needsImport) setConfiguringPreset(tpl);
                                else addBranchFromTemplate(tpl);
                              }}
                              style={{ background: 'none', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', fontWeight: 700, fontSize: '.83rem', color: '#2b244d' }}
                            >
                              + {tpl.name}
                            </button>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                              {needsImport ? (
                                <span className="tuning-pill warn" data-testid={`tpl-import-badge-${tpl.id}`}>待首次导入 Skill</span>
                              ) : (
                                <>
                                  <span className="tuning-pill">默认预设</span>
                                  {tpl.requires_skill_import_by_default && (
                                    <button
                                      type="button"
                                      data-testid={`reconfig-tpl-${tpl.id}`}
                                      className="dag-mini-btn"
                                      style={{ fontSize: '.68rem', padding: '1px 5px' }}
                                      title="重新上传或替换该算子模板绑定的 Skills"
                                      onClick={() => setConfiguringPreset(tpl)}
                                    >
                                      更换 Skills
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                          <small className="muted" style={{ fontSize: '.74rem', lineHeight: 1.35 }}>{tpl.description}</small>
                          <small className="muted mono" style={{ fontSize: '.7rem' }}>
                            {needsImport
                              ? `${tpl.am_project_name} · 首次点选需导入 Skill（导入后永久复用）`
                              : `${tpl.am_project_name} · ${tpl.skills.length} Skills`}
                          </small>
                        </div>
                      );
                    })}
                    {customTemplates.map(tpl => (
                      <div
                        key={tpl.id}
                        data-testid={`tpl-card-${tpl.id}`}
                        style={{
                          padding: '9px 11px',
                          borderRadius: 8,
                          border: '1px solid #c9bdf2',
                          background: '#fff',
                          display: 'grid',
                          gap: 4,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            data-testid={`add-tpl-${tpl.id}`}
                            disabled={drafts.length >= 12}
                            onClick={() => addBranchFromTemplate(tpl)}
                            style={{ background: 'none', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', fontWeight: 700, fontSize: '.83rem', color: '#3b2886' }}
                          >
                            + {tpl.name}
                          </button>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <span className="tuning-pill overlay">自定义</span>
                            <button
                              type="button"
                              aria-label={`删除自定义模板 ${tpl.name}`}
                              data-testid={`delete-tpl-${tpl.id}`}
                              onClick={() => void onDeleteCustomTemplate(tpl)}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8f4040', fontSize: '.82rem', padding: '0 3px' }}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                        <small className="muted" style={{ fontSize: '.74rem', lineHeight: 1.35 }}>{tpl.description || '自定义协作模块模板'}</small>
                        <small className="muted mono" style={{ fontSize: '.7rem' }}>{tpl.am_project_name} · {tpl.skills.length} Skills</small>
                      </div>
                    ))}
                    <button
                      type="button"
                      data-testid="add-custom-tpl-card"
                      onClick={() => setCustomTplModalOpen(true)}
                      style={{
                        textAlign: 'left',
                        padding: '9px 11px',
                        borderRadius: 8,
                        border: '1px dashed #8c73dc',
                        background: '#f5f1ff',
                        cursor: 'pointer',
                        display: 'grid',
                        alignContent: 'center',
                        gap: 4,
                      }}
                    >
                      <strong style={{ fontSize: '.83rem', color: '#5335b8' }}>+ 新建自定义模板</strong>
                      <small className="muted" style={{ fontSize: '.74rem', lineHeight: 1.35 }}>
                        上传 Skill 或填仓库地址 + 编辑 AGENTS.md，自动在 CodexWeb 新建 AM- Project
                      </small>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Section 3: Independent Colleague Oversight & Harness-Aware First Turn Kickoff */}
            <div className="tuning-form-section">
              <div className="tuning-form-section-title">3. 独立同事监管（可选）与主控首轮启动联动</div>
              {colleagues.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: overseerMemberId ? '1.2fr 1fr 1.4fr' : '1fr', gap: 8, padding: '7px 9px', background: overseerMemberId ? '#f4f8ff' : '#fafafd', border: `1px solid ${overseerMemberId ? '#c7dafc' : '#e8e8f2'}`, borderRadius: 8 }}>
                  <Field label="🛡️ 邀请独立同事监管 Agent（可选 · 仅限其他同事账户）">
                    <select
                      data-testid="wizard-overseer-member"
                      value={overseerMemberId}
                      onChange={e => setOverseerMemberId(e.target.value)}
                    >
                      <option value="">暂不邀请（启动后也可随时在工作台「独立监管与对抗」中邀请）</option>
                      {colleagues.map(m => (
                        <option key={m.id} value={m.id}>邀请同事监管：{m.name} (@{m.id})</option>
                      ))}
                    </select>
                  </Field>
                  {overseerMemberId && (
                    <>
                      <Field label="监管范围">
                        <select value={overseerScope} onChange={e => setOverseerScope(e.target.value)}>
                          <option value="workflow">全工作流（推荐）</option>
                          {drafts.filter(d => d.enabled && d.role !== 'master' && d.delegate_to_member_id !== overseerMemberId).map(d => (
                            <option key={d.branch_key} value={d.branch_key}>{d.branch_key} · {d.title}</option>
                          ))}
                        </select>
                      </Field>
                      <Field label="重点审查方向（可选）">
                        <input value={overseerNote} onChange={e => setOverseerNote(e.target.value)} placeholder="例如：批判计划合理性、做对抗测试防虚高" />
                      </Field>
                    </>
                  )}
                </div>
              )}

              {leadHarness === 'dsh' ? (
                <label className="checkline" style={{ margin: 0 }} data-testid="wizard-kickoff-control">
                  <input type="checkbox" name="auto_kickoff" defaultChecked />
                  <span>启动后立即触发主控 DSH 按自然语言目标生成首轮执行计划并投影至 DSH 视图</span>
                </label>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {leadHarness === 'codex' ? (
                    <div className="tuning-pill harness-codex" data-testid="wizard-kickoff-hint" style={{ padding: '7px 10px', borderRadius: 8, whiteSpace: 'normal' }}>
                      主控已选 Codex：启动后将在 CodexWeb 的 Codex 视图创建主控会话并下发自然语言目标简报（不触发 DSH）
                    </div>
                  ) : (
                    <div className="tuning-pill harness-agy" data-testid="wizard-kickoff-hint" style={{ padding: '7px 10px', borderRadius: 8, whiteSpace: 'normal' }}>
                      主控已选 AGY：启动后将自动在 CodexWeb 的 AGY 视图创建主控会话、按所选模型/思考强度配置并下发自然语言目标简报（不触发 DSH）
                    </div>
                  )}
                  <label className="checkline" style={{ margin: 0 }} data-testid="wizard-autopatrol-control">
                    <input type="hidden" name="auto_patrol" value="off" />
                    <input type="checkbox" name="auto_patrol" value="on" defaultChecked />
                    <span>开启静默自动巡检与自主推进（主控长时间静默无进展时自动唤醒破局）</span>
                  </label>
                </div>
              )}
            </div>
            <ErrorMessage error={err} />
            </>
            )}
          </div>
          <div className="dialog-foot">
            <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
            <button type="submit" className="button primary" data-testid="wizard-submit-btn" disabled={busy || attUploading}>
              {attUploading
                ? '等待附件上传完成…'
                : busy
                  ? '正在启动…'
                  : wizardMode === 'dual_audit'
                    ? (dualAuditMode === 'colleague' ? '发起双核对抗审计并邀请同事' : '立即启动双核对抗审计')
                    : '发起任务并按 Harness 下发'}
            </button>
          </div>
        </form>
      </TuningModal>

      {(customTplModalOpen || configuringPreset) && (
        <CreateCustomTemplateModal
          targetAgentId={targetAgentId}
          cwSkills={cwSkills}
          modelsByHarness={modelsByHarness}
          presetTemplate={configuringPreset}
          onClose={() => { setCustomTplModalOpen(false); setConfiguringPreset(null); }}
          onCreated={(tpl, syncReport, autoAdd) => {
            const wasPreset = Boolean(configuringPreset);
            setCustomTplModalOpen(false);
            setConfiguringPreset(null);
            const installedN = Array.isArray(syncReport?.skills_installed) ? syncReport.skills_installed.length : 0;
            const overwrittenN = Array.isArray(syncReport?.skills_overwritten) ? syncReport.skills_overwritten.length : 0;
            setTplNotice(
              wasPreset
                ? `已为预设模板「${tpl.name}」导入 ${tpl.skills.length} 个 Skill 并同步至 ${tpl.project_path}（新装 ${installedN} / 更新 ${overwrittenN}），后续可直接点选复用`
                : `已创建自定义模板「${tpl.name}」并同步至 CodexWeb 目录 ${tpl.project_path}（新装 ${installedN} / 更新 ${overwrittenN} 个 Skills）`,
            );
            if (autoAdd) addBranchFromTemplate(tpl);
            void templatesQ.refetch();
            void catalogQ.refetch();
          }}
        />
      )}
    </>
  );
}

function subtasksCountLabel(n: number): string {
  return n === 0 ? '0 个子任务' : `${n} 个子任务`;
}
function AddBranchModal({
  wf,
  me,
  members = [],
  existingKeys = [],
  busy,
  onClose,
  onSubmitBranch,
}: {
  wf: Row;
  me?: Identity;
  members?: Row[];
  existingKeys?: string[];
  busy: boolean;
  onClose: () => void;
  onSubmitBranch: (spec: Record<string, unknown>) => Promise<void>;
}) {
  const targetAgentId = String(wf.target_agent_id || 'managed-default');
  const [branchAgentId, setBranchAgentId] = useState<string>('');
  const effectiveAddAgentId = branchAgentId || targetAgentId;
  const myAgentsQ = useData('/tuning/codexweb/instances', true, 5000);
  const myAgents: Row[] = myAgentsQ.data?.instances || [];
  const catalogQ = useData(`/tuning/codexweb/catalog?agent_id=${encodeURIComponent(effectiveAddAgentId)}`, true, 5000);
  const templatesQ = useData('/tuning/templates', true, 10000);
  const cwProjects: Row[] = catalogQ.data?.projects || [];
  const cwSkills: Row[] = catalogQ.data?.skills || [];
  const modelsByHarness: ModelsByHarness = catalogQ.data?.models_by_harness || {};
  const templates: TaskTemplate[] = Array.isArray(templatesQ.data?.templates) && templatesQ.data.templates.length
    ? templatesQ.data.templates
    : FALLBACK_BUILTIN_TEMPLATES;
  const colleagues = members.filter(m => String(m.id) !== String(me?.member?.id || ''));
  const nextDefaultKey = (() => {
    let n = 1;
    while (existingKeys.includes(`op-extra-${n}`)) n++;
    return `op-extra-${n}`;
  })();
  const [branchKey, setBranchKey] = useState(nextDefaultKey);
  const [title, setTitle] = useState('新增协作子任务模块');
  const [role, setRole] = useState<'framework' | 'operator' | 'verifier'>('framework');
  const [track, setTrack] = useState<'track_fast' | 'track_formal' | 'standalone_op'>('track_fast');
  const [harness, setHarness] = useState<'dsh' | 'codex' | 'agy'>('dsh');
  const [llmProvider, setLlmProvider] = useState('');
  const [llmModel, setLlmModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [projectPath, setProjectPath] = useState('projects/AM-推理框架调优');
  const [skills, setSkills] = useState<string[]>(['agent-led-inference-tuner']);
  const [configuringPreset, setConfiguringPreset] = useState<TaskTemplate | null>(null);
  const [agentsPresetText, setAgentsPresetText] = useState<string>('');
  const [designReady, setDesignReady] = useState<boolean>(true);
  const [delegateTo, setDelegateTo] = useState<string>('');
  const [delegateMode, setDelegateMode] = useState<'assign' | 'transfer'>('assign');
  const [delegateNote, setDelegateNote] = useState<string>('');
  const [allowSplit, setAllowSplit] = useState<boolean>(true);
  const [maxSplits, setMaxSplits] = useState<number>(2);
  const [backupDelegates, setBackupDelegates] = useState<BackupDelegateDraft[]>([]);
  const [scopeContract, setScopeContract] = useState<string>('');
  const [terminationCriteria, setTerminationCriteria] = useState<string>('');
  const [formErr, setFormErr] = useState<unknown>(null);

  function applyTemplate(tpl: TaskTemplate) {
    if (tpl.requires_skill_import) {
      setConfiguringPreset(tpl);
      return;
    }
    setBranchKey(allocateBranchKeyFromTemplate(tpl, existingKeys));
    setTitle(tpl.name);
    setRole(tpl.default_role || 'framework');
    setTrack(tpl.default_track || 'track_fast');
    setHarness(tpl.default_harness || 'dsh');
    setLlmProvider(tpl.default_llm_provider || '');
    setLlmModel(tpl.default_llm_model || '');
    setReasoningEffort(tpl.default_reasoning_effort || '');
    setProjectPath(tpl.project_path || `projects/${tpl.am_project_name}`);
    setSkills(Array.isArray(tpl.skills) && tpl.skills.length ? [...tpl.skills] : ['agent-led-inference-tuner']);
    setAgentsPresetText(tpl.agents_md_text || '');
    setDesignReady(tpl.design_ready !== false);
    setFormErr(null);
  }

  if (configuringPreset) {
    return (
      <CreateCustomTemplateModal
        targetAgentId={targetAgentId}
        cwSkills={cwSkills}
        modelsByHarness={modelsByHarness}
        presetTemplate={configuringPreset}
        onClose={() => setConfiguringPreset(null)}
        onCreated={(tpl, _syncReport, autoAdd) => {
          setConfiguringPreset(null);
          void templatesQ.refetch();
          void catalogQ.refetch();
          if (autoAdd) applyTemplate({ ...tpl, requires_skill_import: false });
        }}
      />
    );
  }

  return (
    <TuningModal title={`新增子任务节点 · TASK-${wf.task_number}`} ariaLabel="新增子任务节点" wide busy={busy} error={formErr} onClose={onClose}>
      <form noValidate onSubmit={async e => {
        e.preventDefault();
        setFormErr(null);
        const key = branchKey.trim();
        const t = title.trim();
        if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(key)) {
          setFormErr(new Error('子任务 Key 仅支持 2–32 位小写字母、数字、下划线或连字符，且须以字母/数字开头（例如 op-extra-1）'));
          return;
        }
        if (existingKeys.includes(key)) {
          setFormErr(new Error(`分支标识「${key}」已存在，请换一个唯一标识`));
          return;
        }
        if (!t) {
          setFormErr(new Error('请填写子任务名称'));
          return;
        }
        try {
          await onSubmitBranch({
            branch_key: key,
            title: t,
            role,
            track,
            harness,
            ...(llmProvider ? { llm_provider: llmProvider } : {}),
            ...(llmModel ? { llm_model: llmModel } : {}),
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            project_path: projectPath,
            skill_ref: skills[0] || 'agent-led-inference-tuner',
            skills: skills.length ? skills : ['agent-led-inference-tuner'],
            agents_preset_mode: 'overlay',
            agents_preset_text: agentsPresetText,
            design_ready: designReady && track !== 'track_formal' ? true : designReady,
            dies: [],
            allow_split: allowSplit,
            max_splits: maxSplits,
            scope_contract: scopeContract.trim(),
            termination_criteria: terminationCriteria.trim(),
            ...(backupDelegates.length > 0 ? {
              backup_delegates: backupDelegates
                .filter(bk => bk.member_id && bk.member_id !== delegateTo)
                .map(bk => ({ member_id: bk.member_id, note: (bk.note || '').trim() })),
            } : {}),
            ...(branchAgentId && !delegateTo ? { target_agent_id: branchAgentId } : {}),
            ...(delegateTo ? {
              delegate_to_member_id: delegateTo,
              delegation_mode: delegateMode,
              delegation_note: delegateNote.trim(),
            } : {}),
          });
        } catch (ex) {
          setFormErr(ex);
        }
      }}>
        <div className="dialog-body">
          <div style={{ display: 'grid', gap: 5, padding: '7px 9px', borderRadius: 8, background: '#faf8ff', border: '1px solid #e4dcf7' }}>
            <small className="muted" style={{ fontWeight: 600 }}>从模板快速填入（3 个默认预设 + 自定义 AM- 模板）：</small>
            <div className="tuning-tags">
              {templates.map(tpl => (
                <button
                  type="button"
                  key={tpl.id}
                  className="dag-mini-btn"
                  onClick={() => applyTemplate(tpl)}
                  title={`${tpl.am_project_name} · ${tpl.description || tpl.name}`}
                >
                  + {tpl.name}{tpl.requires_skill_import ? ' (待首次导入 Skill)' : tpl.is_builtin ? '' : ' (自定义)'}
                </button>
              ))}
            </div>
          </div>
          <div className="tuning-form-grid">
            <Field label="子任务 Key（小写字母/数字/连字符）" hint="示例：op-extra-1、fw-kvcache（禁止中文和空格）">
              <input value={branchKey} onChange={e => { setBranchKey(e.target.value); setFormErr(null); }} pattern="^[a-z0-9][a-z0-9_\-]{1,31}$" required />
            </Field>
            <Field label="子任务名称">
              <input value={title} onChange={e => setTitle(e.target.value)} required />
            </Field>
            <Field label="角色">
              <select value={role} onChange={e => setRole(e.target.value as 'framework' | 'operator' | 'verifier')}>
                <option value="operator">算子优化 (operator)</option>
                <option value="framework">推理框架 (framework)</option>
                <option value="verifier">独立验收 (verifier)</option>
              </select>
            </Field>
            <Field label="轨道">
              <select value={track} onChange={e => setTrack(e.target.value as 'track_fast' | 'track_formal' | 'standalone_op')}>
                <option value="track_fast">Track-Fast 沙箱原型</option>
                <option value="track_formal">Track-Formal 正式集成（需 DESIGN_READY）</option>
                <option value="standalone_op">独立算子线</option>
              </select>
            </Field>
            <Field label="执行 Harness">
              <select value={harness} onChange={e => {
                setHarness(e.target.value as 'dsh' | 'codex' | 'agy');
                setLlmProvider('');
                setLlmModel('');
                setReasoningEffort('');
              }}>
                <option value="dsh">DSH（仅投影至 /dsh）</option>
                <option value="codex">Codex（仅投影至 Codex）</option>
                <option value="agy">AGY（仅投影至 /agy）</option>
              </select>
            </Field>
            <Field label="执行 CodexWeb 实例" hint={delegateTo ? '已选择委派同事，将由对方接收时选择其 CodexWeb' : '默认跟随主控，也可指定自己名下其他托管/外部 CodexWeb'}>
              <select
                data-testid="add-branch-agent-select"
                value={delegateTo ? '' : branchAgentId}
                disabled={busy || Boolean(delegateTo)}
                onChange={e => {
                  setBranchAgentId(e.target.value);
                  setLlmProvider('');
                  setLlmModel('');
                  setReasoningEffort('');
                }}
              >
                <option value="">跟随主控默认（{wf.target_agent_name || '默认'}）</option>
                {myAgents.map(a => (
                  <option key={a.id} value={a.id} disabled={a.state !== 'ready'}>
                    {a.name} ({a.kind === 'managed' ? '托管容器' : '外部自建'} · {a.state === 'ready' ? '就绪' : a.state}){String(a.id) === targetAgentId ? ' [主控默认]' : ''}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="CodexWeb 项目目录">
              {cwProjects.length > 0 ? (
                <select value={projectPath} onChange={e => setProjectPath(e.target.value)}>
                  {cwProjects.map(p => <option value={p.path} key={p.id}>{p.name} ({p.path})</option>)}
                  {!cwProjects.some(p => p.path === projectPath) && <option value={projectPath}>{projectPath}</option>}
                </select>
              ) : (
                <input value={projectPath} onChange={e => setProjectPath(e.target.value)} />
              )}
            </Field>
          </div>
          <HarnessModelEffortPicker
            harness={harness}
            modelsByHarness={modelsByHarness}
            model={llmModel}
            effort={reasoningEffort}
            disabled={busy}
            testIdPrefix="add-branch-model"
            onChange={next => {
              setLlmProvider(next.llm_provider);
              setLlmModel(next.llm_model);
              setReasoningEffort(next.reasoning_effort);
            }}
          />
          <div>
            <small className="muted" style={{ display: 'block', marginBottom: 4 }}>绑定 Skills（已选 {skills.length} 个，将自动生成对应的 Skill 在线步骤流程图）：</small>
            <div className="skill-picker" style={{ maxHeight: 115 }}>
              {cwSkills.map(s => {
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
          {colleagues.length > 0 && (
            <div style={{ display: 'grid', gap: 6, padding: '8px 10px', background: delegateTo ? '#f6f2ff' : '#fafafd', border: `1px solid ${delegateTo ? '#cbbdf5' : '#e8e8f2'}`, borderRadius: 8 }}>
              <div style={{ display: 'grid', gridTemplateColumns: delegateTo ? '1.4fr 1fr' : '1fr', gap: 8 }}>
                <Field label="🤝 委派给同事执行（A2A · 可选）">
                  <select
                    data-testid="add-branch-delegate"
                    value={delegateTo}
                    onChange={e => {
                      const v = e.target.value;
                      setDelegateTo(v);
                      if (v) setBackupDelegates(prev => prev.filter(bk => bk.member_id !== v));
                    }}
                  >
                    <option value="">工作流主控自执行（不委派）</option>
                    {colleagues.map(m => (
                      <option key={m.id} value={m.id}>邀请同事：{m.name} (@{m.id})</option>
                    ))}
                  </select>
                </Field>
                {delegateTo && (
                  <Field label="协作方式">
                    <select value={delegateMode} onChange={e => setDelegateMode(e.target.value as 'assign' | 'transfer')}>
                      <option value="assign">派发执行（主控持续协同）</option>
                      <option value="transfer">转让子任务负责权</option>
                    </select>
                  </Field>
                )}
              </div>
              {delegateTo && (
                <input
                  value={delegateNote}
                  onChange={e => setDelegateNote(e.target.value)}
                  placeholder="委派说明（可选，例如：请用你的外部/托管 CodexWeb 协助完成本分支优化）"
                />
              )}
            </div>
          )}
          <div className="tuning-form-grid">
            <Field label="独占范围契约（可选·防并行冲突）">
              <input value={scopeContract} onChange={e => setScopeContract(e.target.value)} placeholder="例如：仅负责 TP8 Prefix Cache 路径调优" />
            </Field>
            <Field label="终止收敛条件（可选）">
              <input value={terminationCriteria} onChange={e => setTerminationCriteria(e.target.value)} placeholder="例如：吞吐达标或连续 2 轮无增益后汇报收敛" />
            </Field>
          </div>
          <BackupDelegatePoolSection
            allowSplit={allowSplit}
            maxSplits={maxSplits}
            backupDelegates={backupDelegates}
            colleagues={colleagues}
            primaryMemberId={delegateTo}
            disabled={busy}
            testIdPrefix="add-branch"
            onChangeAllowSplit={setAllowSplit}
            onChangeMaxSplits={setMaxSplits}
            onChangeBackups={setBackupDelegates}
          />
        </div>
        <div className="dialog-foot">
          <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="button primary" disabled={busy}>添加并下发子任务</button>
        </div>
      </form>
    </TuningModal>
  );
}

/** Layer 1 (/tuning): Clean Scannable Workflow Portfolio List + Dynamic Shared Compute Pool.
 *  Distinct from Layer 2 (/tuning/:id) which is the dedicated Graph-First Interactive Workbench. */
export function TuningListPage({ me }: { me: Identity }) {
  const cache = useQueryClient();
  const list = useData('/tuning/workflows', true, 4000);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  if (list.isPending) return <Loading />;
  if (list.error) return <ErrorMessage error={list.error} />;

  const workflows: Row[] = list.data?.workflows || [];
  const pool: Row[] = list.data?.die_pool || [];
  const resources: Row[] = list.data?.resources || [];
  const leaseHistory: Row[] = list.data?.lease_history || [];
  const orgMembersList: Row[] = list.data?.members || [];

  const activeWfCount = workflows.filter(w => ['running', 'waiting_review'].includes(w.status)).length;
  const runningNodes = workflows.reduce((acc, w) => acc + (w.branches || []).filter((b: Row) => b.status === 'running').length, 0);
  const idleNodes = workflows.reduce((acc, w) => acc + (w.branches || []).filter((b: Row) => b.status === 'idle').length, 0);
  const activeDies = pool.filter(d => d.state === 'active' || d.state === 'stopping').length;
  const quarantinedDies = pool.filter(d => d.state === 'quarantined').length;
  const reviewNeeded = workflows.filter(w => w.guardrail_state?.status !== 'healthy').length;

  async function onDeleteWorkflow(wf: Row) {
    if (!window.confirm(`确认删除/归档工作流「TASK-${wf.task_number} · ${wf.title}」并立即释放全部临时算力吗？`)) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/tuning/workflows/${wf.id}`, 'DELETE');
      await cache.invalidateQueries({ queryKey: ['hub'] });
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  // GPT Pro §二.1: Compact「待我处理」action queue — 0px when empty, 1-line clickable jump chips when items need human decision!
  type PendingAction = { key: string; severity: 'danger' | 'warn' | 'formal'; label: string; to: string };
  const pendingActions: PendingAction[] = [];
  for (const wf of workflows) {
    const wfPerms: Row = wf.permissions || {};
    const wfCanManage = wfPerms.can_manage_workflow !== false;
    const wfEditableSet = new Set<string>(Array.isArray(wfPerms.editable_branch_keys) ? wfPerms.editable_branch_keys.map(String) : []);
    const branches: Row[] = wf.branches || [];
    const openWaits: Row[] = wf.open_waits || [];
    const qDies = pool.filter(d => d.workflow_id === wf.id && d.state === 'quarantined').length;
    for (const b of branches) {
      const canActBranch = wfCanManage || wfEditableSet.has(String(b.branch_key));
      if (canActBranch && (b.status === 'quarantined' || (qDies > 0 && pool.some(d => d.workflow_id === wf.id && d.branch_key === b.branch_key && d.state === 'quarantined')))) {
        pendingActions.push({ key: `q-${wf.id}-${b.branch_key}`, severity: 'danger', label: `TASK-${wf.task_number} · ${b.branch_key} 隔离待核对放卡`, to: `/tuning/${wf.id}?focus=${encodeURIComponent(b.branch_key)}` });
      }
      if (canActBranch && (b.guardrail_review_pending || b.status === 'paused_guardrail')) {
        pendingActions.push({ key: `g-${wf.id}-${b.branch_key}`, severity: 'warn', label: `TASK-${wf.task_number} · ${b.branch_key} Token 守护待复核`, to: `/tuning/${wf.id}?focus=${encodeURIComponent(b.branch_key)}` });
      }
      if (wfCanManage && b.track === 'track_formal' && !b.design_ready && b.status === 'queued') {
        pendingActions.push({ key: `dr-${wf.id}-${b.branch_key}`, severity: 'formal', label: `TASK-${wf.task_number} · ${b.branch_key} 待确认 DESIGN_READY`, to: `/tuning/${wf.id}?focus=${encodeURIComponent(b.branch_key)}` });
      }
      const bkList: Row[] = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
      if (bkList.some(x => String(x?.member_id) === me.member.id && x?.status === 'pending_acceptance')) {
        pendingActions.push({
          key: `bk-${wf.id}-${b.branch_key}`,
          severity: 'formal',
          label: `📩 TASK-${wf.task_number} · ${b.branch_key} 邀请我加入并行备选执行池`,
          to: `/tuning/${wf.id}?focus=${encodeURIComponent(b.branch_key)}`,
        });
      }
    }
    const coSt = wf.closeout_state;
    const coStatus = String(coSt?.status || 'not_started');
    const coReceipt: Row | null = coSt?.last_dispatch_receipt || null;
    const coOwnerKey = String(coSt?.owner_branch_key || coReceipt?.branch_key || '');
    const coOwnerBranch = coOwnerKey ? branches.find(b => String(b.branch_key) === coOwnerKey) : null;
    const coBindOnly = String(coReceipt?.dispatch_capability || '') === 'bind_only_manual_start';
    const coDispatched = Boolean(coReceipt && (coReceipt.dispatch_id || coReceipt.acked_at || coReceipt.attempt));
    const coInProgressDispatched = coStatus === 'in_progress' && coDispatched && !coBindOnly;
    // T14: Judge closeout liveness strictly on the closeout owner branch & active closeout dispatch — NEVER let an unrelated running branch hide closeout pending!
    const coOwnerStatus = String(coSt?.owner_branch_status || coOwnerBranch?.status || '');
    const coOwnerActiveOrQueued = Boolean(
      coSt?.owner_has_active_closeout_dispatch === true
      || coSt?.owner_external_job_active === true
      || (coInProgressDispatched && ['running', 'waiting_answer'].includes(coOwnerStatus))
      || (coOwnerBranch && coInProgressDispatched && coOwnerBranch.session_active === true),
    );
    const coNeedsHumanDispatch = !coInProgressDispatched || !coOwnerActiveOrQueued;

    if (wf.status === 'running' && coSt?.oversight_hold && (wfCanManage || wfPerms.can_submit_oversight_message)) {
      pendingActions.push({
        key: `co-review-${wf.id}`, severity: 'formal', label: `TASK-${wf.task_number} 收尾待复核`,
        to: `/tuning/${wf.id}?tab=oversight`,
      });
    } else if (wfCanManage && wf.status === 'running' && wf.goal_evaluation?.met && coSt?.required_for_delivery && !coSt?.ready_for_delivery) {
      if (coBindOnly && coStatus === 'in_progress') {
        pendingActions.push({
          key: `co-${wf.id}`,
          severity: 'warn',
          label: `TASK-${wf.task_number} 收尾已绑定 ${coOwnerKey || '分支'}，待手动启动会话`,
          to: `/tuning/${wf.id}?closeout=1`,
        });
      } else if (coStatus === 'invalidated') {
        pendingActions.push({
          key: `co-${wf.id}`,
          severity: 'warn',
          label: `TASK-${wf.task_number} 旧收尾已失效，待重新派发收尾`,
          to: `/tuning/${wf.id}?closeout=1`,
        });
      } else if (coNeedsHumanDispatch) {
        pendingActions.push({
          key: `co-${wf.id}`,
          severity: 'formal',
          label: coStatus === 'in_progress'
            ? `TASK-${wf.task_number} 交付收尾中断/未派发 (${coSt.completed_steps || 0}/3)，点此处理`
            : `TASK-${wf.task_number} 目标已达标，待派发交付收尾`,
          to: `/tuning/${wf.id}?closeout=1`,
        });
      }
    } else if (wfCanManage && wf.status === 'running' && wf.goal_evaluation?.met && coSt?.status === 'completed' && !coSt?.oversight_hold && coSt?.ready_for_delivery) {
      pendingActions.push({
        key: `co-ready-${wf.id}`,
        severity: 'formal',
        label: `TASK-${wf.task_number} 收尾已完成 (${coSt.rounds_count || 0}轮)，待人工审阅验收`,
        to: `/tuning/${wf.id}?closeout=1`,
      });
    }
    if (wfCanManage && wf.status === 'waiting_review') {
      pendingActions.push({ key: `rev-${wf.id}`, severity: 'formal', label: `TASK-${wf.task_number} 待独立验收签收`, to: `/tuning/${wf.id}` });
    }
    for (const delItem of (wf.pending_delegations_for_me || []) as Row[]) {
      pendingActions.push({
        key: `del-${wf.id}-${delItem.branch_key}`,
        severity: 'formal',
        label: `📩 TASK-${wf.task_number} · ${delItem.branch_key} 待我接收并授权 CodexWeb`,
        to: `/tuning/${wf.id}?focus=${encodeURIComponent(delItem.branch_key)}`,
      });
    }
    for (const ovItem of (wf.pending_oversight_for_me || []) as Row[]) {
      pendingActions.push({
        key: `ov-${wf.id}-${ovItem.id}`,
        severity: 'formal',
        label: `🛡️ TASK-${wf.task_number} 邀请我接入独立监管 Agent`,
        to: `/tuning/${wf.id}?tab=oversight`,
      });
    }
    if (Number(wf.open_oversight_blockers_count || 0) > 0 && (wfCanManage || wfPerms.can_submit_oversight_message)) {
      pendingActions.push({
        key: `ovblk-${wf.id}`,
        severity: 'danger',
        label: `🛡️ TASK-${wf.task_number} 有 ${wf.open_oversight_blockers_count} 项监管阻断待整改复核`,
        to: `/tuning/${wf.id}?tab=oversight`,
      });
    }
    if (wfCanManage && wf.status === 'running' && wf.liveness?.state === 'stalled_no_workers') {
      pendingActions.push({
        key: `stall-${wf.id}`,
        severity: 'danger',
        label: `⚠️ TASK-${wf.task_number} 无活跃执行分支（已停摆，点此恢复）`,
        to: `/tuning/${wf.id}`,
      });
    }
    const actionableWaits = openWaits.filter(w => wfCanManage || wfEditableSet.has(String(w.to_branch)));
    const humanEscalations = actionableWaits.filter(w => String(w.to_branch) === 'human');
    const otherWaits = actionableWaits.filter(w => String(w.to_branch) !== 'human');
    if (humanEscalations.length > 0) {
      pendingActions.push({
        key: `w-human-${wf.id}`,
        severity: 'danger',
        label: `🚨 TASK-${wf.task_number} 有 ${humanEscalations.length} 项阻塞/熔断待人工确认`,
        to: `/tuning/${wf.id}?tab=waits`,
      });
    }
    if (otherWaits.length > 0) {
      pendingActions.push({ key: `w-${wf.id}`, severity: 'warn', label: `TASK-${wf.task_number} 有 ${otherWaits.length} 条跨分支提问待回复`, to: `/tuning/${wf.id}?tab=waits` });
    }
  }

  return (
    <section className="agents-page tuning-unified-home">
      <AgentsCompactSection
        toolbarMetrics={
          <>
            <span className="tuning-pill formal">活跃工作流 {activeWfCount}/{workflows.length}</span>
            <span className={`tuning-pill ${runningNodes > 0 ? 'overlay' : ''}`}>
              执行中 {runningNodes}{idleNodes > 0 ? ` · ${idleNodes} 待命` : ''}
            </span>
            <span className={`tuning-pill ${quarantinedDies > 0 ? 'danger' : activeDies > 0 ? 'overlay' : ''}`}>
              借卡 {activeDies}/{pool.length}{quarantinedDies > 0 ? ` · 冻结 ${quarantinedDies}` : ''}
            </span>
            <span className={`tuning-pill ${reviewNeeded > 0 ? 'warn' : 'overlay'}`}>
              守护 {reviewNeeded > 0 ? `${reviewNeeded} 待复核` : '健康'}
            </span>
          </>
        }
        primaryAction={
          <button type="button" className="button small primary" data-testid="launch-task-btn" onClick={() => setWizardOpen(true)}>
            <Icon name="plus" /> 发起任务
          </button>
        }
      />

      {pendingActions.length > 0 && (
        <div className="pending-actions-bar" data-testid="pending-actions-bar" role="region" aria-label="待我处理事项">
          <strong className="pending-actions-title">待我处理 ({pendingActions.length})</strong>
          <div className="pending-actions-chips">
            {pendingActions.slice(0, 6).map(item => (
              <button
                key={item.key}
                type="button"
                className={`tuning-pill pending-chip ${item.severity}`}
                onClick={() => go(item.to)}
              >
                {item.label} →
              </button>
            ))}
            {pendingActions.length > 6 && (
              <span className="muted" style={{ fontSize: '.74rem' }}>+{pendingActions.length - 6} 项</span>
            )}
          </div>
        </div>
      )}

      <ErrorMessage error={err} />

      <Panel title={`A2A协作任务 (${workflows.length})`}>
        {workflows.length === 0 ? (
          <Empty title="还没有 A2A协作任务" description="点击右上角「发起任务」以自然语言目标与模块模板开始编排。" />
        ) : (
          <div className="wf-list-stack" data-testid="workflow-portfolio-list">
            {workflows.map(wf => {
              const wfPerms: Row = wf.permissions || {};
              const wfAccessRole = String(wfPerms.access_role || 'full');
              const wfCanDelete = wfPerms.can_delete_workflow === true;
              const obj = wf.objective_json || {};
              const best = currentCandidate(wf);
              const branches: Row[] = wf.branches || [];
              const liveDies = pool.filter(d => d.workflow_id === wf.id && d.state === 'active').length;
              const qDies = pool.filter(d => d.workflow_id === wf.id && d.state === 'quarantined').length;
              const sDies = pool.filter(d => d.workflow_id === wf.id && d.state === 'stopping').length;
              const hasQuarantined = qDies > 0 || sDies > 0 || branches.some(b => b.status === 'quarantined');
              const totalHandoffs = branches.reduce((acc, b) => acc + (Array.isArray(b.handoff_history_json) ? b.handoff_history_json.length : 0), 0);
              return (
                <article className="wf-list-row" key={wf.id} data-testid={`wf-row-${wf.task_number}`}>
                  <div className="wf-list-row-top">
                    <div className="wf-list-main">
                      <div className="wf-list-title-line">
                        <span className="tuning-pill formal">AM·TASK-{wf.task_number}</span>
                        {obj.workflow_mode === 'dual_audit' && (
                          <span className="tuning-pill overlay" data-testid={`wf-mode-${wf.task_number}`}>
                            {obj.dual_loop?.mode === 'peer_goal_steer'
                              ? `⚔️ 双核协同 · 目标模式${obj.dual_loop?.exchange_count ? ` · 互发 ${obj.dual_loop.exchange_count} 次` : ''}`
                              : `⚔️ 双核对抗审计 · 第 ${obj.dual_loop?.round || 1}/${obj.dual_loop?.max_rounds || 5} 轮`}
                          </span>
                        )}
                        {wf.status === 'running' && obj.workflow_mode !== 'dual_audit' && wf.liveness?.state === 'stalled_no_workers' ? (
                          <span className="tuning-pill danger" data-testid={`wf-liveness-${wf.task_number}`}>⚠️ 无活跃分支·已停摆</span>
                        ) : wf.status === 'running' && obj.workflow_mode !== 'dual_audit' && wf.liveness?.state === 'idle_no_sessions' ? (
                          <span className="tuning-pill warn" data-testid={`wf-liveness-${wf.task_number}`}>⏸️ 全员待命·0 会话运行</span>
                        ) : (
                          <Badge value={wf.status === 'completed' ? 'accepted' : wf.status === 'waiting_review' ? 'in_review' : wf.status === 'paused' ? 'blocked' : 'in_progress'} />
                        )}
                        {wfAccessRole === 'overseer' && (
                          <span className="tuning-pill" data-testid={`wf-role-${wf.task_number}`}>🛡️ 独立监管 · 只读</span>
                        )}
                        {wfAccessRole === 'assignee' && (
                          <span className="tuning-pill formal" data-testid={`wf-role-${wf.task_number}`}>
                            {obj.workflow_mode === 'dual_audit'
                              ? `⚔️ 双核审计方${(wfPerms.owned_branch_keys || []).includes('audit') ? '' : ' (待接收)'}`
                              : `👤 子任务协作${(wfPerms.owned_branch_keys || []).length ? ` (${wfPerms.owned_branch_keys.join(',')})` : ' (待接收)'}`}
                          </span>
                        )}
                        {wfAccessRole === 'assignee_overseer' && (
                          <span className="tuning-pill formal" data-testid={`wf-role-${wf.task_number}`}>👤 子任务协作 + 🛡️ 监管</span>
                        )}
                        {wfAccessRole === 'member_sidechat' && (
                          <span className="tuning-pill overlay" data-testid={`wf-role-${wf.task_number}`}>💬 只读 + 问进展</span>
                        )}
                        {wfAccessRole === 'member_readonly' && (
                          <span className="tuning-pill" data-testid={`wf-role-${wf.task_number}`}>👁️ 只读权限</span>
                        )}
                        <h3><Link to={`/tuning/${wf.id}`}>{wf.title}</Link></h3>
                      </div>
                      <div className="wf-list-meta-line">
                        <span className={`tuning-pill ${wf.target_agent_kind === 'external' ? 'ext' : ''}`}>
                          {wf.target_agent_kind === 'external' ? '外部' : '托管'} · {wf.target_agent_name || '默认'}
                        </span>
                        <span className="tuning-pill">{STAGE_LABELS[wf.stage] || wf.stage}</span>
                        {wf.closeout_state?.status === 'completed' && !wf.closeout_state?.oversight_hold && (
                          <span className="tuning-pill overlay">收尾完成 ({wf.closeout_state.rounds_count}轮)</span>
                        )}
                        {wf.status === 'running' && wf.goal_evaluation?.met && wf.closeout_state?.required_for_delivery && !wf.closeout_state?.ready_for_delivery && (
                          <span
                            className={`tuning-pill ${wf.closeout_state?.oversight_hold ? 'warn' : wf.closeout_state?.status === 'in_progress' && wf.closeout_state?.last_dispatch_receipt ? 'formal' : 'warn'}`}
                            data-testid={`wf-closeout-pill-${wf.task_number}`}
                            title={String(wf.closeout_state?.last_dispatch_receipt?.summary || (wf.closeout_state?.status === 'in_progress' ? '交付收尾执行中' : '等待派发交付收尾'))}
                          >
                            {wf.closeout_state?.oversight_hold
                              ? '收尾待复核'
                              : wf.closeout_state?.status === 'in_progress'
                                ? `收尾${wf.closeout_state?.last_dispatch_receipt ? '执行中' : '中'} ${wf.closeout_state.completed_steps}/3${wf.closeout_state?.owner_branch_key ? ` · ${wf.closeout_state.owner_branch_key}` : ''}`
                                : wf.closeout_state?.status === 'invalidated'
                                  ? '旧收尾已失效'
                                  : '待交付收尾'}
                          </span>
                        )}
                        {qDies > 0 && <span className="tuning-pill danger">隔离冻结 {qDies} 卡</span>}
                        {sDies > 0 && <span className="tuning-pill warn">停机中 {sDies} 卡</span>}
                        {liveDies > 0 ? <span className="tuning-pill overlay">借用 {liveDies} 卡</span>
                          : qDies + sDies === 0 && <span className="tuning-pill">当前未借卡</span>}
                        <span className="tuning-pill" title={`执行 ${fmtTokens(wf.guardrail_state?.execution_tokens ?? wf.guardrail_state?.total_tokens)} · 监管 ${fmtTokens(wf.guardrail_state?.oversight_tokens ?? 0)} · 重试/作废 ${fmtTokens(wf.guardrail_state?.retry_tokens ?? 0)}（无硬上限）`}>
                          Token {fmtTokens(wf.guardrail_state?.total_tokens)}
                          {Number(wf.guardrail_state?.oversight_tokens || 0) > 0 ? ` (含监管 ${fmtTokens(wf.guardrail_state?.oversight_tokens)})` : ''}
                        </span>
                        {totalHandoffs > 0 && <span className="tuning-pill warn">切流 ×{totalHandoffs}</span>}
                        <small className="muted">
                          {String(wf.model_name || '').startsWith('自动探测')
                            ? `目标模式 · 自动探测环境`
                            : `${wf.model_name} · ${wf.framework_name}`}
                          {' '}· v{wf.objective_version} · {chineseDate(wf.updated_at)}
                        </small>
                      </div>
                    </div>
                    <div className="wf-list-actions">
                      <Link to={`/tuning/${wf.id}`} className="button small primary">进入流程图工作台 →</Link>
                      <Link to={`/tasks/${wf.task_id}`} className="button small">TASK-{wf.task_number}</Link>
                      {wfCanDelete && (
                        <button
                          type="button"
                          className="button small subtle-danger"
                          disabled={busy || hasQuarantined}
                          onClick={() => void onDeleteWorkflow(wf)}
                          title={hasQuarantined ? '存在未核对放卡的隔离分支/冻结卡位，请先进入工作台执行「核对放卡」后再删除' : '删除并释放所有临时算力'}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="wf-list-row-mid">
                    {obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null ? (
                      <div className="wf-kpi-strip">
                        <span>TTFT <b data-value={best.ttft_ms} title={String(best.ttft_ms ?? '暂无')}>{fmtNum(best.ttft_ms, 'ms')}</b> <small className="muted">/ ≤{fmtNum(obj.ttft_ms, 'ms')}</small></span>
                        <span>TPOT <b data-value={best.tpot_ms} title={String(best.tpot_ms ?? '暂无')}>{fmtNum(best.tpot_ms, 'ms')}</b> <small className="muted">/ ≤{fmtNum(obj.tpot_ms, 'ms')}</small></span>
                        <span>TPS <b data-value={best.throughput_tps} title={String(best.throughput_tps ?? '暂无')}>{fmtNum(best.throughput_tps)}</b> <small className="muted">/ ≥{fmtNum(obj.throughput_tps)}</small></span>
                        <span>精度 <b>{best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未过' : '待测'}</b></span>
                      </div>
                    ) : (
                      <div className="wf-kpi-strip" style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 460 }} title={String(obj.goal_prompt || wf.title)}>
                          🎯 目标：<b>{String(obj.goal_prompt || wf.title)}</b>
                        </span>
                        <span>核验 <b>{best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未过' : '待核验'}</b></span>
                      </div>
                    )}

                    <div className="wf-mini-branches" aria-label="子任务在线状态速览">
                      {branches.map(b => {
                        const st = stepSummary(b);
                        const h = (b.harness || 'dsh').toUpperCase();
                        return (
                          <button
                            type="button"
                            key={b.id}
                            className={`wf-mini-chip status-${b.status}`}
                            onClick={() => go(`/tuning/${wf.id}?focus=${encodeURIComponent(b.branch_key)}`)}
                            title={`直达工作台并聚焦 ${b.branch_key}：${b.title}`}
                          >
                            <span className={`dag-dot ${b.status}`} />
                            <strong>{b.branch_key}</strong>
                            <span className="muted">{h}</span>
                            <span className="muted">· {st.total ? st.text : branchStatus(b)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <DynamicResourcePoolPanel resources={resources} pool={pool} leaseHistory={leaseHistory} />

      {wizardOpen && (
        <LaunchWorkflowWizard me={me} resources={resources} pool={pool} members={orgMembersList} onClose={() => setWizardOpen(false)} />
      )}
    </section>
  );
}

function ObjectiveAndPoolModal({
  wf,
  obj,
  cands,
  resources,
  baseVer,
  reloadNonce,
  busy,
  error,
  onClose,
  onReloadLatest,
  onValidationError,
  onSubmitControl,
}: {
  wf: Row;
  obj: Row;
  cands: Row[];
  resources: Row[];
  baseVer: number;
  reloadNonce: number;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onReloadLatest: () => void;
  onValidationError: (err: Error) => void;
  onSubmitControl: (body: Record<string, unknown>, okMsg: string) => Promise<unknown>;
}) {
  const remoteChanged = Number(wf.objective_version || 1) !== baseVer;
  const hadNumericObj = obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null;
  const resKey = (r: Row) => String(r.id || r.resource_id || r.label || r.node);

  const initialSelectedKeys = useMemo(() => {
    const out = new Set<string>();
    for (const c of cands) {
      const matched = resources.find(r =>
        (c.resource_id && String(r.id) === String(c.resource_id))
        || (c.label && String(r.label) === String(c.label))
        || (!c.resource_id && !c.label && c.node && String(r.node) === String(c.node)),
      );
      if (matched) out.add(resKey(matched));
      else out.add(resKey(c));
    }
    return [...out];
  }, [cands, resources, reloadNonce]);

  const [goalPrompt, setGoalPrompt] = useState(String(obj.goal_prompt || ''));
  const [goalAtts, setGoalAtts] = useState<GoalAttachmentItem[]>(() => normalizeGoalAttachments(obj.goal_attachments));
  const [attUploading, setAttUploading] = useState(false);
  const [ttftRaw, setTtftRaw] = useState(obj.ttft_ms != null ? String(obj.ttft_ms) : '');
  const [tpotRaw, setTpotRaw] = useState(obj.tpot_ms != null ? String(obj.tpot_ms) : '');
  const [tpsRaw, setTpsRaw] = useState(obj.throughput_tps != null ? String(obj.throughput_tps) : '');
  const [accuracyGate, setAccuracyGate] = useState(String(obj.accuracy_gate || ''));
  const [reason, setReason] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>(initialSelectedKeys);
  const [poolSearch, setPoolSearch] = useState('');

  const initialAtts = useMemo(() => normalizeGoalAttachments(obj.goal_attachments), [baseVer, reloadNonce, JSON.stringify(obj.goal_attachments || [])]);

  useEffect(() => {
    setGoalPrompt(String(obj.goal_prompt || ''));
    setGoalAtts(initialAtts);
    setTtftRaw(obj.ttft_ms != null ? String(obj.ttft_ms) : '');
    setTpotRaw(obj.tpot_ms != null ? String(obj.tpot_ms) : '');
    setTpsRaw(obj.throughput_tps != null ? String(obj.throughput_tps) : '');
    setAccuracyGate(String(obj.accuracy_gate || ''));
    setSelectedKeys(initialSelectedKeys);
  }, [baseVer, reloadNonce]);

  const normNumStr = (v: unknown) => (v != null && String(v).trim() !== '' ? String(Number(v)) : '');
  const objectiveChanged =
    goalPrompt.trim() !== String(obj.goal_prompt || '').trim()
    || (ttftRaw.trim() ? normNumStr(ttftRaw) : '') !== normNumStr(obj.ttft_ms)
    || (tpotRaw.trim() ? normNumStr(tpotRaw) : '') !== normNumStr(obj.tpot_ms)
    || (tpsRaw.trim() ? normNumStr(tpsRaw) : '') !== normNumStr(obj.throughput_tps)
    || (accuracyGate.trim() !== String(obj.accuracy_gate || '').trim());

  const initialKeySig = [...initialSelectedKeys].sort().join('|');
  const currentKeySig = [...new Set(selectedKeys)].sort().join('|');
  const poolChanged = initialKeySig !== currentKeySig;
  const attachmentsChanged = goalAttachmentsSignature(initialAtts) !== goalAttachmentsSignature(goalAtts);

  const chipGroups = useMemo(() => {
    const s = new Set<string>();
    for (const r of resources) {
      if (r.chip) s.add(String(r.chip));
    }
    return [...s];
  }, [resources]);

  const filteredResources = useMemo(() => {
    const q = poolSearch.trim().toLowerCase();
    if (!q) return resources;
    return resources.filter(r =>
      String(r.label || '').toLowerCase().includes(q)
      || String(r.node || '').toLowerCase().includes(q)
      || String(r.chip || '').toLowerCase().includes(q),
    );
  }, [resources, poolSearch]);

  function toggleResource(k: string) {
    setSelectedKeys(prev => (prev.includes(k) ? prev.filter(x => x !== k) : [...prev, k]));
  }

  function buildChosenResources(): Row[] {
    const selectedSet = new Set(selectedKeys);
    const out: Row[] = [];
    const seen = new Set<string>();
    for (const r of resources) {
      const k = resKey(r);
      if (!selectedSet.has(k)) continue;
      seen.add(k);
      out.push({
        resource_id: String(r.id),
        label: String(r.label || r.node),
        node: String(r.node),
        chip: String(r.chip || ''),
        cards: Array.isArray(r.cards) ? r.cards.map(String) : [],
      });
    }
    for (const c of cands) {
      const k = resKey(c);
      if (selectedSet.has(k) && !seen.has(k)) {
        out.push({
          ...(c.resource_id ? { resource_id: String(c.resource_id) } : {}),
          label: String(c.label || c.node),
          node: String(c.node),
          ...(c.chip ? { chip: String(c.chip) } : {}),
          cards: Array.isArray(c.cards) ? c.cards.map(String) : [],
        });
      }
    }
    return out;
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (attUploading) {
      onValidationError(new Error('交接附件正在上传中，请稍候完成后再保存'));
      return;
    }
    const chosenCands = buildChosenResources();

    // Case 1a: ONLY attachments changed -> hot-sync attachments WITHOUT bumping objective version or invalidating scores!
    if (!objectiveChanged && !poolChanged && attachmentsChanged) {
      void onSubmitControl(
        {
          action: 'update_goal_attachments',
          goal_attachments: toGoalAttachmentPayload(goalAtts),
        },
        `交接附件已更新为 ${goalAtts.length} 份并同步至主控工作区（不影响既有目标与有效成绩）`,
      ).catch(() => {});
      return;
    }

    // Case 1b: ONLY candidate compute pool (and optionally attachments) changed -> update WITHOUT bumping objective version!
    if (!objectiveChanged && poolChanged) {
      void (async () => {
        if (attachmentsChanged) {
          await onSubmitControl(
            { action: 'update_goal_attachments', goal_attachments: toGoalAttachmentPayload(goalAtts) },
            `交接附件已更新为 ${goalAtts.length} 份`,
          );
        }
        await onSubmitControl(
          {
            action: 'update_candidate_resources',
            candidate_resources: chosenCands,
            reason: reason.trim() || `在工作流中调整候选算力池为 ${chosenCands.length} 台`,
          },
          attachmentsChanged
            ? `已同步交接附件 (${goalAtts.length} 份) 且候选算力池更新为 ${chosenCands.length} 台`
            : `候选算力池已更新为 ${chosenCands.length} 台（未变更目标，既有实验成绩保持有效）`,
        );
      })().catch(() => {});
      return;
    }

    // Case 2: Objective changed (optionally together with candidate pool & attachments)
    const nextGoalPrompt = goalPrompt.trim();
    const parseOpt = (s: string, maxVal: number) => {
      const clean = s.trim();
      if (!clean) return null;
      const v = Number(clean);
      if (!Number.isFinite(v) || v <= 0 || v > maxVal) return NaN;
      return v;
    };
    const ttft = parseOpt(ttftRaw, 1_000_000);
    const tpot = parseOpt(tpotRaw, 1_000_000);
    const tps = parseOpt(tpsRaw, 10_000_000);
    if (Number.isNaN(ttft) || Number.isNaN(tpot) || Number.isNaN(tps)) {
      onValidationError(new Error('若填写量化目标，必须为有限正数（TTFT/TPOT ≤ 1,000,000 ms，吞吐 ≤ 10,000,000 tok/s）'));
      return;
    }
    if (ttft == null && tpot == null && tps == null && nextGoalPrompt.length < 4) {
      onValidationError(new Error('请填写自然语言任务目标（至少 4 字）或至少一项量化验收指标'));
      return;
    }
    void onSubmitControl(
      {
        action: 'change_objective',
        expected_version: baseVer,
        reason: reason.trim() || '目标策略或验收口径更新，要求重新验证',
        objective: {
          goal_prompt: nextGoalPrompt,
          ...(attachmentsChanged ? { goal_attachments: toGoalAttachmentPayload(goalAtts) } : {}),
          ...(ttft != null ? { ttft_ms: ttft } : {}),
          ...(tpot != null ? { tpot_ms: tpot } : {}),
          ...(tps != null ? { throughput_tps: tps } : {}),
          accuracy_gate: accuracyGate.trim() || String(obj.accuracy_gate || '按自然语言任务目标与交付证据核验'),
          custom_notes: '',
        },
        ...(poolChanged ? { candidate_resources: chosenCands } : {}),
      },
      poolChanged
        ? `目标已升级至 v${baseVer + 1} 且候选算力池已同步为 ${chosenCands.length} 台`
        : '目标已更新，旧成绩与旧局部签收已自动失效并同步任务状态',
    ).catch(() => {});
  }

  const submitLabel = attUploading
    ? '附件上传中…'
    : !objectiveChanged && !poolChanged && attachmentsChanged
      ? `保存交接附件（${goalAtts.length} 份）`
      : !objectiveChanged && poolChanged
        ? (attachmentsChanged ? `保存交接附件与算力池（${selectedKeys.length} 台）` : `保存候选算力池（${selectedKeys.length} 台）`)
        : objectiveChanged && poolChanged
          ? '变更目标并更新算力池'
          : '确认变更目标';

  return (
    <TuningModal
      title={`目标与候选算力池配置（当前 v${baseVer}${remoteChanged ? ` · 线上已变更为 v${wf.objective_version}` : ''}）`}
      ariaLabel="修改任务目标与候选算力池"
      wide
      busy={busy}
      error={error}
      onClose={onClose}
    >
      <form data-testid="objective-pool-modal-form" onSubmit={handleSubmit}>
        <div className="dialog-body" style={{ display: 'grid', gap: 12 }}>
          {remoteChanged && (
            <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px', whiteSpace: 'normal' }}>
              检测到其他窗口已将目标更新至 v{wf.objective_version}。当前草稿仍基于 v{baseVer}，若修改目标直接提交将被 409 拦截；点击左下角可载入最新线上数值。
            </div>
          )}

          {!objectiveChanged && (poolChanged || attachmentsChanged) ? (
            <div className="tuning-pill overlay" data-testid="pool-only-change-notice" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }}>
              ✅ 当前仅调整{attachmentsChanged ? `交接附件（${goalAtts.length} 份）` : ''}{attachmentsChanged && poolChanged ? '与' : ''}{poolChanged ? `候选算力池（${selectedKeys.length} 台）` : ''}：不升级目标版本、不作废已跑出的有效成绩，保存后将自动同步至主控工作区并通知主控。
            </div>
          ) : objectiveChanged ? (
            <div className="tuning-pill warn" data-testid="objective-change-notice" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }}>
              ⚠️ 检测到任务目标变更：提交后将升级至 <b>v{baseVer + 1}</b>，旧目标成绩与旧局部签收将标记失效并通知分支按新目标重新验证{poolChanged ? `（同时更新候选算力池为 ${selectedKeys.length} 台）` : ''}。
            </div>
          ) : (
            <small className="muted">可在此自由修改任务目标（修改目标将升级版本）、查看/补充交接附件，或单独勾选/取消候选算力池节点（仅调整附件/算力池不影响当前成绩）。</small>
          )}

          <div className="tuning-form-section" style={{ margin: 0 }}>
            <div className="tuning-form-section-title">
              <span>1. 任务目标与验收口径（v{baseVer}）</span>
            </div>
            <div className="field">
              <b>自然语言任务目标与指令（目标模式）</b>
              <div className="goal-prompt-composer">
                <textarea
                  name="goal_prompt"
                  rows={5}
                  value={goalPrompt}
                  onChange={e => setGoalPrompt(e.target.value)}
                  placeholder="自由描述任务目标、测试口径、验收预期与约束…"
                  style={{ fontFamily: 'var(--mono, monospace)', fontSize: '.8rem', lineHeight: 1.5 }}
                />
                <GoalAttachmentsBar
                  items={goalAtts}
                  onChange={setGoalAtts}
                  disabled={busy}
                  onUploadingChange={setAttUploading}
                  testIdPrefix="objective-modal-att"
                  compactHint="点击下载已入库交接附件，或拖拽/点击补充新附件（热同步至主控，不作废有效成绩）"
                />
              </div>
            </div>
            <details open={hadNumericObj} style={{ border: '1px solid #ece8f6', borderRadius: 8, padding: '7px 10px', background: '#fafafe' }}>
              <summary style={{ cursor: 'pointer', fontSize: '.79rem', fontWeight: 600, color: '#4c4570' }}>
                附加量化阈值（TTFT / TPOT / 吞吐 · {hadNumericObj ? '已设定' : '选填'}）
              </summary>
              <div className="tuning-form-grid" style={{ marginTop: 8 }}>
                <Field label={`TTFT 目标 (ms${hadNumericObj ? '' : ' · 选填'})`}>
                  <input name="ttft_ms" type="number" step="any" min="0.1" max="1000000" value={ttftRaw} onChange={e => setTtftRaw(e.target.value)} required={hadNumericObj} placeholder="选填" />
                </Field>
                <Field label={`TPOT 目标 (ms${hadNumericObj ? '' : ' · 选填'})`}>
                  <input name="tpot_ms" type="number" step="any" min="0.1" max="1000000" value={tpotRaw} onChange={e => setTpotRaw(e.target.value)} required={hadNumericObj} placeholder="选填" />
                </Field>
                <Field label={`吞吐目标 (tok/s${hadNumericObj ? '' : ' · 选填'})`}>
                  <input name="throughput_tps" type="number" step="any" min="0.1" max="10000000" value={tpsRaw} onChange={e => setTpsRaw(e.target.value)} required={hadNumericObj} placeholder="选填" />
                </Field>
                <Field label="精度/交付门禁说明">
                  <input name="accuracy_gate" value={accuracyGate} onChange={e => setAccuracyGate(e.target.value)} placeholder="按自然语言任务目标与交付证据核验" />
                </Field>
              </div>
            </details>
          </div>

          <div className="tuning-form-section" style={{ margin: 0 }} data-testid="objective-modal-pool-section">
            <div className="tuning-form-section-title" style={{ flexWrap: 'wrap', gap: 6 }}>
              <span>2. 候选算力池选择（已选 <b>{selectedKeys.length}</b> / {resources.length} 台）</span>
              <div className="row-actions" style={{ gap: 4 }}>
                <input
                  type="search"
                  value={poolSearch}
                  onChange={e => setPoolSearch(e.target.value)}
                  placeholder="筛选节点名 / 芯片…"
                  data-testid="objective-pool-search"
                  style={{ height: 26, fontSize: '.76rem', width: 150, padding: '2px 8px' }}
                />
                {chipGroups.map(chip => (
                  <button
                    key={chip}
                    type="button"
                    className="dag-mini-btn"
                    onClick={() => {
                      const chipKeys = resources.filter(r => String(r.chip || '') === chip).map(resKey);
                      setSelectedKeys(prev => [...new Set([...prev, ...chipKeys])]);
                    }}
                  >
                    +全选 {chip}
                  </button>
                ))}
                <button
                  type="button"
                  className="dag-mini-btn"
                  onClick={() => setSelectedKeys(resources.map(resKey))}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="dag-mini-btn"
                  onClick={() => setSelectedKeys([])}
                >
                  清空
                </button>
              </div>
            </div>
            {resources.length === 0 ? (
              <div className="muted" style={{ fontSize: '.8rem' }}>当前暂无已登记的计算资源节点，可先在「计算资源」页登记。</div>
            ) : (
              <div className="cand-pool-grid" style={{ maxHeight: 220, overflowY: 'auto' }} data-testid="objective-pool-grid">
                {filteredResources.map(r => {
                  const k = resKey(r);
                  const checked = selectedKeys.includes(k);
                  return (
                    <label className={`cand-pool-item${checked ? ' checked' : ''}`} key={k} data-testid={`pool-opt-${r.label || r.node}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        style={{ width: 'auto', marginTop: 2 }}
                        onChange={() => toggleResource(k)}
                      />
                      <div style={{ minWidth: 0 }}>
                        <strong>{r.label}</strong>
                        <div className="muted mono" style={{ fontSize: '.73rem' }}>
                          {r.chip || r.node} · 空闲 {r.idle_dies}/{r.total_dies} 卡
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <Field label="变更原因（选填，留空自动生成）">
            <input name="reason" value={reason} onChange={e => setReason(e.target.value)} placeholder="例如：补充空闲 910C 节点 / 调整压测口径或目标阈值" />
          </Field>
        </div>

        <div className="dialog-foot">
          <div className="row-actions">
            {remoteChanged && (
              <button type="button" className="button" disabled={busy} onClick={onReloadLatest}>
                载入线上 v{wf.objective_version} 数值（重置表单）
              </button>
            )}
          </div>
          <div className="row-actions">
            <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
            <button
              type="submit"
              className="button primary"
              data-testid="objective-pool-submit-btn"
              disabled={busy || attUploading || (!objectiveChanged && !poolChanged && !attachmentsChanged)}
            >
              {submitLabel}
            </button>
          </div>
        </div>
      </form>
    </TuningModal>
  );
}

/** Layer 2 (/tuning/:id): Clean Flow-Graph-First Workbench.
 *  - Single-screen centerpiece: Macro Workflow Logic Graph with inline Harness switch + Edit button right on each node.
 *  - Clicking any node opens a compact modal showing ONLY Progress Summary + Subtask Online Skill Flow Graph.
 *  - Below the graph: ONE compact tabbed strip (Experiments / Q&A / Logs / Shared Pool) — zero multi-screen vertical clutter! */
export function TuningDetailPage({ me, id }: { me: Identity; id: string }) {
  const cache = useQueryClient();
  const detail = useData(`/tuning/workflows/${id}`, true, 2500);
  const urlTabParam = new URLSearchParams(window.location.search).get('tab');
  const validTab = (t: string | null): t is 'overview' | 'experiments' | 'decisions' | 'oversight' | 'waits' | 'logs' | 'pool' =>
    t === 'overview' || t === 'experiments' || t === 'decisions' || t === 'oversight' || t === 'waits' || t === 'logs' || t === 'pool';
  const [bottomTab, setBottomTab] = useState<'overview' | 'experiments' | 'decisions' | 'oversight' | 'waits' | 'logs' | 'pool'>(() => {
    return validTab(urlTabParam) ? urlTabParam : 'overview';
  });
  const selectBottomTab = (next: 'overview' | 'experiments' | 'decisions' | 'oversight' | 'waits' | 'logs' | 'pool') => {
    setBottomTab(next);
  };
  const [branchFilter, setBranchFilter] = useState<string>('all');
  const [eventKindFilter, setEventKindFilter] = useState<'all' | 'milestone' | 'lifecycle' | 'collab' | 'dispatch' | 'compute' | 'oversight'>('all');
  const [bottomExpanded, setBottomExpanded] = useState<boolean>(false);
  const [expScopeFilter, setExpScopeFilter] = useState<'all' | 'formal' | 'other'>('all');
  const [highlightMetric, setHighlightMetric] = useState<null | 'ttft' | 'tpot' | 'tps' | 'accuracy'>(null);
  const [inspectBranchKey, setInspectBranchKey] = useState<string | null>(() => {
    const q = new URLSearchParams(window.location.search).get('focus');
    return q || null;
  });
  const [inspectOpenDelegation, setInspectOpenDelegation] = useState<boolean>(false);
  const [inspectInitialTab, setInspectInitialTab] = useState<'overview' | 'timeline' | 'waits' | 'rules'>('overview');
  const [closeoutOpen, setCloseoutOpen] = useState<boolean>(() => new URLSearchParams(window.location.search).get('closeout') === '1');
  const [editBranchKey, setEditBranchKey] = useState<string | null>(null);
  const [handoffReq, setHandoffReq] = useState<null | { branchKey: string; targetHarness: 'dsh' | 'codex' | 'agy' }>(null);
  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState<unknown>(null);
  const [modalErr, setModalErr] = useState<unknown>(null);
  const [notice, setNotice] = useState<string>('');
  const [modal, setModal] = useState<null | { kind: string; branch_key?: string; baseVersion?: number; baseSubmissionId?: string; baseEpoch?: number; reloadNonce?: number; candidateId?: string }>(null);
  const [waitDrafts, setWaitDrafts] = useState<Record<string, string>>({});
  const [waitArtifactDrafts, setWaitArtifactDrafts] = useState<Record<string, string>>({});
  const [msIncludeMetric, setMsIncludeMetric] = useState<'no' | 'yes'>('no');
  const [msAccuracy, setMsAccuracy] = useState<'' | 'yes' | 'no'>('');
  const [waiveConfirmSnap, setWaiveConfirmSnap] = useState<null | { verifiedCount: number; fingerprint: string }>(null);
  const [selectedReportId, setSelectedReportId] = useState<string>('');
  const [showNewerDelta, setShowNewerDelta] = useState<boolean>(false);

  useEffect(() => {
    setBottomExpanded(false);
    setSelectedReportId('');
    setShowNewerDelta(false);
  }, [id]);

  const anyOverlayModalOpen = Boolean(modal || inspectBranchKey || editBranchKey || handoffReq || closeoutOpen);
  useEffect(() => {
    if (!bottomExpanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !anyOverlayModalOpen) setBottomExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [bottomExpanded, anyOverlayModalOpen]);

  function openModal(next: null | { kind: string; branch_key?: string; baseVersion?: number; baseSubmissionId?: string; baseEpoch?: number; reloadNonce?: number; candidateId?: string }) {
    setModalErr(null);
    if (next?.kind === 'waive_accept') {
      setWaiveConfirmSnap(null);
    }
    if (next?.kind === 'milestone') {
      setMsIncludeMetric('no');
      setMsAccuracy('');
      const wfNow = detail.data?.workflow;
      const brNow = (detail.data?.branches || []).find((b: Row) => b.branch_key === next.branch_key);
      setModal({
        ...next,
        baseVersion: next.baseVersion ?? Number(wfNow?.objective_version || 1),
        baseEpoch: next.baseEpoch ?? (brNow ? Number(brNow.epoch || 1) : 1),
      });
      return;
    }
    setModal(next);
  }

  if (detail.isPending) return <Loading />;
  if (detail.error) return <ErrorMessage error={detail.error} />;

  const wf: Row = detail.data.workflow;
  const perms: Row = detail.data.permissions || wf.permissions || {};
  const canManageWorkflow = perms.can_manage_workflow === true;
  const editableBranchKeys: string[] = Array.isArray(perms.editable_branch_keys) ? perms.editable_branch_keys.map(String) : [];
  const pendingDelegateBranchKeys: string[] = Array.isArray(perms.pending_delegate_branch_keys) ? perms.pending_delegate_branch_keys.map(String) : [];
  const ownedBranchKeys: string[] = Array.isArray(perms.owned_branch_keys) ? perms.owned_branch_keys.map(String) : [];
  const editableBranchSet = new Set<string>(editableBranchKeys);
  const pendingDelegateBranchSet = new Set<string>(pendingDelegateBranchKeys);
  const canEditBranch = (bk?: string | null) => canManageWorkflow || (Boolean(bk) && editableBranchSet.has(String(bk)));
  const canInteractBranchDelegation = (bk?: string | null) => canManageWorkflow || (Boolean(bk) && (editableBranchSet.has(String(bk)) || pendingDelegateBranchSet.has(String(bk))));
  const accessRole = String(perms.access_role || (canManageWorkflow ? 'full' : 'none'));
  const isOverseerOnly = accessRole === 'overseer';
  const isMemberReadOnly = accessRole === 'member_readonly';
  const isMemberSideChat = accessRole === 'member_sidechat';
  const isNonEditingObserver = isOverseerOnly || isMemberReadOnly || isMemberSideChat;
  const canAskCrossBranch = canManageWorkflow || editableBranchSet.size > 0;
  const branches: Row[] = detail.data.branches || [];
  const events: Row[] = detail.data.events || [];
  const waits: Row[] = detail.data.waits || [];
  const experiments: Row[] = detail.data.experiments || [];
  const dispatches: Row[] = detail.data.dispatches || [];
  const pool: Row[] = detail.data.die_pool || [];
  const resources: Row[] = detail.data.resources || [];
  const leaseHistory: Row[] = detail.data.lease_history || [];
  const goalEval: Row = detail.data.goal_evaluation || { met: false, reasons: [] };
  const closeoutState: Row = detail.data.closeout_state || { status: 'not_started', required_for_delivery: false, ready_for_delivery: false, completed_steps: 0, total_steps: 3, rounds_count: 0 };
  const overseers: Row[] = detail.data.overseers || [];
  const oversightFindings: Row[] = detail.data.oversight_findings || [];
  const openOversightBlockers: Row[] = detail.data.open_oversight_blockers || [];
  const orgMembers: Row[] = detail.data.members || [];
  const obj = wf.objective_json || {};
  const best = currentCandidate(wf);
  const gState = wf.guardrail_state || { status: 'healthy', total_tokens: 0, hard_token_cutoff: null };
  const cands: Row[] = Array.isArray(wf.candidate_resources_json) ? wf.candidate_resources_json : [];

  const inspectedBranch = inspectBranchKey ? branches.find(b => b.branch_key === inspectBranchKey) || null : null;
  const editingBranch = editBranchKey ? branches.find(b => b.branch_key === editBranchKey) || null : null;
  const handoffBranch = handoffReq ? branches.find(b => b.branch_key === handoffReq.branchKey) || null : null;
  const withWaits = (branch: Row) => ({
    ...branch, has_open_waits: waits.some(w => w.status === 'open' && w.from_branch === branch.branch_key),
  });
  const matchesEventKindFilter = (ev: Row) => {
    if (eventKindFilter === 'all') return true;
    const k = String(ev.kind || '');
    if (eventKindFilter === 'milestone') return k === 'milestone' || k === 'partial_accepted' || k === 'design_ready';
    if (eventKindFilter === 'lifecycle') return k.includes('pause') || k.includes('resume') || k.includes('objective') || k.includes('rules') || k.includes('delivery') || k.includes('closeout') || k.includes('waiver') || k.includes('guardrail') || k === 'workflow_created';
    if (eventKindFilter === 'collab') return k.includes('question') || k.includes('answered') || k.includes('delegate') || k.includes('handoff');
    if (eventKindFilter === 'dispatch') return k.includes('dispatch') || k.includes('dsh_');
    if (eventKindFilter === 'compute') return k.includes('resource') || k.includes('compute_env') || k.includes('split') || k.includes('terminated') || k.includes('quarantine') || k.includes('reconcil');
    if (eventKindFilter === 'oversight') return k.includes('oversight');
    return true;
  };
  const filteredEvents = events.filter(e => (branchFilter === 'all' || e.branch_key === branchFilter) && matchesEventKindFilter(e));
  const hasValidWaiver = Boolean(wf.waiver_json && wf.waiver_json.objective_version === wf.objective_version);

  async function runControl(body: Record<string, unknown>, okMsg: string, opts?: { inModal?: boolean }) {
    setBusy(true);
    setActionErr(null);
    if (opts?.inModal) setModalErr(null);
    setNotice('');
    try {
      const res = await api(`/tuning/workflows/${id}/control`, 'POST', body);
      await cache.invalidateQueries({ queryKey: ['hub'] });
      if (body.action === 'complete_closeout') {
        const submitted = res?.workflow?.status === 'waiting_review' && Boolean(res?.delivery?.submission_id);
        const pending = res?.auto_submit_deferred === true || res?.closeout_state?.oversight_hold === true;
        setNotice(submitted
          ? '已创建送审单，等待独立审核'
          : pending
            ? '收尾材料已保存，尚未送审。请在「独立监管与对抗」核对进度，复核通过后点击「提交验收」。'
            : '已保存收尾结果，尚未送审。');
      } else if (body.action === 'switch_overseer_runtime' && res && typeof res === 'object') {
        const targetH = HARNESS_LABELS[String(body.harness || '')] || String(body.harness || '');
        const modelSuffix = body.llm_model ? ` (${String(body.llm_model)})` : '';
        if (res.review_triggered) {
          setNotice(`已切换监管通道为 ${targetH}${modelSuffix} 并已唤起新一轮审查`);
        } else if (res.review_deferred_reason === 'workflow_paused' || wf.status === 'paused') {
          setNotice(`已切换监管通道为 ${targetH}${modelSuffix}（工作流已暂停，暂未派发新审查，恢复运行后生效）`);
        } else if (res.review_deferred_reason) {
          setNotice(`已切换监管通道为 ${targetH}${modelSuffix}（未立即派发审查：${String(res.review_deferred_reason)}）`);
        } else {
          setNotice(`已切换监管通道为 ${targetH}${modelSuffix}`);
        }
      } else {
        setNotice(okMsg);
      }
      setModal(null);
      setModalErr(null);
      return res;
    } catch (e) {
      if (opts?.inModal) setModalErr(e);
      else setActionErr(e);
      throw e;
    } finally {
      setBusy(false);
    }
  }

  async function runMilestone(body: Record<string, unknown>, okMsg: string) {
    setBusy(true);
    setActionErr(null);
    setModalErr(null);
    setNotice('');
    try {
      await api(`/tuning/workflows/${id}/milestone`, 'POST', body);
      await cache.invalidateQueries({ queryKey: ['hub'] });
      setNotice(okMsg);
      setModal(null);
      setModalErr(null);
    } catch (e) {
      setModalErr(e);
    } finally {
      setBusy(false);
    }
  }

  if (obj.workflow_mode === 'dual_audit') {
    return (
      <DualAuditWorkbench
        me={me}
        wf={wf}
        branches={branches}
        events={events}
        members={orgMembers}
        pool={pool}
        busy={busy}
        notice={notice}
        actionErr={actionErr}
        canManageWorkflow={canManageWorkflow}
        canDeleteWorkflow={perms.can_delete_workflow === true}
        onRunControl={async (body, okMsg) => runControl(body, okMsg)}
        onDeleteWorkflow={async () => {
          if (!window.confirm(`确认删除双核对抗审计任务 AM·TASK-${wf.task_number}（${wf.title}）？`)) return;
          setBusy(true);
          try {
            await api(`/tuning/workflows/${wf.id}`, 'DELETE');
            await cache.invalidateQueries({ queryKey: ['hub'] });
            go('/agents');
          } catch (e) {
            setActionErr(e);
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }

  return (
    <section className="tuning-detail-page">
      <PageHead
        title={wf.title}
        desc={String(wf.model_name || '').startsWith('自动探测')
          ? `A2A 目标模式 · 自动探测环境 · 归属项目 ${wf.project_name}`
          : `${wf.model_name} · ${wf.framework_name} · 归属项目 ${wf.project_name}`}
        action={
          <div className="row-actions">
            {canManageWorkflow ? (
              <>
                {wf.status === 'paused' ? (
                  <button type="button" className="button primary" disabled={busy} onClick={() => void runControl({ action: 'resume', reason: '经人工明确授权恢复工作流' }, '工作流已恢复运行').catch(() => {})}>
                    恢复运行
                  </button>
                ) : wf.status === 'running' ? (
                  <button type="button" className="button" disabled={busy} onClick={() => void runControl({ action: 'force_pause', reason: '用户手动强停并归还共享算力' }, '工作流已暂停，卡位归还情况见共享算力池').catch(() => {})}>
                    强停并放卡
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  data-testid="open-permissions-btn"
                  title="配置群组成员的只读与问进展权限（修改目标可直接点击左侧任务目标卡片）"
                  onClick={() => openModal({ kind: 'member_permissions' })}
                >
                  权限配置{Array.isArray(wf.member_permissions) && wf.member_permissions.length > 0 ? ` (${wf.member_permissions.length})` : ''}
                </button>
                {['running', 'paused'].includes(wf.status) && (
                  <>
                    <button
                      type="button"
                      className="button"
                      disabled={busy}
                      data-testid="cost-guard-open-btn"
                      title="配置长上下文自动瘦身轮换阈值、收益平台期止损提醒与轮次上限"
                      onClick={() => openModal({ kind: 'cost_guard' })}
                    >
                      ⚙️ 省Token/止损
                    </button>
                    <button
                      type="button"
                      className="button"
                      style={{ borderColor: '#dc2626', color: '#b91c1c', background: '#fef2f2' }}
                      disabled={busy}
                      data-testid="force-closeout-open-btn"
                      title="一键中止全部探索分支、锁定当前最优候选，选择直接结项（0 Token）或仅跑 1 轮洁净封版打包"
                      onClick={() => openModal({ kind: 'force_closeout', candidateId: String(gState?.plateau_alert?.best_candidate?.experiment_id || best?.experiment_id || '') })}
                    >
                      🛑 强制封版收尾
                    </button>
                  </>
                )}
                <button type="button" className="button" disabled={busy} onClick={() => openModal({ kind: 'waive_accept', baseVersion: Number(wf.objective_version || 1) })}>人工豁免</button>
                {wf.status === 'running' && (goalEval.met || hasValidWaiver || (closeoutState.status && closeoutState.status !== 'not_started')) && (
                  <button
                    type="button"
                    className={`button ${goalEval.met && closeoutState.required_for_delivery && !closeoutState.ready_for_delivery ? 'primary' : ''}`}
                    disabled={busy}
                    data-testid="open-closeout-btn"
                    onClick={() => setCloseoutOpen(true)}
                  >
                    {closeoutState.status === 'completed' ? '查看收尾' : '交付收尾'}
                  </button>
                )}
                {wf.status === 'running' && (
                  <button
                    type="button"
                    className={`button ${goalEval.met && closeoutState.required_for_delivery && !closeoutState.ready_for_delivery ? '' : 'primary'}`}
                    disabled={busy || closeoutState.oversight_hold}
                    title={closeoutState.oversight_hold ? '收尾仍待复核，请查看独立监管与对抗' : undefined}
                    onClick={() => void runControl({ action: 'submit_delivery', summary: '提请独立审核当前目标、实验和收尾记录' }, '已提交独立验收申请').catch(() => {})}
                  >
                    提交验收
                  </button>
                )}
                {wf.status === 'waiting_review' && (
                  <>
                    <button
                      type="button"
                      className="button"
                      disabled={busy}
                      onClick={() => void runControl({
                        action: 'withdraw_delivery',
                        expected_submission_id: String(wf.delivery_review_json?.submission_id || ''),
                        expected_objective_version: Number(wf.objective_version || 1),
                        reason: '操作者主动撤回待审送审单以继续调优',
                      }, '已撤回待审送审单，工作流与团队任务已同步恢复运行').catch(() => {})}
                    >
                      撤回送审
                    </button>
                    <button type="button" className="button primary" disabled={busy} onClick={() => openModal({ kind: 'delivery_review', baseVersion: Number(wf.objective_version || 1), baseSubmissionId: String(wf.delivery_review_json?.submission_id || '') })}>
                      独立审核签收
                    </button>
                  </>
                )}
              </>
            ) : isOverseerOnly ? (
              <>
                <span className="tuning-pill" data-testid="wf-access-role-badge">
                  🛡️ 独立监管只读模式 · 不可操作流程图或暂停/恢复
                </span>
                <button
                  type="button"
                  className="button primary"
                  data-testid="goto-oversight-btn"
                  onClick={() => {
                    selectBottomTab('oversight');
                    document.querySelector('[data-testid="tab-oversight"]')?.scrollIntoView({ block: 'center' });
                  }}
                >
                  前往独立监管发消息 →
                </button>
              </>
            ) : isMemberSideChat ? (
              <span className="tuning-pill overlay" data-testid="wf-access-role-badge">
                💬 只读 + 问进展权限 · 可查看进展、预览文件并向各分支侧聊提问
              </span>
            ) : isMemberReadOnly ? (
              <span className="tuning-pill" data-testid="wf-access-role-badge">
                👁️ 只读权限 · 仅可查看任务进展、日志与文件预览
              </span>
            ) : (
              <span className="tuning-pill formal" data-testid="wf-access-role-badge">
                👤 协作执行视角 · 仅可编辑归属子任务{ownedBranchKeys.length ? `（${ownedBranchKeys.join('、')}）` : '（待接收委派）'}
              </span>
            )}
          </div>
        }
      />

      {notice && <div className="notice-ok" role="status" style={{ marginBottom: 6 }}>{notice}</div>}
      <ErrorMessage error={actionErr} />

      {/* 1-Line Result-First KPI Gap Ribbon & 3-Dimension Status (Execution · Goal · Review) */}
      {(() => {
        const rawBest = wf.current_best_json || {};
        const bestStale = Boolean(rawBest.stale_for_objective) || (rawBest.objective_version != null && Number(rawBest.objective_version) !== Number(wf.objective_version));
        const reopenableAuto = !goalEval.met
          ? branches.filter(b => b.status === 'cancelled' && b.runtime_context_json?.cancel_reason === 'goal_achieved')
          : [];
        const usageLimitedBranches = branches.filter(b => {
          if (['cancelled', 'completed'].includes(String(b.status || ''))) return false;
          const ul = b.runtime_context_json?.usage_limit_alert;
          return Boolean(
            ul?.active === true
            && (!ul.session_id || String(ul.session_id) === String(b.session_id || ''))
            && (!ul.harness || String(ul.harness) === String(b.harness || ''))
            && (!ul.target_agent_id || String(ul.target_agent_id) === String(b.target_agent_id || wf.target_agent_id || '')),
          );
        });
        const dr = wf.delivery_review_json || null;
        const ttftGap = best.ttft_ms != null && obj.ttft_ms != null ? Number(best.ttft_ms) - Number(obj.ttft_ms) : null;
        const tpotGap = best.tpot_ms != null && obj.tpot_ms != null ? Number(best.tpot_ms) - Number(obj.tpot_ms) : null;
        const tpsGap = best.throughput_tps != null && obj.throughput_tps != null ? Number(best.throughput_tps) - Number(obj.throughput_tps) : null;
        const runningCnt = branches.filter(b => b.status === 'running').length;
        const waitingCnt = branches.filter(b => b.status === 'waiting_answer').length;
        const quarantinedCnt = branches.filter(b => b.status === 'quarantined').length;
        const livenessState = String(wf.liveness?.state || '');
        const execPill = quarantinedCnt > 0
          ? { cls: 'danger', text: `隔离冻结 (${quarantinedCnt})` }
          : wf.status === 'paused'
            ? { cls: 'warn', text: '已暂停' }
            : livenessState === 'stalled_no_workers'
              ? { cls: 'danger', text: '⚠️ 无活跃执行分支（已停摆）' }
              : runningCnt > 0
                ? { cls: 'fast', text: `会话执行中 (${runningCnt})` }
                : Number(wf.liveness?.pending_dispatches || 0) > 0
                  ? { cls: 'fast', text: `派单启动中 (${wf.liveness.pending_dispatches})` }
                  : waitingCnt > 0
                    ? { cls: 'warn', text: `等待回复 (${waitingCnt})` }
                    : wf.status === 'completed'
                      ? { cls: 'overlay', text: '已完结' }
                      : livenessState === 'idle_no_sessions'
                        ? { cls: 'warn', text: '⏸️ 全员待命（0 会话运行）' }
                        : { cls: '', text: '会话待命' };
        const focusMetric = (m: 'ttft' | 'tpot' | 'tps' | 'accuracy') => {
          selectBottomTab('experiments');
          setHighlightMetric(prev => (prev === m ? null : m));
        };
        return (
          <>
            <div className="wb-kpi-ribbon">
              <div className="wb-kpi-items">
                {obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null ? (
                  <>
                    <button
                      type="button"
                      className={`wb-kpi-btn ${highlightMetric === 'ttft' ? 'active' : ''}`}
                      onClick={() => focusMetric('ttft')}
                      title="点击在「实验对照」中高亮 TTFT 变化"
                    >
                      TTFT <b data-value={best.ttft_ms} title={String(best.ttft_ms ?? '暂无')}>{fmtNum(best.ttft_ms, 'ms')}</b> <small className="muted">/ ≤{fmtNum(obj.ttft_ms, 'ms')}</small>
                      {ttftGap != null && (
                        <em className={`kpi-gap ${ttftGap <= 0 ? 'pass' : 'miss'}`}>
                          {ttftGap <= 0 ? '达标' : `+${fmtNum(ttftGap)}ms`}
                        </em>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`wb-kpi-btn ${highlightMetric === 'tpot' ? 'active' : ''}`}
                      onClick={() => focusMetric('tpot')}
                      title="点击在「实验对照」中高亮 TPOT 变化"
                    >
                      TPOT <b data-value={best.tpot_ms} title={String(best.tpot_ms ?? '暂无')}>{fmtNum(best.tpot_ms, 'ms')}</b> <small className="muted">/ ≤{fmtNum(obj.tpot_ms, 'ms')}</small>
                      {tpotGap != null && (
                        <em className={`kpi-gap ${tpotGap <= 0 ? 'pass' : 'miss'}`}>
                          {tpotGap <= 0 ? '达标' : `+${fmtNum(tpotGap)}ms`}
                        </em>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`wb-kpi-btn ${highlightMetric === 'tps' ? 'active' : ''}`}
                      onClick={() => focusMetric('tps')}
                      title="点击在「实验对照」中高亮吞吐变化"
                    >
                      TPS <b data-value={best.throughput_tps} title={String(best.throughput_tps ?? '暂无')}>{fmtNum(best.throughput_tps)}</b> <small className="muted">/ ≥{fmtNum(obj.throughput_tps)}</small>
                      {tpsGap != null && (
                        <em className={`kpi-gap ${tpsGap >= 0 ? 'pass' : 'miss'}`}>
                          {tpsGap >= 0 ? '达标' : `${fmtNum(tpsGap)}`}
                        </em>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`wb-kpi-btn ${highlightMetric === 'accuracy' ? 'active' : ''}`}
                      onClick={() => focusMetric('accuracy')}
                      title="点击查看各实验精度验证情况"
                    >
                      精度 <b className={best.accuracy_ok === true ? 'kpi-ok-txt' : best.accuracy_ok === false ? 'kpi-miss-txt' : ''}>{best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未过' : '待测'}</b>
                    </button>
                  </>
                ) : (
                  <>
                    <span className="wb-kpi-btn" data-testid="kpi-goal-prompt" title={String(obj.goal_prompt || wf.title)} style={{ maxWidth: 520, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'default' }}>
                      🎯 <b>{String(obj.goal_prompt || wf.title)}</b>
                    </span>
                    <button
                      type="button"
                      className={`wb-kpi-btn ${highlightMetric === 'accuracy' ? 'active' : ''}`}
                      onClick={() => focusMetric('accuracy')}
                    >
                      交付核验 <b className={best.accuracy_ok === true ? 'kpi-ok-txt' : best.accuracy_ok === false ? 'kpi-miss-txt' : ''}>{best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未过' : '待核验'}</b>
                    </button>
                  </>
                )}
                {(() => {
                  const ledger = detail.data.token_ledger || gState || {};
                  const totTok = Number(ledger.total_tokens ?? gState.total_tokens ?? 0);
                  const execTok = Number(ledger.execution_tokens ?? totTok);
                  const ovTok = Number(ledger.oversight_tokens ?? gState.oversight_tokens ?? 0);
                  const hasBd = Boolean(ledger.has_breakdown);
                  const netTok = ledger.billable_net_tokens != null ? Number(ledger.billable_net_tokens) : null;
                  const cachePct = ledger.cache_hit_ratio != null ? `${(Number(ledger.cache_hit_ratio) * 100).toFixed(1)}%` : null;
                  const branchTip = Array.isArray(ledger.by_branch) && ledger.by_branch.length
                    ? `\n分项：${ledger.by_branch.map((x: Row) => `${x.branch_key} ${fmtTokens(x.tokens)}`).join(' · ')}`
                    : '';
                  const tip = `真实累计总 Token ${fmtTokens(totTok)}（执行 ${fmtTokens(execTok)} + 监管 ${fmtTokens(ovTok)}）${hasBd && netTok != null ? `\n非缓存净耗 ${fmtTokens(netTok)}（新输入 ${fmtTokens(ledger.uncached_input_tokens)} + 输出 ${fmtTokens(ledger.output_tokens)}） · 缓存命中 ${fmtTokens(ledger.cached_input_tokens)}${cachePct ? ` (${cachePct})` : ''}` : ''}${Number(ledger.retry_tokens || 0) > 0 ? `\n含重试/作废 ${fmtTokens(ledger.retry_tokens)}` : ''}${branchTip}`;
                  return (
                    <span
                      className="wb-kpi-token"
                      data-testid="kpi-token-ledger"
                      title={tip}
                    >
                      Token <b>{fmtTokens(totTok)}</b>{' '}
                      <small className="muted">
                        (
                        {hasBd && netTok != null ? `净耗 ${fmtTokens(netTok)}${cachePct ? ` · 缓存 ${cachePct}` : ''} · ` : ''}
                        {ovTok > 0 ? `执行 ${fmtTokens(execTok)} · 监管 ${fmtTokens(ovTok)}` : '无硬上限'}
                        )
                      </small>
                      {Number(ledger.unconfirmed_count || gState.unconfirmed_count || 0) > 0 && (
                        <small style={{ color: '#b45309', marginLeft: 4 }}>· 待核对</small>
                      )}
                    </span>
                  );
                })()}
              </div>
              <div className="tuning-tags">
                <span className={`tuning-pill ${execPill.cls}`} title="当前执行状态">{execPill.text}</span>
                {bestStale && <span className="tuning-pill warn">旧成绩失效 (v{rawBest.objective_version ?? rawBest.evaluated_at_version ?? '?'})</span>}
                {goalEval.met
                  ? <span className="tuning-pill overlay">v{wf.objective_version} 总目标已达标</span>
                  : hasValidWaiver
                    ? <span className="tuning-pill warn" title={wf.waiver_json?.reason}>已人工豁免</span>
                    : <span className="tuning-pill warn">v{wf.objective_version} 尚未达标</span>}
                {closeoutState.oversight_hold && (
                  <button type="button" className="tuning-pill warn" data-testid="kpi-closeout-pill"
                    onClick={() => { setBottomTab('oversight'); document.querySelector('[data-testid="tab-oversight"]')?.scrollIntoView({ block: 'center' }); }}>
                    收尾待复核 · 查看监管
                  </button>
                )}
                {closeoutState.status === 'completed' && !closeoutState.oversight_hold && (
                  <span className="tuning-pill overlay" data-testid="kpi-closeout-pill">收尾已完成 ({closeoutState.rounds_count}轮)</span>
                )}
                {wf.status === 'running' && goalEval.met && !closeoutState.oversight_hold && closeoutState.required_for_delivery && !closeoutState.ready_for_delivery && (
                  <span className="tuning-pill warn" data-testid="kpi-closeout-pill">
                    {closeoutState.status === 'in_progress'
                      ? `交付收尾中 (${closeoutState.completed_steps}/3)`
                      : closeoutState.status === 'invalidated'
                        ? '旧收尾已失效'
                        : '待交付收尾'}
                  </span>
                )}
                {wf.status === 'waiting_review' && (
                  <span className="tuning-pill formal">v{dr?.objective_version ?? wf.objective_version} 待独立审核</span>
                )}
                {dr?.decision === 'accepted' && (
                  <span className="tuning-pill overlay">v{dr.objective_version ?? wf.objective_version} 已签收: {dr.reviewed_by}</span>
                )}
                {dr?.decision === 'changes_requested' && (
                  <span className="tuning-pill warn" title={dr.note}>v{dr.objective_version ?? wf.objective_version} 退回修改: {dr.reviewed_by}</span>
                )}
                {dr?.decision === 'rejected' && (
                  <span className="tuning-pill danger" title={dr.note}>v{dr.objective_version ?? wf.objective_version} 已拒绝: {dr.reviewed_by}</span>
                )}
                {openOversightBlockers.length > 0 && (
                  <button
                    type="button"
                    className="tuning-pill danger"
                    style={{ cursor: 'pointer' }}
                    onClick={() => selectBottomTab('oversight')}
                    data-testid="kpi-oversight-blocker-pill"
                  >
                    🛡️ 监管阻断 {openOversightBlockers.length}
                  </button>
                )}
                {wf.forced_closeout_lock?.locked === true && (
                  <span className="tuning-pill danger" data-testid="forced-closeout-lock-pill" title={String(wf.forced_closeout_lock?.reason || '已强制封版锁定')}>
                    🛑 已强制封版锁定{wf.forced_closeout_lock?.mode === 'complete_now' ? '（已直结）' : '（禁新实验）'}
                  </span>
                )}
                {dr?.withdrawn === true && wf.status === 'running' && (
                  <span className="tuning-pill warn" title={dr.withdrawn_reason}>v{dr.objective_version ?? wf.objective_version} 已撤回送审</span>
                )}
              </div>
            </div>
            {usageLimitedBranches.length > 0 && wf.status === 'running' && (
              <div className="wf-status-banner tone-danger" data-testid="usage-limit-banner" role="alert" style={{ marginBottom: 8 }}>
                <div className="wf-status-banner-main">
                  <div className="wf-status-banner-head">
                    <strong>💳 检测到 {usageLimitedBranches.length} 个分支账号额度耗尽（已暂停主控盲目空发，请切换执行器或换实例）</strong>
                  </div>
                  <div className="wf-status-banner-body">
                    {usageLimitedBranches.map(b => {
                      const ul = b.runtime_context_json?.usage_limit_alert || {};
                      const ownerStr = b.assignee_member_id ? `@${b.assignee_member_id}` : '本人';
                      return (
                        <div key={b.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                          <span>
                            <b>{b.branch_key}</b>（{ownerStr} · {String(b.harness || '').toUpperCase()}{b.target_agent_name ? ` · ${b.target_agent_name}` : ''}）
                            {ul.reset_hint ? ` · 预计恢复：${ul.reset_hint}` : ''}
                            {ul.error ? ` — ${String(ul.error).slice(0, 140)}` : ''}
                          </span>
                          {(canManageWorkflow || editableBranchSet.has(String(b.branch_key))) && (
                            <span className="row-actions" style={{ gap: 6 }}>
                              <button
                                type="button"
                                className="dag-mini-btn"
                                data-testid={`usage-limit-switch-${b.branch_key}`}
                                onClick={() => setHandoffReq({ branchKey: String(b.branch_key), targetHarness: b.harness === 'agy' ? 'codex' : 'agy' })}
                              >
                                切流 / 换模型
                              </button>
                              <button
                                type="button"
                                className="dag-mini-btn"
                                data-testid={`usage-limit-edit-${b.branch_key}`}
                                onClick={() => setEditBranchKey(String(b.branch_key))}
                              >
                                换实例 / 撤回委派
                              </button>
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
            {canManageWorkflow && reopenableAuto.length > 0 && wf.status === 'running' && (
              <div className="wb-kpi-ribbon" style={{ background: '#fffcf4', borderColor: '#eccd8d', padding: '7px 12px' }}>
                <span style={{ fontSize: '.79rem', color: '#7a5214' }}>
                  目标已更新至 v{wf.objective_version}（当前未达标），以下分支此前因旧目标达标被自动收敛：{reopenableAuto.map(b => b.branch_key).join('、')}
                </span>
                <div className="row-actions">
                  {reopenableAuto.map(b => (
                    <button
                      key={b.id}
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy}
                      onClick={() => void runControl({ action: 'update_branch_config', branch_key: b.branch_key, reopen: true }, `已按需重新激活探索分支 ${b.branch_key}`).catch(() => {})}
                    >
                      重开 {b.branch_key}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        );
      })()}

      {/* Prominent Top Alert Banner when workflow is paused, stalled (0 active workers/sessions), has open A2A waits/blockers, or quarantined dies */}
      {(() => {
        const openWaitsList = waits.filter(w => w.status === 'open');
        const humanEscalationWaits = openWaitsList.filter(w => String(w.to_branch) === 'human');
        const topHumanWait = humanEscalationWaits[0] || null;
        const quarantinedList = branches.filter(b => b.status === 'quarantined' || Number(b.quarantined_leases_count || 0) > 0);
        const latestPauseEv = events.find(ev => ev.kind === 'force_paused' || ev.kind === 'guardrail_review_requested') || null;
        const pauseReason = String(latestPauseEv?.detail_json?.reason || '').trim()
          || String(branches.find(b => b.role === 'master')?.last_summary || '').replace(/^工作流已强停并归还共享算力[:：]\s*/, '').trim();
        const liveness: Row = wf.liveness || {};
        const isStalledNoWorkers = wf.status === 'running' && liveness.state === 'stalled_no_workers';
        const isIdleNoSessions = wf.status === 'running' && liveness.state === 'idle_no_sessions';
        const cancelledTrunks: Row[] = Array.isArray(liveness.cancelled_primary_trunks) ? liveness.cancelled_primary_trunks : [];
        const recoverableTrunks: Row[] = Array.isArray(liveness.recoverable_primary_trunks) && liveness.recoverable_primary_trunks.length
          ? liveness.recoverable_primary_trunks
          : cancelledTrunks;
        const leadBranch = branches.find(b => b.role === 'master' || b.track === 'lead') || null;
        let kickoffErrInfo: { message?: string; prompt?: string; expected_objective_version?: number; expected_branch_epoch?: number } | null = null;
        try {
          const rawKe = sessionStorage.getItem(`am_kickoff_err_${wf.id}`);
          if (rawKe) {
            const parsedKe = JSON.parse(rawKe);
            // BR01: Invalidate stale kickoff error once workflow has any newer executed turn or paused/completed status;
            // if objective upgraded since the failed kickoff, mark prompt stale so retry rebuilds from CURRENT objective_json!
            const hasSuccessfulExec = dispatches.some(d => d.branch_key === 'lead' && d.status === 'acked' && d.result_json?.model_turn_executed === true);
            if (hasSuccessfulExec || wf.status === 'completed') {
              sessionStorage.removeItem(`am_kickoff_err_${wf.id}`);
            } else {
              kickoffErrInfo = parsedKe;
            }
          }
        } catch { /* ignore */ }
        const kickoffErrObjStale = Boolean(
          kickoffErrInfo
          && kickoffErrInfo.expected_objective_version != null
          && Number(kickoffErrInfo.expected_objective_version) !== Number(wf.objective_version || 1),
        );
        if (
          wf.status !== 'paused'
          && openWaitsList.length === 0
          && quarantinedList.length === 0
          && !isStalledNoWorkers
          && !isIdleNoSessions
          && !kickoffErrInfo
        ) return null;
        const tone = wf.status === 'paused' || quarantinedList.length > 0 || isStalledNoWorkers || Boolean(topHumanWait) || Boolean(kickoffErrInfo) ? 'danger' : 'warn';
        return (
          <div className={`wf-status-banner tone-${tone}`} data-testid="wf-status-banner" role="alert">
            <div className="wf-status-banner-main">
              {wf.status === 'paused' ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>⏸️ 工作流当前已暂停</strong>
                    {latestPauseEv && (
                      <small className="muted">
                        触发方：{latestPauseEv.branch_key || 'lead'} ({latestPauseEv.actor_id}) · {chineseDate(latestPauseEv.created_at)}
                      </small>
                    )}
                  </div>
                  <div className="wf-status-banner-body" data-testid="wf-pause-reason">
                    {pauseReason || '未登记具体暂停原因，请查看「整体进展汇报」或「审计日志」。'}
                  </div>
                </>
              ) : quarantinedList.length > 0 ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>🔒 存在 {quarantinedList.length} 个故障隔离分支待核查放卡</strong>
                    <small className="muted">{quarantinedList.map(b => b.branch_key).join('、')}</small>
                  </div>
                  <div className="wf-status-banner-body">
                    {String(quarantinedList[0].quarantine_reason || quarantinedList[0].last_summary || '请点击对应节点完成远端核查并放卡')}
                  </div>
                </>
              ) : kickoffErrInfo ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>⚠️ 首轮自动启动派发失败（仅建立了任务与会话，尚未执行）</strong>
                  </div>
                  <div className="wf-status-banner-body" data-testid="wf-kickoff-error">
                    失败原因：{String(kickoffErrInfo.message || '首轮派发被拒绝或超时')}。请点击右侧立即重试首轮启动。
                  </div>
                </>
              ) : isStalledNoWorkers ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>⚠️ 工作流已停摆：所有执行分支均已终止或结束，当前 0 个会话在运行</strong>
                    {liveness.last_activity_at && (
                      <small className="muted">最近活动：{chineseDate(liveness.last_activity_at)}</small>
                    )}
                  </div>
                  <div className="wf-status-banner-body" data-testid="wf-stall-reason">
                    {String(recoverableTrunks[0]?.reason || leadBranch?.last_summary || '所有子任务执行分支已停止，请恢复主干执行分支或新增子任务后唤醒主控继续推进。').slice(0, 320)}
                  </div>
                </>
              ) : topHumanWait ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>
                      {String(topHumanWait.kind) === 'auto_stall_escalation'
                        ? '🛑 防空转自动熔断：连续多轮无新实验产出，已暂停自动唤醒并等待您确认决策'
                        : '🚨 主控遇到外部硬阻塞，已暂停推进并等待您的人工确认与指示'}
                    </strong>
                    <small className="muted">
                      {topHumanWait.from_branch} → 人工负责人 (Lead) · {chineseDate(topHumanWait.created_at)}
                    </small>
                  </div>
                  <div className="wf-status-banner-body" data-testid="wf-human-escalation-reason" style={{ whiteSpace: 'pre-wrap' }}>
                    {String(topHumanWait.question || '').slice(0, 420)}
                  </div>
                  {Array.isArray(topHumanWait.metadata_json?.attempted_fixes) && topHumanWait.metadata_json.attempted_fixes.length > 0 && (
                    <div style={{ marginTop: 6, fontSize: '.78rem', opacity: 0.92 }} data-testid="wf-human-escalation-attempts">
                      <strong>已尝试的自主修复方案（{topHumanWait.metadata_json.attempted_fixes.length} 项）：</strong>
                      <ul style={{ margin: '3px 0 0 18px', padding: 0 }}>
                        {topHumanWait.metadata_json.attempted_fixes.map((item: any, idx: number) => (
                          <li key={idx}>{String(item)}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {canManageWorkflow && (
                    <form
                      style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}
                      onSubmit={e => {
                        e.preventDefault();
                        const ans = String(waitDrafts[topHumanWait.id] || '').trim();
                        if (ans.length < 2) return;
                        void runControl(
                          { action: 'answer_branch', wait_id: topHumanWait.id, answer: ans },
                          `已提交人工确认指示并唤醒 ${topHumanWait.from_branch} 继续推进`,
                        ).then(() => {
                          setWaitDrafts(prev => { const n = { ...prev }; delete n[topHumanWait.id]; return n; });
                        }).catch(() => {});
                      }}
                    >
                      <input
                        aria-label="直接回复人工确认指示"
                        data-testid="human-escalation-inline-input"
                        value={waitDrafts[topHumanWait.id] || ''}
                        onChange={e => setWaitDrafts(prev => ({ ...prev, [topHumanWait.id]: e.target.value }))}
                        placeholder="输入您的确认决策/指令（如：用 --privileged 切至 BAAI-166 开跑、调整目标等），提交后立即唤醒主控…"
                        style={{ flex: '1 1 220px', minWidth: 0, maxWidth: '100%', height: 32 }}
                        minLength={2}
                        required
                      />
                      <button
                        type="submit"
                        className="button small primary"
                        data-testid="human-escalation-inline-submit"
                        disabled={busy || String(waitDrafts[topHumanWait.id] || '').trim().length < 2}
                      >
                        💬 回复并唤醒 {topHumanWait.from_branch}
                      </button>
                    </form>
                  )}
                </>
              ) : openWaitsList.length > 0 ? (
                <>
                  <div className="wf-status-banner-head">
                    <strong>⏳ 当前有 {openWaitsList.length} 条未决跨智能体阻塞/求助等待裁决</strong>
                    <small className="muted">{openWaitsList[0].from_branch} → {openWaitsList[0].to_branch} · {chineseDate(openWaitsList[0].created_at)}</small>
                  </div>
                  <div className="wf-status-banner-body">
                    {String(openWaitsList[0].question || '').slice(0, 260)}
                  </div>
                </>
              ) : (
                <>
                  <div className="wf-status-banner-head">
                    <strong>⏸️ 全员待命：当前 0 个智能体会话在运行</strong>
                    {liveness.last_activity_at && (
                      <small className="muted">最近活动：{chineseDate(liveness.last_activity_at)}</small>
                    )}
                  </div>
                  <div className="wf-status-banner-body" data-testid="wf-idle-reason">
                    {String(leadBranch?.last_summary || '主控与全部子任务当前均处于待命态且无在途派单，点击右侧可立即唤醒主控继续推进。').slice(0, 280)}
                  </div>
                </>
              )}
            </div>
            <div className="wf-status-banner-actions">
              {kickoffErrInfo && canManageWorkflow && leadBranch && (
                <button
                  type="button"
                  className="button small primary"
                  disabled={busy}
                  data-testid="btn-retry-kickoff"
                  onClick={async () => {
                    const curObj = wf.objective_json || {};
                    const freshGoalText = String(curObj.goal_prompt || wf.title || '').trim();
                    const freshPrompt = kickoffErrObjStale || !kickoffErrInfo?.prompt
                      ? [
                          `你是 AgentMesh A2A 协作主控（目标已更新至 v${wf.objective_version || 1}）。请基于当前最新目标立即核对并启动执行或拆分子任务推进：`,
                          `- 当前最新目标 (v${wf.objective_version || 1})：${freshGoalText}`,
                          ...(curObj.ttft_ms != null || curObj.tpot_ms != null || curObj.throughput_tps != null
                            ? [`- 量化目标：TTFT <= ${curObj.ttft_ms ?? '—'}ms / TPOT <= ${curObj.tpot_ms ?? '—'}ms / TPS >= ${curObj.throughput_tps ?? '—'}`]
                            : []),
                          ...(curObj.custom_notes ? [`- 补充约束：${String(curObj.custom_notes)}`] : []),
                        ].join('\n')
                      : kickoffErrInfo.prompt;
                    const ok = await runControl(
                      {
                        action: 'dispatch_dsh',
                        branch_key: leadBranch.branch_key,
                        expected_objective_version: Number(wf.objective_version || 1),
                        expected_branch_epoch: Number(leadBranch.epoch || 1),
                        prompt: freshPrompt,
                        run_label: `重试首轮启动 · v${wf.objective_version || 1} · ${String(leadBranch.harness || 'dsh').toUpperCase()}`,
                      },
                      `已按最新目标 v${wf.objective_version || 1} 重新下发首轮启动指令`,
                    );
                    if (ok) {
                      try { sessionStorage.removeItem(`am_kickoff_err_${wf.id}`); } catch { /* ignore */ }
                    }
                  }}
                >
                  🔁 {kickoffErrObjStale ? `按最新目标 v${wf.objective_version || 1} 重试启动` : '重试首轮启动'}
                </button>
              )}
              {isStalledNoWorkers && canManageWorkflow && recoverableTrunks.length > 0 && (
                <button
                  type="button"
                  className="button small primary"
                  disabled={busy}
                  data-testid="btn-recover-stalled-workflow"
                  onClick={async () => {
                    const targetTrunk = recoverableTrunks[0];
                    const ok = await runControl(
                      { action: 'update_branch_config', branch_key: targetTrunk.branch_key, reopen: true },
                      `已重新激活主干分支 ${targetTrunk.branch_key}`,
                    );
                    if (ok && leadBranch) {
                      await runControl(
                        {
                          action: 'dispatch_dsh',
                          branch_key: leadBranch.branch_key,
                          expected_objective_version: Number(wf.objective_version || 1),
                          expected_branch_epoch: Number(leadBranch.epoch || 1),
                          prompt: `人工已恢复主干执行分支「${targetTrunk.branch_key}」为就绪待命态。请调用 tuning_status 确认最新状态，按当前规则立即向 ${targetTrunk.branch_key} 派发下一步推进任务。`,
                          run_label: `恢复主干 ${targetTrunk.branch_key} 并唤醒推进`,
                        },
                        `已恢复 ${targetTrunk.branch_key} 并唤醒主控继续推进`,
                      );
                    }
                  }}
                >
                  🔄 恢复 {recoverableTrunks[0].branch_key} 并唤醒主控
                </button>
              )}
              {isIdleNoSessions && canManageWorkflow && leadBranch && (
                <button
                  type="button"
                  className="button small primary"
                  disabled={busy}
                  data-testid="btn-wake-idle-lead"
                  onClick={() => void runControl(
                    {
                      action: 'dispatch_dsh',
                      branch_key: leadBranch.branch_key,
                      expected_objective_version: Number(wf.objective_version || 1),
                      expected_branch_epoch: Number(leadBranch.epoch || 1),
                      prompt: '人工唤醒通知：当前工作流全员待命且 0 个会话在运行。请调用 tuning_status 核对最新进展与活跃子任务，立即安排下一轮推进指令（或明确汇报当前阻塞与需求）。',
                      run_label: '人工一键唤醒主控继续推进',
                    },
                    '已发送唤醒指令给主控继续推进',
                  )}
                >
                  ⚡ 唤醒主控继续推进
                </button>
              )}
              <button
                type="button"
                className="dag-mini-btn"
                onClick={() => selectBottomTab('overview')}
              >
                整体汇报
              </button>
              {waits.length > 0 && (
                <button
                  type="button"
                  className="dag-mini-btn"
                  onClick={() => selectBottomTab('waits')}
                >
                  A2A 问答 ({openWaitsList.length > 0 ? `${openWaitsList.length} 未决` : waits.length})
                </button>
              )}
              {quarantinedList.length > 0 && canEditBranch(quarantinedList[0].branch_key) && (
                <button
                  type="button"
                  className="dag-mini-btn"
                  onClick={() => {
                    setInspectOpenDelegation(false);
                    setInspectInitialTab('overview');
                    setInspectBranchKey(quarantinedList[0].branch_key);
                  }}
                >
                  核对 {quarantinedList[0].branch_key}
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* Prominent inline accept banner if the current logged-in colleague is invited as a quota failover backup */}
      <QuotaFallbackInviteBanner
        wf={wf}
        branches={branches}
        me={me}
        busy={busy}
        onRunControl={async (b, m) => { await runControl(b, m); }}
      />

      {/* Prominent inline accept banner if the current logged-in colleague is invited to any backup parallel delegate pool */}
      <BackupDelegateInviteBanner
        wf={wf}
        branches={branches}
        me={me}
        busy={busy}
        onRunControl={async (b, m) => { await runControl(b, m); }}
      />

      {/* ★ Centerpiece: Clean Main Workflow Logic Graph (all Harness switching & Edit happen right here; click node for compact Progress + Skill Flow popup!) ★ */}
      <div className="workbench-flow-card" data-testid="unified-flow-workbench">
        <WorkflowLogicGraph
          wf={wf}
          branches={branches}
          leases={detail.data.leases || []}
          goalEval={goalEval}
          closeoutState={closeoutState}
          canManageWorkflow={canManageWorkflow}
          editableBranchKeys={editableBranchKeys}
          pendingDelegateBranchKeys={pendingDelegateBranchKeys}
          isReadOnlyGraph={isNonEditingObserver}
          onEditObjectivePool={canManageWorkflow ? () => openModal({ kind: 'change_objective', baseVersion: Number(wf.objective_version || 1), reloadNonce: 0 }) : undefined}
          onInspectBranch={b => { setInspectOpenDelegation(false); setInspectInitialTab('overview'); setInspectBranchKey(b.branch_key); }}
          onDelegateBranch={(canManageWorkflow || pendingDelegateBranchKeys.length > 0) ? b => { setInspectOpenDelegation(true); setInspectInitialTab('overview'); setInspectBranchKey(b.branch_key); } : undefined}
          onEditBranch={b => { if (canEditBranch(b.branch_key)) setEditBranchKey(b.branch_key); }}
          onSwitchHarness={(b, nextHarness) => { if (canEditBranch(b.branch_key)) setHandoffReq({ branchKey: b.branch_key, targetHarness: nextHarness }); }}
          onOpenCloseout={canManageWorkflow ? () => setCloseoutOpen(true) : undefined}
          onAddBranch={canManageWorkflow ? () => openModal({ kind: 'add_branch' }) : undefined}
        />
      </div>

      {/* Single Compact Bottom Tab Panel (Experiments w/ Scope & Delta · Decision Timeline · Q&A · Audit · Shared Pool) */}
      {gState?.plateau_alert?.active === true && wf.status === 'running' && canManageWorkflow && (
        <div
          className="reconcile-box"
          data-testid="plateau-alert-banner"
          style={{
            background: '#fffbeb',
            borderColor: '#f59e0b',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            padding: '10px 14px',
            marginBottom: 10,
          }}
        >
          <div style={{ fontSize: '.85rem', color: '#78350f', flex: 1, minWidth: 260 }}>
            <strong>📉 收益平台期 / 轮次止损提醒：</strong>
            <span>{String(gState.plateau_alert.summary || '近多轮实验提升微弱，建议评估是否直接封版收尾以避免继续消耗 Token')}</span>
          </div>
          <div className="row-actions" style={{ gap: 8 }}>
            <button
              type="button"
              className="button primary"
              disabled={busy}
              data-testid="plateau-force-closeout-btn"
              onClick={() => openModal({ kind: 'force_closeout', candidateId: String(gState.plateau_alert.best_candidate?.experiment_id || best?.experiment_id || '') })}
            >
              🛑 基于最优强制封版收尾
            </button>
            <button
              type="button"
              className="button"
              disabled={busy}
              data-testid="plateau-dismiss-btn"
              onClick={() => void runControl({ action: 'dismiss_plateau_alert' }, '已忽略本轮平台期提醒，继续探索').catch(() => {})}
            >
              继续探索
            </button>
          </div>
        </div>
      )}

      {(() => {
        const DECISION_KINDS = new Set([
          'workflow_created', 'objective_changed', 'candidate_resources_updated', 'design_ready', 'partial_accepted', 'trial_cancelled',
          'harness_handoff', 'resource_switched', 'waiver_recorded',
          'force_closeout_started', 'force_closeout_completed',
          'context_rotation_scheduled', 'context_rotated',
          'plateau_stop_suggested', 'plateau_alert_dismissed', 'cost_guard_updated',
          'closeout_started', 'closeout_updated', 'closeout_completed', 'closeout_invalidated',
          'delivery_submitted', 'delivery_withdrawn',
          'delivery_reviewed', 'guardrail_review_requested', 'guardrail_acked', 'force_paused', 'workflow_resumed',
          'branch_quarantined', 'branch_reconciled', 'branch_added', 'dispatch_transient_failed',
          'branch_split', 'branch_terminated', 'backup_delegate_invited', 'backup_delegate_accepted',
          'branch_question', 'branch_answered', 'compute_env_provisioned', 'orchestration_rules_updated',
          'model_config_fallback',
          'oversight_finding_submitted', 'oversight_finding_resolved',
        ]);
        const DECISION_LABELS: Record<string, { label: string; cls: string }> = {
          workflow_created: { label: '立项编排', cls: 'formal' },
          objective_changed: { label: '调整目标', cls: 'warn' },
          candidate_resources_updated: { label: '调整算力池', cls: 'formal' },
          orchestration_rules_updated: { label: '更新主控规则', cls: 'formal' },
          model_config_fallback: { label: '模型回退默认', cls: 'warn' },
          design_ready: { label: '架构准入', cls: 'overlay' },
          partial_accepted: { label: '局部签收', cls: 'overlay' },
          trial_cancelled: { label: '收敛止损', cls: 'warn' },
          harness_handoff: { label: '智能体接力', cls: 'formal' },
          resource_switched: { label: '算力切机', cls: 'warn' },
          waiver_recorded: { label: '人工豁免', cls: 'warn' },
          force_closeout_started: { label: '强制封版收尾', cls: 'danger' },
          force_closeout_completed: { label: '强制封版结项', cls: 'overlay' },
          context_rotation_scheduled: { label: '预约原地压缩', cls: 'warn' },
          context_rotated: { label: '原生 /compact 压缩', cls: 'overlay' },
          plateau_stop_suggested: { label: '平台期止损提醒', cls: 'warn' },
          plateau_alert_dismissed: { label: '确认继续探索', cls: 'formal' },
          cost_guard_updated: { label: '更新省Token策略', cls: 'formal' },
          closeout_started: { label: '启动收尾', cls: 'formal' },
          closeout_updated: { label: '收尾进度', cls: 'formal' },
          closeout_completed: { label: '收尾完成', cls: 'overlay' },
          closeout_invalidated: { label: '收尾失效', cls: 'warn' },
          delivery_submitted: { label: '提请验收', cls: 'formal' },
          delivery_withdrawn: { label: '撤回送审', cls: 'warn' },
          delivery_reviewed: { label: '独立验收', cls: 'overlay' },
          guardrail_review_requested: { label: '守护预警', cls: 'warn' },
          guardrail_acked: { label: '守护复核', cls: 'formal' },
          force_paused: { label: '强停放卡', cls: 'danger' },
          workflow_resumed: { label: '授权恢复', cls: 'overlay' },
          branch_quarantined: { label: '故障隔离', cls: 'danger' },
          dispatch_transient_failed: { label: '网关派发异常', cls: 'warn' },
          branch_reconciled: { label: '核查解冻', cls: 'overlay' },
          branch_added: { label: '新增分支', cls: 'fast' },
          branch_split: { label: '动态分裂', cls: 'formal' },
          branch_terminated: { label: '终止分片', cls: 'warn' },
          backup_delegate_invited: { label: '备选池邀请', cls: 'fast' },
          backup_delegate_accepted: { label: '备选池就位', cls: 'overlay' },
          branch_question: { label: 'A2A 求助/中继', cls: 'warn' },
          branch_answered: { label: '主控/分支裁决', cls: 'formal' },
          compute_env_provisioned: { label: '算力凭据同步', cls: 'overlay' },
          oversight_finding_submitted: { label: '监管发现', cls: 'warn' },
          oversight_finding_resolved: { label: '监管闭环', cls: 'overlay' },
          milestone: { label: '阶段里程碑', cls: 'overlay' },
        };
        const decisionEvents = events.filter(ev =>
          DECISION_KINDS.has(ev.kind)
          || ev.kind === 'milestone',
        );
        const branchMap = new Map(branches.map(b => [b.branch_key, b]));
        const SCOPE_LABELS: Record<string, { text: string; formal: boolean; cls: string }> = {
          formal_accept: { text: '正式验收口径', formal: true, cls: 'formal' },
          full_batch: { text: '全批含首波', formal: true, cls: 'fast' },
          end_to_end: { text: '端到端全链路', formal: true, cls: 'fast' },
          warm_steady: { text: '预热后稳态', formal: true, cls: 'overlay' },
          cold_baseline: { text: '冷缓存基线', formal: true, cls: '' },
          exploratory: { text: '快速探索', formal: false, cls: 'warn' },
        };
        const inferScope = (ex: Row) => {
          if (branchMap.get(ex.branch_key)?.track === 'track_fast') return SCOPE_LABELS.exploratory;
          const cfgScope = String(ex.config_json?.scope || '').trim();
          if (Object.hasOwn(SCOPE_LABELS, cfgScope)) return SCOPE_LABELS[cfgScope];
          if (cfgScope) return { text: `口径未知 (${cfgScope})`, formal: false, cls: 'warn' };
          return { text: '口径未标注', formal: false, cls: '' };
        };
        const sameVersion = (ex: Row) => Number(ex.objective_version) === Number(wf.objective_version);
        // L11: Use server-authoritative eligible_experiment_ids & experiment_eligibility across comparison, filtering & tags!
        const hasServerElig = Array.isArray(detail.data.eligible_experiment_ids);
        const serverEligibleSet = new Set((detail.data.eligible_experiment_ids || []).map((id: unknown) => String(id)));
        const expEligMap: Record<string, { eligible: boolean; reason: string }> = detail.data.experiment_eligibility || {};
        const eligible = (ex: Row) => {
          if (hasServerElig) return serverEligibleSet.has(String(ex.id));
          const br = branchMap.get(ex.branch_key);
          const ref = String(ex.evidence_ref || '').trim();
          return sameVersion(ex) && !ex.stale_for_objective && ex.is_reference_baseline !== true && ex.accuracy_ok === true
            && ex.config_json?.acceptance_eligible !== false && ex.config_json?.exploratory !== true
            && ref.length >= 3 && ref !== 'baseline-init'
            && br && !['quarantined', 'queued'].includes(br.status) && !br.runtime_context_json?.never_started
            && !(br.track === 'track_formal' && !br.design_ready) && inferScope(ex) !== SCOPE_LABELS.exploratory;
        };
        // K07 & L11: Full-dataset rankings, baseline & conflict warnings MUST come strictly from server-authoritative metric_comparison (NEVER rank excluded records client-side!)
        const totalExperimentsCount = Number(detail.data.total_experiments_count ?? experiments.length);
        const srvComp = detail.data.metric_comparison || null;
        const cohort = (ex: Row) => JSON.stringify([ex.config_json?.scope ?? null, ex.config_json?.protocol_id ?? null, ex.config_json?.workload_id ?? null, ex.config_json?.c1 ?? null]);
        const srvCohortKey = srvComp?.cohort
          ? JSON.stringify([srvComp.cohort.scope ?? null, srvComp.cohort.protocol_id ?? null, srvComp.cohort.workload_id ?? null, srvComp.cohort.c1 ?? null])
          : null;
        const candidate = experiments.find(ex => ex.id === best.experiment_id);
        const comparable = candidate && eligible(candidate)
          ? experiments.filter(ex => eligible(ex) && cohort(ex) === cohort(candidate)) : [];
        const serverLeaders: Row[] = Array.isArray(srvComp?.leaders) ? srvComp.leaders : [];
        const serverConflicts: Row[] = Array.isArray(srvComp?.conflicts) ? srvComp.conflicts : [];
        const comparableCount = Number(srvComp?.comparable_count ?? 0);
        const candidateRunLabel = String(srvComp?.candidate_run_label || candidate?.run_label || best.run_label || '');
        const candidateProtocolId = srvComp?.candidate_protocol_id ?? candidate?.config_json?.protocol_id ?? null;
        // K07 & L11: Unify server baseline ID across metric_comparison.baseline.experiment_id and detail.baseline_experiment_id!
        const baseRef = srvComp?.baseline
          || experiments.find(ex => detail.data.baseline_experiment_id != null && String(ex.id) === String(detail.data.baseline_experiment_id))
          || comparable.find(ex => ex.config_json?.is_baseline === true || ex.id === wf.baseline_json?.experiment_id)
          || null;
        const baseRefId = baseRef?.experiment_id ?? baseRef?.id ?? detail.data.baseline_experiment_id ?? null;
        const isRowComparableToBase = (ex: Row) => Boolean(
          baseRef && eligible(ex) && (srvCohortKey ? cohort(ex) === srvCohortKey : comparable.includes(ex)),
        );
        const fmtRelDelta = (cur: unknown, base: unknown, lowerBetter: boolean) => {
          if (cur == null || base == null) return null;
          const c = Number(cur), b = Number(base);
          if (!Number.isFinite(c) || !Number.isFinite(b) || b <= 0 || Math.abs(c - b) < 1e-6) return null;
          const pct = ((c - b) / b) * 100;
          const improved = lowerBetter ? pct < 0 : pct > 0;
          const arrow = pct < 0 ? '↓' : '↑';
          return { text: `${arrow}${Math.abs(pct).toFixed(1)}%`, cls: improved ? 'pass' : 'miss' };
        };
        const visibleExperiments = experiments.filter(ex => {
          if (expScopeFilter === 'all') return true;
          const isFormal = eligible(ex);
          return expScopeFilter === 'formal' ? isFormal : !isFormal;
        });
        return (
      <div className={bottomExpanded ? 'wb-bottom-panel is-expanded' : 'wb-bottom-panel'} data-testid="wb-bottom-panel">
        <div className="wb-bottom-head">
          <div className="pool-tabs" role="tablist">
            <button type="button" className={bottomTab === 'overview' ? 'active' : ''} onClick={() => selectBottomTab('overview')} data-testid="tab-overview">
              整体进展汇报
            </button>
            <button type="button" className={bottomTab === 'experiments' ? 'active' : ''} onClick={() => selectBottomTab('experiments')} data-testid="tab-experiments">
              实验对照 ({totalExperimentsCount})
            </button>
            <button type="button" className={bottomTab === 'decisions' ? 'active' : ''} onClick={() => selectBottomTab('decisions')} data-testid="tab-decisions">
              决策时间线 ({decisionEvents.length})
            </button>
            <button
              type="button"
              className={bottomTab === 'oversight' ? 'active' : ''}
              onClick={() => selectBottomTab('oversight')}
              data-testid="tab-oversight"
            >
              独立监管与对抗 ({oversightFindings.filter(f => ['open', 'acknowledged'].includes(f.status)).length}/{overseers.filter(o => ['active', 'pending_acceptance'].includes(o.status)).length})
            </button>
            <button type="button" className={bottomTab === 'waits' ? 'active' : ''} onClick={() => selectBottomTab('waits')} data-testid="tab-waits">
              协作问答 ({waits.length})
            </button>
            <button type="button" className={bottomTab === 'logs' ? 'active' : ''} onClick={() => selectBottomTab('logs')} data-testid="tab-logs">
              审计日志 ({events.length})
            </button>
            <button type="button" className={bottomTab === 'pool' ? 'active' : ''} onClick={() => selectBottomTab('pool')} data-testid="tab-pool">
              共享算力池 ({pool.filter(d => d.state !== 'idle').length}/{pool.length})
            </button>
          </div>
          <div className="row-actions">
            {bottomTab === 'experiments' && experiments.length > 0 && (
              <div className="row-actions" style={{ gap: 5 }}>
                {highlightMetric && (
                  <button type="button" className="dag-mini-btn" onClick={() => setHighlightMetric(null)}>
                    取消高亮 ({highlightMetric.toUpperCase()}) ×
                  </button>
                )}
                <div className="pool-tabs" style={{ padding: 2 }}>
                  <button type="button" className={expScopeFilter === 'all' ? 'active' : ''} style={{ fontSize: '.74rem', padding: '2px 8px' }} onClick={() => setExpScopeFilter('all')}>全部</button>
                  <button type="button" className={expScopeFilter === 'formal' ? 'active' : ''} style={{ fontSize: '.74rem', padding: '2px 8px' }} onClick={() => setExpScopeFilter('formal')}>当前正式口径</button>
                  <button type="button" className={expScopeFilter === 'other' ? 'active' : ''} style={{ fontSize: '.74rem', padding: '2px 8px' }} onClick={() => setExpScopeFilter('other')}>其他口径</button>
                </div>
              </div>
            )}
            {bottomTab === 'waits' && canAskCrossBranch && (
              <button type="button" className="button" disabled={wf.status === 'paused'} title={wf.status === 'paused' ? '工作流暂停中不可发起提问' : undefined} onClick={() => openModal({ kind: 'ask_branch' })}>发起跨分支提问</button>
            )}
            {bottomTab === 'logs' && (
              <>
                <select value={eventKindFilter} onChange={e => setEventKindFilter(e.target.value as typeof eventKindFilter)} aria-label="按类型筛选" style={{ height: 30, fontSize: '.78rem', width: 'auto' }}>
                  <option value="all">全部类型</option>
                  <option value="milestone">里程碑与进展</option>
                  <option value="lifecycle">暂停/恢复/目标/验收</option>
                  <option value="collab">A2A 问答/委派/接力</option>
                  <option value="dispatch">派单与回执</option>
                  <option value="compute">算力凭据/分裂/隔离</option>
                  <option value="oversight">独立监管</option>
                </select>
                <select value={branchFilter} onChange={e => setBranchFilter(e.target.value)} aria-label="按分支筛选" style={{ height: 30, fontSize: '.78rem', width: 'auto' }}>
                  <option value="all">全部分支 ({events.length})</option>
                  {branches.map(b => <option value={b.branch_key} key={b.id}>{b.branch_key}</option>)}
                </select>
              </>
            )}
            <button
              type="button"
              className={`wb-expand-pane-btn ${bottomExpanded ? 'is-expanded' : ''}`}
              data-testid="wb-bottom-expand-btn"
              aria-expanded={bottomExpanded}
              title={bottomExpanded ? '收起详情栏，恢复流程图与分栏视图（Esc）' : '展开详情栏，铺满右侧内容窗口方便预览'}
              onClick={() => setBottomExpanded(v => !v)}
            >
              {bottomExpanded ? (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M6 2.5V6H2.5M10 2.5V6H13.5M6 13.5V10H2.5M10 13.5V10H13.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M9.5 2.5H13.5V6.5M6.5 13.5H2.5V9.5M13.5 2.5L9.2 6.8M2.5 13.5L6.8 9.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
              <span>{bottomExpanded ? '收起' : '展开'}</span>
            </button>
          </div>
        </div>

        <div className="wb-bottom-body" data-testid="wb-bottom-body">

        {bottomTab === 'overview' && (() => {
          const prog: Row = detail.data.progress_report || {};
          const latestRep: Row | null = prog.latest || null;
          const historyReps: Row[] = Array.isArray(prog.history) ? prog.history : [];
          const newerDeltas: Row[] = Array.isArray(prog.newer_branch_milestones) ? prog.newer_branch_milestones : [];
          const activeRep: Row | null = (selectedReportId && historyReps.find(h => h.id === selectedReportId)) || latestRep;
          const isViewingLatest = !selectedReportId || (latestRep && activeRep?.id === latestRep.id);
          const ledger = detail.data.token_ledger || gState || {};
          return (
            <div className="wb-report-panel" data-testid="overall-progress-panel">
              <div className="wb-report-toolbar">
                <div className="wb-report-meta">
                  <span className={`tuning-pill ${activeRep?.is_lead_official ? 'formal' : activeRep?.source_kind === 'synthesized' ? 'warn' : 'fast'}`}>
                    {activeRep?.is_lead_official
                      ? '📊 主控完整进展报告'
                      : activeRep?.source_kind === 'synthesized'
                        ? '🎯 目标口径摘要'
                        : `📊 实测进展报告 (${activeRep?.branch_key || '分支'})`}
                  </span>
                  <span className="tuning-pill">目标 v{activeRep?.objective_version || wf.objective_version || 1}</span>
                  {activeRep?.created_at && (
                    <span className="muted mono" style={{ fontSize: '.76rem' }}>
                      更新于 {chineseDate(activeRep.created_at)}
                    </span>
                  )}
                  <span
                    className="tuning-pill mono"
                    title={`真实累计总 Token ${fmtTokens(ledger.total_tokens ?? gState.total_tokens)}${ledger.has_breakdown && ledger.billable_net_tokens != null ? ` · 非缓存净耗 ${fmtTokens(ledger.billable_net_tokens)}` : ''}`}
                  >
                    Token {fmtTokens(ledger.total_tokens ?? gState.total_tokens)}
                  </span>
                  {wf.effective_remote_storage_root && (
                    <span className="tuning-pill mono" title="远端算力机统一数据落盘目录" data-testid="overview-storage-root-pill">
                      💾 {String(wf.effective_remote_storage_root)}/
                    </span>
                  )}
                </div>
                <div className="wb-report-actions">
                  {historyReps.length > 1 && (
                    <select
                      className="wb-report-history-select"
                      data-testid="overall-report-history-select"
                      aria-label="切换历史汇报版本"
                      value={selectedReportId || latestRep?.id || ''}
                      onChange={e => setSelectedReportId(e.target.value)}
                    >
                      {historyReps.map((h, idx) => (
                        <option key={h.id} value={h.id}>
                          {idx === 0 ? '最新报告' : `历史 #${historyReps.length - idx}`} · {h.created_at ? chineseDate(h.created_at) : ''}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="dag-mini-btn"
                    data-testid="overview-open-lead-rules-btn"
                    onClick={() => { setInspectOpenDelegation(false); setInspectInitialTab('rules'); setInspectBranchKey('lead'); }}
                  >
                    📜 主控规则 (r{wf.orchestration_rules_version || 1})
                  </button>
                  {canManageWorkflow && (
                    <button
                      type="button"
                      className="dag-mini-btn"
                      data-testid="request-overall-report-btn"
                      disabled={busy || wf.status === 'paused'}
                      title={wf.status === 'paused' ? '工作流暂停中不可请求刷新' : '通知主控基于最新实测数据汇总一份完整目标口径报告'}
                      onClick={() => void runControl({ action: 'request_overall_report' }, '已通知主控汇总最新实测数据并刷新整体进展报告').catch(() => {})}
                    >
                      ↻ 请主控刷新总报告
                    </button>
                  )}
                </div>
              </div>

              {isViewingLatest && newerDeltas.length > 0 && (
                <div className="wb-report-delta-strip" data-testid="overall-report-newer-deltas">
                  <div className="wb-report-delta-head">
                    <span>
                      ⚡ 本报告之后新增 <b>{newerDeltas.length}</b> 条子分支实测更新（最新：<code>{newerDeltas[0].branch_key}</code> · {chineseDate(newerDeltas[0].created_at)}）
                    </span>
                    <div className="row-actions" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="dag-mini-btn"
                        data-testid="toggle-newer-deltas-btn"
                        onClick={() => setShowNewerDelta(v => !v)}
                      >
                        {showNewerDelta ? '收起补充实测' : '查看补充实测'}
                      </button>
                      {canManageWorkflow && (
                        <button
                          type="button"
                          className="dag-mini-btn"
                          disabled={busy || wf.status === 'paused'}
                          onClick={() => void runControl({ action: 'request_overall_report' }, '已通知主控将最新实测合入整体进展报告').catch(() => {})}
                        >
                          合入总报告
                        </button>
                      )}
                    </div>
                  </div>
                  {showNewerDelta && (
                    <div className="wb-report-delta-list">
                      {newerDeltas.map(d => (
                        <div key={d.id} className="wb-report-delta-item">
                          <div className="wb-report-delta-item-head">
                            <strong>{d.branch_key}</strong>
                            <span className="muted mono" style={{ fontSize: '.74rem' }}>{chineseDate(d.created_at)}</span>
                          </div>
                          <div className="tuning-md">
                            <BranchMarkdownWithFileLinks source={String(d.markdown || '')} workflowId={wf.id} branchKey={String(d.branch_key || 'lead')} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <article className="wb-report-doc tuning-md" data-testid="overall-progress-report-md">
                {activeRep?.markdown ? (
                  <BranchMarkdownWithFileLinks source={String(activeRep.markdown)} workflowId={wf.id} branchKey={String(activeRep.branch_key || 'lead')} />
                ) : (
                  <Empty title="暂无整体进展汇报" description="主控或执行分支完成首轮按目标口径的实测后，此处将呈现完整报告。" />
                )}
              </article>
            </div>
          );
        })()}

        {bottomTab === 'experiments' && (
          visibleExperiments.length === 0 ? (
            <Empty title="暂无匹配的实验记录" description="各分支上报实测指标后自动记录于此，或切换上方口径筛选查看全部实验。" />
          ) : (
            <div className="wb-experiment-results">
              {expScopeFilter === 'all' && serverLeaders.length > 0 && (
                <div className="wb-metric-comparison" data-testid="experiment-metric-leaders">
                  <div className="tuning-tags">
                    <b>全量同口径单项最优</b>
                    {serverLeaders.map(m => (
                      <span key={m.key} className={`tuning-pill ${m.differs ? 'warn' : ''}`} title={m.leader_evidence_ref || ''}>
                        {m.name} · {m.leader_run_label} · {fmtNum(m.leader_value, m.unit)}
                      </span>
                    ))}
                  </div>
                  {(serverConflicts.length > 0 || srvComp?.warning) && (
                    <div
                      className="wb-metric-conflict"
                      role="status"
                      data-testid="metric-discrepancy"
                      data-overbroad={srvComp?.overbroad_narrative_conflict ? 'true' : 'false'}
                    >
                      {srvComp?.warning
                        || `${candidateRunLabel} 的 ${serverConflicts.map(x => x.name).join('、')} 并非单项最优（${serverConflicts.map(x => `${x.name} 最优为 ${x.leader_run_label} ${fmtNum(x.leader_value, x.unit)}`).join('；')}）。`}
                    </div>
                  )}
                  <small className="muted">
                    取当前目标版本下全部同口径、同负载且有凭证、精度通过的 {comparableCount} 项非探索实验
                    {totalExperimentsCount > experiments.length ? `（下方明细显示最新 ${experiments.length} / 共 ${totalExperimentsCount} 条）` : ''}。
                    {!candidateProtocolId && '缺少协议编号，跨实验可比性待核对。'}
                    点击数值可复制原值。
                    {baseRef && `变化幅度相对 ${baseRef.run_label}。`}
                  </small>
                </div>
              )}
              {expScopeFilter === 'all' && serverLeaders.length === 0 && experiments.length > 0 && (
                <div className="wb-metric-comparison" data-testid="experiment-comparison-insufficient">
                  <small className="muted">正式对照不足：当前目标版本 v{wf.objective_version} 下通过验收资格的同口径实测少于 2 条（探索/排除验收记录不参与正式排行）。</small>
                </div>
              )}
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>分支</th>
                      <th>实验项</th>
                      <th>口径</th>
                      <th>目标</th>
                      <th className={highlightMetric === 'ttft' ? 'col-hl' : ''}>TTFT</th>
                      <th className={highlightMetric === 'tpot' ? 'col-hl' : ''}>TPOT</th>
                      <th className={highlightMetric === 'tps' ? 'col-hl' : ''}>吞吐 (tok/s)</th>
                      <th className={highlightMetric === 'accuracy' ? 'col-hl' : ''}>精度</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleExperiments.map(ex => {
                      const sc = inferScope(ex);
                      const isBaseRow = !baseRef || !isRowComparableToBase(ex) || String(ex.id) === String(baseRefId);
                      const stale = ex.stale_for_objective || !sameVersion(ex);
                      const chosen = best.experiment_id === ex.id;
                      const adopted = (ex.accepted === true && wf.status === 'completed')
                        || (chosen && wf.status === 'completed' && wf.delivery_review_json?.decision === 'accepted'
                          && wf.delivery_review_json?.snapshot?.experiment_id === ex.id);
                      const dTtft = isBaseRow ? null : fmtRelDelta(ex.ttft_ms, baseRef?.ttft_ms, true);
                      const dTpot = isBaseRow ? null : fmtRelDelta(ex.tpot_ms, baseRef?.tpot_ms, true);
                      const dTps = isBaseRow ? null : fmtRelDelta(ex.throughput_tps, baseRef?.throughput_tps, false);
                      return (
                        <tr key={ex.id} data-experiment-id={ex.id} className={stale ? 'tuning-stale-row' : ''}>
                          <td className="mono">{ex.branch_key}</td>
                          <td>
                            <strong>{ex.run_label}</strong>
                            {adopted ? <span className="tuning-pill overlay">已采纳</span> :
                              chosen && <span className="tuning-pill formal">{wf.status === 'waiting_review' ? '送审候选' : '当前候选'}</span>}
                            {baseRefId != null && String(baseRefId) === String(ex.id) && <span className="tuning-pill">对照基线</span>}
                            {ex.evidence_ref && ex.evidence_ref !== 'baseline-init' && (
                              <small className="muted mono" style={{ display: 'block', fontSize: '.71rem' }}>{ex.evidence_ref}</small>
                            )}
                            {stale
                              ? <span className="tuning-pill warn" style={{ marginLeft: 6 }}>{!sameVersion(ex) ? '旧目标失效' : '不计入验收'}</span>
                              : (!eligible(ex) && <span className="tuning-pill warn" style={{ marginLeft: 6 }}>{expEligMap[String(ex.id)]?.reason || '不计入验收'}</span>)}
                          </td>
                          <td><span className={`tuning-pill ${sc.cls}`}>{sc.text}</span></td>
                          <td>v{ex.objective_version}</td>
                          <td className={highlightMetric === 'ttft' ? 'col-hl' : ''}>
                            <MetricValue value={ex.ttft_ms} unit=" ms" />
                            {dTtft && <em className={`kpi-gap ${dTtft.cls}`} style={{ marginLeft: 5 }}>{dTtft.text}</em>}
                          </td>
                          <td className={highlightMetric === 'tpot' ? 'col-hl' : ''}>
                            <MetricValue value={ex.tpot_ms} unit=" ms" />
                            {dTpot && <em className={`kpi-gap ${dTpot.cls}`} style={{ marginLeft: 5 }}>{dTpot.text}</em>}
                          </td>
                          <td className={highlightMetric === 'tps' ? 'col-hl' : ''}>
                            <MetricValue value={ex.throughput_tps} />
                            {dTps && <em className={`kpi-gap ${dTps.cls}`} style={{ marginLeft: 5 }}>{dTps.text}</em>}
                          </td>
                          <td className={highlightMetric === 'accuracy' ? 'col-hl' : ''}>
                            {ex.accuracy_ok === true ? <span className="kpi-ok-txt">通过</span> : ex.accuracy_ok === false ? <span className="kpi-miss-txt">未过</span> : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )
        )}

        {bottomTab === 'decisions' && (
          decisionEvents.length === 0 ? (
            <Empty title="暂无主控关键决策记录" description="目标调整、阶段里程碑、双轨准入、算力切机、接力切流与验收评审等关键策略变化会自动沉淀于此。" />
          ) : (
            <div className="decision-timeline" data-testid="decision-timeline">
              {decisionEvents.map(ev => {
                const hasNumMetric = Boolean(
                  ev.detail_json?.metric
                  && (ev.detail_json.metric.ttft_ms != null || ev.detail_json.metric.tpot_ms != null || ev.detail_json.metric.throughput_tps != null),
                );
                const meta = ev.kind === 'milestone'
                  ? (hasNumMetric ? { label: '关键实验', cls: 'overlay' } : { label: '阶段里程碑', cls: 'fast' })
                  : (DECISION_LABELS[ev.kind] || { label: ev.kind, cls: '' });
                const detailLines = extractEventDetailLines(ev);
                return (
                  <div key={ev.id} className="decision-row">
                    <div className="decision-time mono">{chineseDate(ev.created_at)}</div>
                    <div className="decision-body">
                      <div className="decision-head">
                        <span className={`tuning-pill ${meta.cls}`}>{meta.label}</span>
                        <strong>{ev.title}</strong>
                        <small className="muted">{ev.branch_key || 'lead'} · {ev.actor_id}</small>
                      </div>
                      {detailLines.length > 0 && (
                        <div className="decision-rationale">
                          {detailLines.map((line, idx) => (
                            <div key={idx} className={`event-detail-line ${line.mono ? 'mono' : 'is-md'} ${line.tone ? `tone-${line.tone}` : ''}`} data-testid="decision-detail-line">
                              <span className="event-detail-label">{line.label}：</span>
                              {line.mono ? (
                                <span>{line.text}</span>
                              ) : (
                                <div className="tuning-md"><BranchMarkdownWithFileLinks source={line.text} workflowId={wf.id} branchKey={String(ev.branch_key || 'lead')} /></div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}

        {bottomTab === 'oversight' && (
          <OversightPanel
            wf={wf}
            branches={branches}
            overseers={overseers}
            findings={oversightFindings}
            members={orgMembers}
            me={me}
            permissions={perms}
            busy={busy}
            onRunControl={async (b, m) => runControl(b, m)}
          />
        )}

        {bottomTab === 'waits' && (
          waits.length === 0 ? (
            <Empty title="当前无跨分支等待" description="任何分支向其他分支提问会自动触发对端唤醒，并执行完整 DFS 环路检测。" />
          ) : (
            waits.map(w => {
              const openForSender = waits.filter(x => x.status === 'open' && x.from_branch === w.from_branch).length;
              const draft = waitDrafts[w.id] ?? '';
              const artDraft = waitArtifactDrafts[w.id] ?? '';
              const wKind = String(w.kind || 'question');
              const wMeta: Row = w.metadata_json && typeof w.metadata_json === 'object' ? w.metadata_json : {};
              const kindBadgeMap: Record<string, { text: string; cls: string }> = {
                question: { text: '💬 跨分支提问', cls: '' },
                resource_fetch: { text: '🛰️ 容器受限·请求代取资源', cls: 'formal' },
                network_blocked: { text: '🌐 网络受阻求助', cls: 'warn' },
                conflict_arbitration: { text: '⚖️ 冲突仲裁', cls: 'danger' },
                escalation: { text: '🚨 硬阻塞·升级人工确认', cls: 'danger' },
                auto_stall_escalation: { text: '🛑 防空转自动熔断·待人工确认', cls: 'danger' },
                session_input_required: { text: '💬 会话等待输入确认', cls: 'warn' },
              };
              const kBadge = kindBadgeMap[wKind] || kindBadgeMap.question;
              const isHumanTarget = String(w.to_branch) === 'human';
              const artRefs: string[] = Array.isArray(wMeta.artifact_refs) ? wMeta.artifact_refs.map(String) : [];
              return (
                <div className="tuning-wait-card" key={w.id} data-testid={`wait-card-${w.id}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong>{w.from_branch} → {isHumanTarget ? '人工负责人 (Lead)' : w.to_branch}</strong>
                      <span className={`tuning-pill ${kBadge.cls}`}>{kBadge.text}</span>
                      {wMeta.resource_hint && (
                        <span className="tuning-pill mono" title="目标仓库/镜像/资源路径提示">{String(wMeta.resource_hint)}</span>
                      )}
                    </div>
                    <div className="tuning-tags">
                      {w.status === 'open' && openForSender > 1 && (
                        <span className="tuning-pill warn">{w.from_branch} 共有 {openForSender} 条未决依赖</span>
                      )}
                      <Badge value={w.status === 'answered' ? 'accepted' : 'blocked'} />
                    </div>
                  </div>
                  <div className="tuning-md" style={{ fontSize: '.84rem' }}>
                    <div className="wb-qa-role-tag"><b>求助/提问：</b></div>
                    <BranchMarkdownWithFileLinks source={String(w.question || '')} workflowId={wf.id} branchKey={String(w.from_branch || 'lead')} />
                    {Array.isArray(wMeta.attempted_fixes) && wMeta.attempted_fixes.length > 0 && (
                      <div style={{ marginTop: 6, padding: '6px 10px', borderRadius: 8, background: 'var(--surface-2, rgba(127,127,127,0.08))', fontSize: '.8rem' }}>
                        <b>已尝试的自主修复方案（{wMeta.attempted_fixes.length} 项）：</b>
                        <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                          {wMeta.attempted_fixes.map((item: any, idx: number) => (
                            <li key={idx}>{String(item)}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                  {w.answer ? (
                    <div className="muted tuning-md" style={{ fontSize: '.82rem', display: 'grid', gap: 4 }}>
                      <div className="wb-qa-role-tag"><b>答复 ({w.answered_by})：</b></div>
                      <BranchMarkdownWithFileLinks source={String(w.answer || '')} workflowId={wf.id} branchKey={String(w.to_branch && w.to_branch !== 'human' ? w.to_branch : 'lead')} />
                      {artRefs.length > 0 && (
                        <div className="tuning-tags">
                          {artRefs.map((ref, idx) => <span key={idx} className="tuning-pill overlay mono">📎 {ref}</span>)}
                        </div>
                      )}
                    </div>
                  ) : canEditBranch(w.to_branch) ? (
                    <form
                      style={{ display: 'grid', gap: 6 }}
                      onSubmit={e => {
                        e.preventDefault();
                        const ans = draft.trim();
                        if (ans.length < 2) return;
                        const refs = artDraft.split(/[,\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 10);
                        void runControl(
                          { action: 'answer_branch', wait_id: w.id, answer: ans, ...(refs.length ? { artifact_refs: refs } : {}) },
                          openForSender > 1
                            ? `已记录对 ${w.from_branch} 的答复（该分支尚余 ${openForSender - 1} 条依赖未结清，继续等待）`
                            : wf.status === 'paused'
                              ? `已保存答复（工作流暂停中，恢复运行后再唤醒）`
                              : `已提交真实答复并唤醒 ${w.from_branch}`,
                        ).then(() => {
                          setWaitDrafts(prev => { const n = { ...prev }; delete n[w.id]; return n; });
                          setWaitArtifactDrafts(prev => { const n = { ...prev }; delete n[w.id]; return n; });
                        }).catch(() => {});
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          aria-label={`回复 ${w.from_branch} 的问题`}
                          value={draft}
                          onChange={e => setWaitDrafts(prev => ({ ...prev, [w.id]: e.target.value }))}
                          placeholder={wKind === 'resource_fetch' || wKind === 'network_blocked'
                            ? `填写代取到的内容/仓库信息/路径或明确结论（至少 2 字）…`
                            : `以 ${me.member.id} 身份填写针对该问题的具体参数、版本或结论（至少 2 字）…`}
                          style={{ flex: 1, minWidth: 240, height: 34 }}
                          minLength={2}
                          required
                        />
                        {(wKind === 'resource_fetch' || wKind === 'network_blocked') && (
                          <input
                            aria-label="附带产物或文档引用"
                            value={artDraft}
                            onChange={e => setWaitArtifactDrafts(prev => ({ ...prev, [w.id]: e.target.value }))}
                            placeholder="产物/文档引用（逗号分隔，可选）"
                            style={{ width: 220, height: 34 }}
                          />
                        )}
                        <button type="submit" className="button primary" disabled={busy || draft.trim().length < 2}>
                          {openForSender > 1 ? '提交答复' : wf.status === 'paused' ? '仅保存答复' : `提交答复并唤醒 ${w.from_branch}`}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="muted" style={{ fontSize: '.78rem' }} data-testid={`wait-readonly-${w.id}`}>
                      {isHumanTarget
                        ? <>⏳ 等待任务负责人 (Lead) 或管理员人工确认裁决（当前为只读视图）</>
                        : <>⏳ 等待 <code>{w.to_branch}</code> 归属成员或主控答复（当前为只读视图）</>}
                    </div>
                  )}
                </div>
              );
            })
          )
        )}

        {bottomTab === 'logs' && (
          <div className="tuning-feed" style={{ maxHeight: 380 }}>
            {filteredEvents.length === 0 ? (
              <Empty title="无匹配审计记录" description="尝试切换分支或事件类型筛选条件。" />
            ) : filteredEvents.map(ev => {
              const detailLines = extractEventDetailLines(ev);
              return (
                <div key={ev.id} className={`tuning-feed-item ${ev.kind.includes('quarantined') ? 'danger' : ev.kind.includes('guardrail') || ev.kind.includes('paused') || ev.kind.includes('switch') || ev.kind.includes('handoff') ? 'warn' : ''}`}>
                  <header>
                    <span>
                      <b className="mono">{ev.branch_key || 'system'}</b>
                      {' · '}
                      <span className="tuning-pill" style={{ padding: '0 6px', fontSize: '.68rem' }}>{DECISION_LABELS[ev.kind]?.label || ev.kind}</span>
                      {' · '}
                      {ev.actor_id}
                    </span>
                    <span>{chineseDate(ev.created_at)}</span>
                  </header>
                  <strong>{ev.title}</strong>
                  {detailLines.map((line, idx) => (
                    <div key={idx} className={`event-detail-line ${line.mono ? 'mono' : 'is-md'} ${line.tone ? `tone-${line.tone}` : ''}`} data-testid="audit-detail-line">
                      <span className="event-detail-label">{line.label}：</span>
                      {line.mono ? (
                        <span>{line.text}</span>
                      ) : (
                        <div className="tuning-md"><BranchMarkdownWithFileLinks source={line.text} workflowId={wf.id} branchKey={String(ev.branch_key || 'lead')} /></div>
                      )}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        )}

        {bottomTab === 'pool' && (
          <DynamicResourcePoolPanel
            resources={resources}
            pool={pool}
            leaseHistory={leaseHistory}
            workflowId={wf.id}
            taskNumber={wf.task_number}
            candidateResources={wf.candidate_resources_json || []}
            embedded
          />
        )}
        </div>
      </div>
        );
      })()}

      {/* Compact Popup #1: Node Progress Summary + Online Skill Flow Graph + Timeline & Q&A Tabs */}
      {inspectedBranch && (
        <SubtaskProgressModal
          wf={wf}
          branch={inspectedBranch}
          me={me}
          members={orgMembers}
          events={events}
          waits={waits}
          dispatches={dispatches}
          experiments={experiments}
          canManageWorkflow={canManageWorkflow}
          canEditBranch={canEditBranch(inspectedBranch.branch_key)}
          canInteractDelegation={canInteractBranchDelegation(inspectedBranch.branch_key)}
          initialDelegationOpen={inspectOpenDelegation}
          initialTab={inspectInitialTab}
          busy={busy}
          onClose={() => { setInspectBranchKey(null); setInspectOpenDelegation(false); setInspectInitialTab('overview'); }}
          onEdit={() => {
            const k = inspectedBranch.branch_key;
            if (!canEditBranch(k)) return;
            setInspectBranchKey(null);
            setInspectOpenDelegation(false);
            setEditBranchKey(k);
          }}
          onSwitchHarness={targetHarness => {
            const k = inspectedBranch.branch_key;
            if (!canEditBranch(k)) return;
            setInspectBranchKey(null);
            setInspectOpenDelegation(false);
            setHandoffReq({ branchKey: k, targetHarness });
          }}
          onRunControl={async (b, m) => { await runControl(b, m); }}
          onOpenModal={openModal}
        />
      )}

      {/* Compact Popup #2: Seamless Harness Switch triggered right on the flow graph node */}
      {handoffBranch && handoffReq && (
        <QuickHandoffModal
          wf={wf}
          branch={withWaits(handoffBranch)}
          me={me}
          targetHarness={handoffReq.targetHarness}
          busy={busy}
          onClose={() => setHandoffReq(null)}
          onConfirm={async (payload, outcome) => {
            await runControl(
              {
                action: 'handoff_harness',
                branch_key: handoffBranch.branch_key,
                ...payload,
                // G06: NEVER force reopen=true when user unchecked "立即唤醒" (auto_resume=false)!
                reopen: payload.auto_resume === true,
              },
              `已将 ${handoffBranch.branch_key} 切换至 ${payload.to_harness.toUpperCase()}。${outcome}`,
            );
            setHandoffReq(null);
          }}
        />
      )}

      {/* Compact Popup #3: Edit Subtask (Skills / AGENTS.md / directory / Colleague Delegation) triggered right on the flow graph node */}
      {editingBranch && canEditBranch(editingBranch.branch_key) && (
        <EditSubtaskModal
          wf={wf}
          branch={withWaits(editingBranch)}
          me={me}
          members={orgMembers}
          canManageWorkflow={canManageWorkflow}
          busy={busy}
          onClose={() => setEditBranchKey(null)}
          onSave={async (b, m) => { await runControl(b, m); }}
        />
      )}

      {modal?.kind === 'add_branch' && (
        <AddBranchModal
          wf={wf}
          me={me}
          members={orgMembers}
          existingKeys={branches.map(b => String(b.branch_key))}
          busy={busy}
          onClose={() => openModal(null)}
          onSubmitBranch={async spec => {
            await runControl({ action: 'add_branch', branch: spec }, `已新增子任务节点 ${String(spec.branch_key)}`, { inModal: true });
          }}
        />
      )}

      {modal?.kind === 'switch_resource' && (() => {
        const swBranch = branches.find(b => b.branch_key === modal.branch_key);
        const curDieCount = Number(swBranch?.active_leases_count || 0);
        const requestedDieCount = Math.max(1, curDieCount);
        return (
          <TuningModal title={`遇抢卡动态切换算力 · ${modal.branch_key}`} ariaLabel="切换候选服务器" busy={busy} error={modalErr} onClose={() => openModal(null)}>
            <form onSubmit={e => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runControl({
                action: 'switch_resource',
                branch_key: modal.branch_key,
                target_server: String(fd.get('target_server') || '') || undefined,
                die_count: Number(fd.get('die_count') || requestedDieCount),
                reason: String(fd.get('reason') || '申请使用候选服务器'),
              }, `分支 ${modal.branch_key} 已切换至新候选服务器`, { inModal: true }).catch(() => {});
            }}>
              <div className="dialog-body">
                <small className="muted">{curDieCount ? `核查足够空闲卡位后再切换，若备机卡数不足，原 ${curDieCount} 张卡位将完整保留。` : '当前未借卡。系统会先核查目标服务器的空闲卡位。'}</small>
                <Field label="目标候选服务器">
                  <select name="target_server" defaultValue="">
                    <option value="">自动选择候选池内满足卡数的空闲服务器</option>
                    {(cands.length ? cands : resources).map((c, idx) => (
                      <option value={c.node} key={idx}>{c.label} ({c.node})</option>
                    ))}
                  </select>
                </Field>
                <Field label="需临时借用卡数（默认沿用当前卡数）">
                  <input name="die_count" type="number" min="1" max="16" defaultValue={requestedDieCount} required />
                </Field>
                <Field label="切换原因"><input name="reason" defaultValue={curDieCount ? "更换候选服务器" : "申请使用候选服务器"} required /></Field>
              </div>
              <div className="dialog-foot">
                <div className="row-actions">
                  {modalErr && curDieCount > 0 ? (
                    <button
                      type="button"
                      className="button"
                      disabled={busy}
                      onClick={() => void runControl({ action: 'force_pause', branch_key: modal.branch_key, reason: '无可用备机，先主动暂停并归还原卡位' }, `已向 ${modal.branch_key} 提交停机申请，卡位状态见共享算力池`, { inModal: true }).catch(() => {})}
                    >
                      仅暂停并释放原卡
                    </button>
                  ) : null}
                </div>
                <div className="row-actions">
                  <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                  <button type="submit" className="button primary" disabled={busy}>核查并切换备机</button>
                </div>
              </div>
            </form>
          </TuningModal>
        );
      })()}

      {modal?.kind === 'change_objective' && (
        <ObjectiveAndPoolModal
          wf={wf}
          obj={obj}
          cands={cands}
          resources={resources}
          baseVer={Number(modal.baseVersion ?? wf.objective_version ?? 1)}
          reloadNonce={Number(modal.reloadNonce ?? 0)}
          busy={busy}
          error={modalErr}
          onClose={() => openModal(null)}
          onReloadLatest={() => openModal({ kind: 'change_objective', baseVersion: Number(wf.objective_version), reloadNonce: Number(modal.reloadNonce ?? 0) + 1 })}
          onValidationError={err => setModalErr(err)}
          onSubmitControl={(body, msg) => runControl(body, msg, { inModal: true })}
        />
      )}

      {modal?.kind === 'waive_accept' && (() => {
        const baseVer = Number(modal.baseVersion ?? wf.objective_version ?? 1);
        const remoteChanged = Number(wf.objective_version || 1) !== baseVer;
        // H07 & I07: Use single authoritative server-computed acceptance_eligibility + facts fingerprint; auto-reset confirmation if facts change!
        const serverElig = detail.data?.acceptance_eligibility || { verified_count: 0, exploratory_count: 0, excluded_count: 0, total_in_version: 0, eligibility_fingerprint: '' };
        const verifiedCount = Number(serverElig.verified_count || 0);
        const exploratoryCount = Number(serverElig.exploratory_count || 0);
        const liveFp = String(serverElig.eligibility_fingerprint || `v${baseVer}|vc${verifiedCount}`);
        const factsDrifted = Boolean(waiveConfirmSnap && (waiveConfirmSnap.verifiedCount !== verifiedCount || waiveConfirmSnap.fingerprint !== liveFp));
        const confirmValid = Boolean(waiveConfirmSnap) && !factsDrifted;
        const unmetReasons: string[] = Array.isArray(goalEval.reasons) ? goalEval.reasons : [];
        return (
          <TuningModal title={`人工豁免验收项（授权目标 v${baseVer}${remoteChanged ? ` · 线上已变更为 v${wf.objective_version}` : ''}）`} ariaLabel="登记人工豁免" busy={busy} error={modalErr} onClose={() => openModal(null)}>
            <form onSubmit={e => {
              e.preventDefault();
              setModalErr(null);
              const fd = new FormData(e.currentTarget);
              const criteriaVal = String(fd.get('criteria') || '').trim();
              const reasonVal = String(fd.get('reason') || '').trim();
              if (criteriaVal.length < 2) {
                setModalErr(new Error('请明确填写本次豁免覆盖的具体指标或条款（至少 2 个字符）'));
                return;
              }
              if (reasonVal.length < 4) {
                setModalErr(new Error('请由操作者如实填写人工豁免理由（至少 4 个字符）'));
                return;
              }
              if (!confirmValid || !waiveConfirmSnap) {
                setModalErr(new Error(factsDrifted ? '核验事实已发生变化，请重新核实最新实测数并再次勾选确认' : '请先勾选确认你已核实当前未达标项与实测现状'));
                return;
              }
              void runControl({
                action: 'waive_accept',
                expected_objective_version: baseVer,
                expected_verified_count: waiveConfirmSnap.verifiedCount,
                expected_eligibility_fingerprint: waiveConfirmSnap.fingerprint,
                reason: reasonVal,
                criteria: [criteriaVal],
                waive_closeout: fd.get('waive_closeout') === 'on',
              }, `已登记目标 v${baseVer} 的人工豁免审计记录`, { inModal: true }).catch(() => {});
            }}>
              <div className="dialog-body">
                {remoteChanged && (
                  <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px' }}>
                    目标已更新至 v{wf.objective_version}（当前豁免草稿仅授权 v{baseVer}），直接提交将被 409 拦截以防跨版本误用豁免。请重新核对新目标后再登记。
                  </div>
                )}
                {factsDrifted && (
                  <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px' }}>
                    检测到当前目标 v{baseVer} 的实验候选或有效实测数已变化（原勾选时为 {waiveConfirmSnap?.verifiedCount} 条，现为 {verifiedCount} 条），已自动取消勾选，请重新核实后再确认。
                  </div>
                )}
                <div className="tuning-summary-box" style={{ fontSize: '.79rem', borderColor: verifiedCount === 0 ? '#dc2626' : undefined }}>
                  <div>
                    <b>当前客观核验现状（目标 v{baseVer}）：</b>验收有效实测 <b>{verifiedCount}</b> 条
                    {exploratoryCount > 0 ? <span className="muted">（另含快速探索记录 {exploratoryCount} 条，不计入正式验收依据）</span> : null}
                  </div>
                  {verifiedCount === 0 && (
                    <div style={{ color: '#b91c1c', marginTop: 3 }}>
                      警告：当前目标 v{baseVer} 尚无任何验收有效实测记录（0 条实测{exploratoryCount > 0 ? `，仅有 ${exploratoryCount} 条探索记录` : ''}）。登记豁免后将允许零验收实验送审，请务必如实说明业务授权依据。
                    </div>
                  )}
                  {unmetReasons.length > 0 && (
                    <div className="muted" style={{ marginTop: 3 }}>未达标项：{unmetReasons.join('；')}</div>
                  )}
                </div>
                <Field label="豁免条款（必填，勿留空）">
                  <input name="criteria" placeholder="例如：高并发尾部 TTFT 暂放宽至 520ms，其余吞吐与精度已实测达标" required minLength={2} />
                </Field>
                <Field label="豁免原因（必填，记入审计，由操作者如实填写）">
                  <textarea name="reason" rows={3} placeholder="请说明当前实测现状、豁免边界、遗留风险及后续补测计划（至少 4 个字符）…" required minLength={4} />
                </Field>
                <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                  <input type="checkbox" name="waive_closeout" />
                  <span>同时豁免交付收尾（存在候选实验时，若不勾选此项，送审与独立签收仍须完成 3/3 交付收尾复现包与稳态复测；指标豁免不会自动扩大到交付收尾或后续新候选）</span>
                </label>
                <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                  <input
                    type="checkbox"
                    name="waive_confirm"
                    checked={confirmValid}
                    onChange={e => setWaiveConfirmSnap(e.target.checked ? { verifiedCount, fingerprint: liveFp } : null)}
                  />
                  <span>我已核实上述未达标项与验收有效实测数（{verifiedCount} 条），确认仅对目标 v{baseVer} 授予人工豁免</span>
                </label>
              </div>
              <div className="dialog-foot">
                <div className="row-actions">
                  {remoteChanged && (
                    <button type="button" className="button" disabled={busy} onClick={() => openModal({ kind: 'waive_accept', baseVersion: Number(wf.objective_version) })}>
                      切换到 v{wf.objective_version} 重新授权
                    </button>
                  )}
                </div>
                <div className="row-actions">
                  <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                  <button type="submit" className="button primary" disabled={busy || !confirmValid}>登记豁免</button>
                </div>
              </div>
            </form>
          </TuningModal>
        );
      })()}

      {modal?.kind === 'force_closeout' && (() => {
        const curVerExps = experiments
          .filter(e => Number(e.objective_version) === Number(wf.objective_version) && !e.stale_for_objective && e.accuracy_ok === true)
          .slice()
          .sort((a, b) => (Number(b.throughput_tps ?? -1) - Number(a.throughput_tps ?? -1)) || (Number(a.tpot_ms ?? 9e9) - Number(b.tpot_ms ?? 9e9)));
        const defaultCandId = modal.candidateId || String(curVerExps[0]?.id || best?.experiment_id || '');
        const ownerOptions = branches.filter(b => b.role === 'master' || b.branch_key === 'lead' || !['cancelled', 'completed'].includes(b.status));
        return (
          <TuningModal
            title={`🛑 强制封版收尾（TASK-${wf.task_number} · v${wf.objective_version}）`}
            ariaLabel="强制封版收尾"
            busy={busy}
            error={modalErr}
            onClose={() => openModal(null)}
          >
            <form
              data-testid="force-closeout-modal"
              onSubmit={e => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                const mode = String(fd.get('mode') || 'pack_and_close');
                const candId = String(fd.get('candidate_experiment_id') || '').trim();
                const ownerKey = String(fd.get('owner_branch_key') || 'lead').trim();
                const freshSession = fd.get('fresh_session') === 'on';
                const reason = String(fd.get('reason') || '').trim();
                if (reason.length < 4) {
                  setModalErr(new Error('请填写强制封版原因（至少 4 个字符）'));
                  return;
                }
                void runControl(
                  {
                    action: 'force_closeout',
                    mode,
                    ...(candId ? { candidate_experiment_id: candId } : {}),
                    owner_branch_key: ownerKey,
                    fresh_session: freshSession,
                    reason,
                  },
                  mode === 'complete_now'
                    ? '已强制封版并直接结项（全部探索分支已中止，0 额外 Token）'
                    : '已中止全部探索分支并启动单轮洁净封版打包（禁止再开新实验）',
                  { inModal: true },
                ).catch(() => {});
              }}
            >
              <div className="am-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="reconcile-box" style={{ background: '#fef2f2', borderColor: '#fecaca', color: '#7f1d1d', fontSize: '.82rem' }}>
                  <strong>立即止血机制：</strong>将原子中止全部探索子分支并上锁 <code>forced_closeout_lock</code>，后续系统与主控均禁止再派发新探索实验或继续刷冷窗稳定性。
                </div>
                <Field label="封版方式">
                  <select name="mode" defaultValue="pack_and_close" data-testid="force-closeout-mode-select">
                    <option value="pack_and_close">仅跑 1 轮洁净封版打包（切新会话整理复现包与最终报告，禁止新实验）</option>
                    <option value="complete_now">立即直接封版结项（0 额外 Token，跳过打包并直接标记完成）</option>
                  </select>
                </Field>
                <Field label={`锁定交付候选实验（共 ${curVerExps.length} 条精度通过记录，含已标注 diagnostic_only 实测）`}>
                  <select name="candidate_experiment_id" defaultValue={defaultCandId} data-testid="force-closeout-candidate-select">
                    {curVerExps.length === 0 && <option value="">（无记录，基于当前已有进展封版）</option>}
                    {curVerExps.map(ex => (
                      <option key={ex.id} value={ex.id}>
                        {ex.run_label} ({ex.branch_key} · TPS={ex.throughput_tps != null ? Number(ex.throughput_tps).toFixed(2) : '—'} · TTFT={ex.ttft_ms != null ? Number(ex.ttft_ms).toFixed(0) : '—'}ms · TPOT={ex.tpot_ms != null ? Number(ex.tpot_ms).toFixed(2) : '—'}ms)
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="执行单轮封版打包的分支（仅「单轮洁净打包」模式使用）">
                  <select name="owner_branch_key" defaultValue="lead" data-testid="force-closeout-owner-select">
                    {ownerOptions.map(b => (
                      <option key={b.branch_key} value={b.branch_key}>{b.branch_key} · {b.title} ({String(b.harness || 'dsh').toUpperCase()})</option>
                    ))}
                  </select>
                </Field>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.82rem' }}>
                  <input type="checkbox" name="fresh_session" defaultChecked data-testid="force-closeout-fresh-session" />
                  <span>为封版分支自动切换洁净新会话（避免拖带 300K–400K 历史上下文重复烧缓存 Token）</span>
                </label>
                <Field label="强制封版原因（必填，记入审计）">
                  <textarea
                    name="reason"
                    rows={3}
                    required
                    minLength={4}
                    defaultValue="当前最优候选已满足阶段交付需求，立即停止继续探索与稳定性死磕，强制封版收尾"
                    data-testid="force-closeout-reason-input"
                  />
                </Field>
              </div>
              <div className="dialog-foot">
                <div className="row-actions" />
                <div className="row-actions">
                  <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                  <button type="submit" className="button primary" disabled={busy} data-testid="force-closeout-submit-btn">
                    确认强制封版收尾
                  </button>
                </div>
              </div>
            </form>
          </TuningModal>
        );
      })()}

      {modal?.kind === 'member_permissions' && (
        <TuningModal
          title={`🔐 任务成员权限配置（TASK-${wf.task_number}）`}
          ariaLabel="任务成员权限配置"
          wide
          onClose={() => openModal(null)}
        >
          <WorkflowMemberPermissionsForm
            wf={wf}
            branches={branches}
            overseers={overseers}
            members={detail.data.members || []}
            busy={busy}
            onCancel={() => openModal(null)}
            onSave={async (permissions) => {
              await runControl(
                { action: 'update_member_permissions', permissions },
                `权限配置已保存（已向 ${permissions.length} 位其他成员开放访问权限）`,
              );
              openModal(null);
            }}
          />
        </TuningModal>
      )}

      {modal?.kind === 'cost_guard' && (() => {
        const cg = wf.cost_guard || {
          auto_rotate_context: true,
          context_rotate_threshold: 450000,
          plateau_alert_enabled: true,
          plateau_window_exps: 6,
          plateau_min_gain_pct: 2.0,
          max_explore_experiments: 0,
        };
        return (
          <TuningModal
            title={`⚙️ 省 Token 与止损策略（TASK-${wf.task_number}）`}
            ariaLabel="省 Token 与止损策略"
            busy={busy}
            error={modalErr}
            onClose={() => openModal(null)}
          >
            <form
              data-testid="cost-guard-modal"
              onSubmit={e => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                const autoRotate = fd.get('auto_rotate_context') === 'on';
                const ctxK = Math.max(0, Math.min(1000, Number(fd.get('context_rotate_k') || 450)));
                const plateauOn = fd.get('plateau_alert_enabled') === 'on';
                const winExps = Math.max(3, Math.min(50, Number(fd.get('plateau_window_exps') || 6)));
                const minGain = Math.max(0, Math.min(100, Number(fd.get('plateau_min_gain_pct') || 2)));
                const maxExps = Math.max(0, Math.min(500, Number(fd.get('max_explore_experiments') || 0)));
                void runControl(
                  {
                    action: 'update_cost_guard',
                    auto_rotate_context: autoRotate,
                    context_rotate_threshold: Math.round(ctxK * 1000),
                    plateau_alert_enabled: plateauOn,
                    plateau_window_exps: winExps,
                    plateau_min_gain_pct: minGain,
                    max_explore_experiments: maxExps,
                  },
                  '已保存省 Token 与止损策略',
                  { inModal: true },
                ).catch(() => {});
              }}
            >
              <div className="am-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.84rem', fontWeight: 600 }}>
                  <input type="checkbox" name="auto_rotate_context" defaultChecked={cg.auto_rotate_context !== false} data-testid="cg-auto-rotate" />
                  <span>开启原生会话自动压缩（分支本轮 idle 且上下文超阈时，在原会话原地执行 /compact，绝不新增临时会话）</span>
                </label>
                <Field label="原地压缩触发阈值（单位：K tokens，默认 450K，建议 400–500K；填 0 表示关闭）">
                  <input type="number" name="context_rotate_k" min={0} max={1000} step={10} defaultValue={Math.round(Number(cg.context_rotate_threshold ?? 450000) / 1000)} data-testid="cg-ctx-k" />
                </Field>
                <hr style={{ border: 0, borderTop: '1px solid #e2e8f0', margin: '2px 0' }} />
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.84rem', fontWeight: 600 }}>
                  <input type="checkbox" name="plateau_alert_enabled" defaultChecked={cg.plateau_alert_enabled !== false} data-testid="cg-plateau-on" />
                  <span>开启收益平台期 / 轮次止损提醒（不强杀，弹窗提示「强制封版收尾」或「继续探索」）</span>
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <Field label="平台期观察窗口（最近 N 轮实验）">
                    <input type="number" name="plateau_window_exps" min={3} max={50} defaultValue={Number(cg.plateau_window_exps ?? 6)} data-testid="cg-window" />
                  </Field>
                  <Field label="最低净提升阈值（%）">
                    <input type="number" name="plateau_min_gain_pct" min={0} max={100} step={0.5} defaultValue={Number(cg.plateau_min_gain_pct ?? 2.0)} data-testid="cg-min-gain" />
                  </Field>
                </div>
                <Field label="探索轮次软提醒线（累计实验达 N 轮时提醒封版；0 表示不设限）">
                  <input type="number" name="max_explore_experiments" min={0} max={500} defaultValue={Number(cg.max_explore_experiments ?? 0)} data-testid="cg-max-exps" />
                </Field>
              </div>
              <div className="dialog-foot">
                <div className="row-actions" />
                <div className="row-actions">
                  <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                  <button type="submit" className="button primary" disabled={busy} data-testid="cost-guard-save-btn">保存策略</button>
                </div>
              </div>
            </form>
          </TuningModal>
        );
      })()}

      {modal?.kind === 'delivery_review' && (() => {
        const baseVer = Number(modal.baseVersion ?? wf.objective_version ?? 1);
        const baseSubId = String(modal.baseSubmissionId ?? wf.delivery_review_json?.submission_id ?? '');
        const curSubId = String(wf.delivery_review_json?.submission_id || '');
        const subChanged = wf.status !== 'waiting_review' || baseSubId !== curSubId || Number(wf.objective_version || 1) !== baseVer;
        const snap = wf.delivery_review_json?.snapshot || null;
        const snapCand = snap?.candidate;
        return (
          <TuningModal
            key={baseSubId}
            title={`独立验收审核（登录人：${me.member.id} · v${baseVer}${baseSubId ? ` #${baseSubId.slice(0, 8)}` : ''}）`}
            ariaLabel="独立审核签收"
            busy={busy}
            error={modalErr}
            onClose={() => openModal(null)}
          >
            <form onSubmit={e => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runControl({
                action: 'delivery_review',
                expected_objective_version: baseVer,
                expected_submission_id: baseSubId,
                decision: String(fd.get('decision')),
                note: String(fd.get('note') || '').trim(),
              }, '独立验收审核已提交', { inModal: true }).catch(() => {});
            }}>
              <div className="dialog-body">
                {subChanged && (
                  <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px' }}>
                    送审单已变更为 v{wf.objective_version}{curSubId ? ` (#${curSubId.slice(0, 8)})` : ''}，当前窗口仍针对旧送审单 v{baseVer}，直接提交将被 409 拦截。
                  </div>
                )}
                <small className="muted">提交人：{wf.delivery_review_json?.submitted_by}（系统强制校验审核人与提交人不得为同一自然人账号，并校验送审单号与冻结快照）</small>
                <div className="tuning-summary-box" style={{ fontSize: '.78rem' }}>
                  <div><b>冻结送审快照 (#{curSubId ? curSubId.slice(0, 8) : 'N/A'} · v{snap?.objective_version ?? baseVer})：</b>{snap?.run_label || snapCand?.run_label || '无达标候选（豁免送审）'}</div>
                  <div className="muted" style={{ marginTop: 2 }}>
                    TTFT {fmtNum(snapCand?.ttft_ms, 'ms')} · TPOT {fmtNum(snapCand?.tpot_ms, 'ms')} · TPS {fmtNum(snapCand?.throughput_tps)} · 证据 <code className="mono">{snap?.evidence_ref || snapCand?.evidence_ref || '无'}</code>
                    {snap?.waiver ? ` · 人工豁免：${snap.waiver.reason}` : ''}
                  </div>
                  {snap?.closeout ? (() => {
                    const fco = snap.closeout;
                    const fc = fco.stability_check?.computed || {};
                    const snapObj = snap.objective || obj || {};
                    const fmtD = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? '' : `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
                    return (
                      <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed #dcd4f0' }} data-testid="review-frozen-closeout">
                        <div>
                          <b>冻结交付收尾：</b>
                          填报声明复现包完整 · 独立复现已填报 · 稳态复测 <b>{fc.rounds_count || 0}</b> 轮
                          （均值 TTFT {fmtNum(fc.mean_ttft_ms, 'ms')} {fmtD(fc.ttft_drift_pct)} / TPOT {fmtNum(fc.mean_tpot_ms, 'ms')} {fmtD(fc.tpot_drift_pct)} / TPS {fmtNum(fc.mean_throughput_tps)} {fmtD(fc.tps_drift_pct)}）
                          {fc.stable_verdict === 'regressed' && <span className="tuning-pill danger" style={{ marginLeft: 6 }}>复测存在回退</span>}
                          {fc.stable_verdict === 'fluctuating' && <span className="tuning-pill warn" style={{ marginLeft: 6 }}>存在波动（已如实记录）</span>}
                          {fc.stable_verdict === 'stable' && <span className="tuning-pill overlay" style={{ marginLeft: 6 }}>收益稳定</span>}
                        </div>
                        <div className="muted" style={{ marginTop: 2 }}>
                          原目标 TTFT ≤ {fmtNum(snapObj.ttft_ms, 'ms')} / TPOT ≤ {fmtNum(snapObj.tpot_ms, 'ms')} / TPS ≥ {fmtNum(snapObj.throughput_tps)} ·
                          最差轮 TTFT {fmtNum(fc.worst_ttft_ms, 'ms')} / TPOT {fmtNum(fc.worst_tpot_ms, 'ms')} / TPS {fmtNum(fc.worst_throughput_tps)}
                          {fc.max_spread_pct != null ? ` · 轮间波动 ${Number(fc.max_spread_pct).toFixed(2)}%` : ''}
                        </div>
                        <div className="muted" style={{ marginTop: 2 }}>
                          镜像 <code className="mono">{fco.repro_package?.image_ref}</code> · 源码 <code className="mono">{fco.repro_package?.source_ref}</code> · SHA256 <code className="mono">{fco.repro_package?.checksum_sha256}</code>
                        </div>
                        {fco.stability_check?.conclusion && (
                          <div className="muted" style={{ marginTop: 2 }}>收尾结论：{fco.stability_check.conclusion}</div>
                        )}
                      </div>
                    );
                  })() : snap?.closeout_waived ? (
                    <div className="muted" style={{ marginTop: 4 }}>交付收尾：已随本次人工豁免跳过（未生成复现包与稳态复测）。</div>
                  ) : null}
                </div>
                <Field label="验收结论">
                  <select name="decision" defaultValue="accepted">
                    <option value="accepted">通过并签收 (accepted)</option>
                    <option value="changes_requested">退回补充证据 (changes_requested)</option>
                    <option value="rejected">拒绝验收 (rejected)</option>
                  </select>
                </Field>
                <Field label="验收意见"><textarea name="note" rows={3} defaultValue="本次审核结论适用于上述送审快照。" required /></Field>
              </div>
              <div className="dialog-foot">
                <div className="row-actions">
                  {subChanged && curSubId && wf.status === 'waiting_review' && (
                    <button type="button" className="button" disabled={busy} onClick={() => openModal({ kind: 'delivery_review', baseVersion: Number(wf.objective_version), baseSubmissionId: curSubId })}>
                      加载最新送审单
                    </button>
                  )}
                </div>
                <div className="row-actions">
                  <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                  <button type="submit" className="button primary" disabled={busy}>提交审核结论</button>
                </div>
              </div>
            </form>
          </TuningModal>
        );
      })()}

      {modal?.kind === 'milestone' && (() => {
        const msBranch = branches.find(b => b.branch_key === modal.branch_key);
        const baseVer = Number(modal.baseVersion ?? wf.objective_version ?? 1);
        const baseEpoch = Number(modal.baseEpoch ?? msBranch?.epoch ?? 1);
        const curEpoch = Number(msBranch?.epoch ?? baseEpoch);
        const remoteVerChanged = Number(wf.objective_version || 1) !== baseVer;
        const remoteEpochChanged = curEpoch !== baseEpoch;
        const remoteChanged = remoteVerChanged || remoteEpochChanged;
        return (
        <TuningModal title={`上报分支进展：${modal.branch_key}（目标 v${baseVer} · 代次 e${baseEpoch}${remoteChanged ? ` · 线上已更新为 v${wf.objective_version}/e${curEpoch}` : ''}）`} ariaLabel="上报分支实测进展" wide busy={busy} error={modalErr} onClose={() => openModal(null)}>
          <form noValidate onSubmit={e => {
            e.preventDefault();
            setModalErr(null);
            const fd = new FormData(e.currentTarget);
            const runLabel = String(fd.get('run_label') || '').trim();
            const summary = String(fd.get('summary') || '').trim();
            if (!runLabel || !summary) {
              setModalErr(new Error('请填写实验/里程碑名称与本轮结论摘要'));
              return;
            }
            const hasMetric = msIncludeMetric === 'yes';
            const evidenceRef = String(fd.get('evidence_ref') || '').trim();
            let metricPayload: Record<string, unknown> | undefined;
            if (hasMetric) {
              const rawTtft = String(fd.get('ttft_ms') || '').trim();
              const rawTpot = String(fd.get('tpot_ms') || '').trim();
              const rawTps = String(fd.get('throughput_tps') || '').trim();
              if (!rawTtft && !rawTpot && !rawTps) {
                setModalErr(new Error('已选择「录入实测性能与精度」，请至少填入一项真实测得的性能指标（不提供默认示例假数据）'));
                return;
              }
              const parseOpt = (raw: string, label: string, max: number) => {
                if (!raw) return null;
                const n = Number(raw);
                if (!Number.isFinite(n) || n <= 0 || n > max) {
                  throw new Error(`${label} 必须为有限正数且不超过 ${max.toLocaleString()}`);
                }
                return n;
              };
              try {
                const ttft_ms = parseOpt(rawTtft, 'TTFT (ms)', 1_000_000);
                const tpot_ms = parseOpt(rawTpot, 'TPOT (ms)', 1_000_000);
                const throughput_tps = parseOpt(rawTps, '吞吐 (tok/s)', 10_000_000);
                const accuracy_ok = msAccuracy === 'yes' ? true : msAccuracy === 'no' ? false : null;
                if (accuracy_ok === true && evidenceRef.length < 3) {
                  setModalErr(new Error('标记精度通过并参与自动达标评定时，必须填写实测证据引用（至少 3 字符，如 results/hot32.json 或 dsh://session-...）'));
                  return;
                }
                metricPayload = {
                  ttft_ms,
                  tpot_ms,
                  throughput_tps,
                  accuracy_ok,
                  accuracy_note: accuracy_ok === true ? '已附实测证据对拍通过' : accuracy_ok === false ? '精度未通过' : '尚未完成精度验证',
                };
              } catch (valErr) {
                setModalErr(valErr);
                return;
              }
            }
            const rawScope = String(fd.get('eval_scope') || '').trim();
            void runMilestone({
              branch_key: modal.branch_key,
              expected_objective_version: baseVer,
              expected_branch_epoch: baseEpoch,
              run_label: runLabel,
              summary,
              tokens_delta: Math.max(0, Math.round(Number(fd.get('tokens_delta') || 0))),
              has_progress: String(fd.get('has_progress')) === 'yes',
              evidence_ref: evidenceRef,
              ...(rawScope ? { config: { scope: rawScope } } : {}),
              ...(metricPayload ? { metric: metricPayload } : {}),
            }, `分支 ${modal.branch_key} 进展已入库`);
          }}>
            <div className="dialog-body">
              {remoteChanged && (
                <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px' }}>
                  {remoteVerChanged
                    ? `目标已更新至 v${wf.objective_version}（当前表单基于旧目标 v${baseVer}），直接提交将被 409 拦截以防旧目标成绩混入新版本。`
                    : `分支 ${modal.branch_key} 代次已变更为 epoch ${curEpoch}（当前表单基于旧代次 epoch ${baseEpoch}，期间发生过暂停/恢复/切流），直接提交将被 409 拦截。`}
                </div>
              )}
              <small className="muted">默认仅记录文本进展，不预填假性能数值；仅当附带真实测得指标、有效证据引用（≥3 字符）且精度门禁实测通过时，才会参与当前目标版本的最优评选与自动收敛。</small>
              <Field label="实验/里程碑名称"><input name="run_label" placeholder="例如：hot32 并发桶优化实测 v1" required /></Field>
              <Field label="本轮结论摘要"><textarea name="summary" rows={2} placeholder="简要说明改动、现象及实测结果…" required /></Field>
              <div className="tuning-form-grid">
                <Field label="本轮 Token 消耗"><input name="tokens_delta" type="number" min="0" defaultValue="0" /></Field>
                <Field label="是否有实质进展">
                  <select name="has_progress" defaultValue="yes">
                    <option value="yes">有进展（重置无进展计数）</option>
                    <option value="no">无进展（计入柔性守护轮次）</option>
                  </select>
                </Field>
                <Field label="附带实测指标">
                  <select name="include_metric" value={msIncludeMetric} onChange={e => setMsIncludeMetric(e.target.value as 'no' | 'yes')}>
                    <option value="no">仅文本阶段进展（默认安全）</option>
                    <option value="yes">是，录入真实测得的性能与精度</option>
                  </select>
                </Field>
                <Field label="实测证据引用（参与自动达标必填，≥3 字符）">
                  <input name="evidence_ref" placeholder="例如：results/hot32.json 或 dsh://session-..." />
                </Field>
                {msIncludeMetric === 'yes' && (
                  <>
                    <Field label="精度门禁">
                      <select name="accuracy_ok" value={msAccuracy} onChange={e => setMsAccuracy(e.target.value as '' | 'yes' | 'no')}>
                        <option value="">未验证（默认，不触发自动达标）</option>
                        <option value="yes">实测通过 (accuracy_ok = true)</option>
                        <option value="no">未通过 (accuracy_ok = false)</option>
                      </select>
                    </Field>
                    <Field label="测试口径（明确归因窗口）">
                      <select name="eval_scope" defaultValue="">
                        <option value="">未标注</option>
                        <option value="formal_accept">正式验收口径</option>
                        <option value="full_batch">全批含首波开销</option>
                        <option value="end_to_end">端到端全链路</option>
                        <option value="warm_steady">预热后稳态窗口</option>
                        <option value="cold_baseline">冷缓存基线</option>
                        <option value="exploratory">快速探索/单算子</option>
                      </select>
                    </Field>
                    <Field label="TTFT (ms)"><input name="ttft_ms" type="number" step="any" min="0.1" max="1000000" placeholder="例如 420" /></Field>
                    <Field label="TPOT (ms)"><input name="tpot_ms" type="number" step="any" min="0.1" max="1000000" placeholder="例如 21.5" /></Field>
                    <Field label="吞吐 (tok/s)"><input name="throughput_tps" type="number" step="any" min="0.1" max="10000000" placeholder="例如 128" /></Field>
                  </>
                )}
              </div>
            </div>
            <div className="dialog-foot">
              <div className="row-actions">
                {remoteChanged && (
                  <button type="button" className="button" disabled={busy} onClick={() => openModal({ kind: 'milestone', branch_key: modal.branch_key, baseVersion: Number(wf.objective_version) })}>
                    切换为目标 v{wf.objective_version}
                  </button>
                )}
              </div>
              <div className="row-actions">
                <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
                <button type="submit" className="button primary" disabled={busy}>提交进展</button>
              </div>
            </div>
          </form>
        </TuningModal>
        );
      })()}

      {modal?.kind === 'ask_branch' && canAskCrossBranch && (() => {
        const askFromBranches = canManageWorkflow ? branches : branches.filter(b => editableBranchSet.has(String(b.branch_key)));
        return (
        <TuningModal title="发起跨分支协作提问 / 能力中继（含 DFS 环路拦截）" ariaLabel="跨分支协作提问" busy={busy} error={modalErr} onClose={() => openModal(null)}>
          <form onSubmit={e => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const rHint = String(fd.get('resource_hint') || '').trim();
            void runControl({
              action: 'ask_branch',
              from_branch: String(fd.get('from_branch')),
              to_branch: String(fd.get('to_branch')),
              kind: String(fd.get('kind') || 'question'),
              ...(rHint ? { resource_hint: rHint } : {}),
              question: String(fd.get('question') || '').trim(),
            }, '跨分支求助/提问已发送并触发目标分支唤醒', { inModal: true }).catch(() => {});
          }}>
            <div className="dialog-body">
              <div className="tuning-form-grid">
                <Field label="提问分支">
                  <select name="from_branch" defaultValue={askFromBranches[0]?.branch_key || branches[0]?.branch_key}>
                    {askFromBranches.map(b => <option value={b.branch_key} key={b.id}>{b.branch_key}</option>)}
                  </select>
                </Field>
                <Field label="目标被唤醒分支（受限时优先选 lead）">
                  <select name="to_branch" defaultValue={branches.find(b => b.branch_key === 'lead')?.branch_key || branches[0]?.branch_key}>
                    {branches.map(b => <option value={b.branch_key} key={b.id}>{b.branch_key}</option>)}
                  </select>
                </Field>
                <Field label="协作类型">
                  <select name="kind" defaultValue="question">
                    <option value="question">💬 普通跨分支提问</option>
                    <option value="resource_fetch">🛰️ 容器受限 · 请求主控代取私有仓/文件</option>
                    <option value="network_blocked">🌐 网络/Docker 受阻求助</option>
                    <option value="conflict_arbitration">⚖️ 资源/文件冲突请求主控仲裁</option>
                  </select>
                </Field>
                <Field label="涉及仓库/镜像/路径提示（可选）">
                  <input name="resource_hint" placeholder="例如：github:org/repo@main:path/to/file 或 registry/image:tag" />
                </Field>
              </div>
              <Field label="求助/协作问题内容">
                <textarea name="question" rows={3} placeholder="请明确说明需要代取的文件/镜像、网络报错详情或决策仲裁问题…" required />
              </Field>
            </div>
            <div className="dialog-foot">
              <button type="button" className="button" onClick={() => openModal(null)} disabled={busy}>取消</button>
              <button type="submit" className="button primary" disabled={busy}>发送并唤醒目标分支</button>
            </div>
          </form>
        </TuningModal>
        );
      })()}
      {closeoutOpen && canManageWorkflow && (
        <CloseoutModal
          wf={wf}
          branches={branches}
          overseers={overseers}
          findings={oversightFindings}
          goalEval={goalEval}
          closeoutState={closeoutState}
          candidate={best}
          busy={busy}
          onOpenOversight={() => {
            setCloseoutOpen(false);
            selectBottomTab('oversight');
          }}
          onControl={async (body, okMsg) => {
            const res = await runControl(body, okMsg, { inModal: true });
            if (body.action === 'complete_closeout' || body.action === 'submit_delivery') setCloseoutOpen(false);
            return res;
          }}
          onClose={() => setCloseoutOpen(false)}
        />
      )}
    </section>
  );
}
