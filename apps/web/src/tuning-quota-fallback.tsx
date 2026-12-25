import { useEffect, useRef, useState } from 'react';
import { api, type Identity, type Row } from './core';
import { HarnessModelEffortPicker, type ModelsByHarness } from './tuning-subtask';

export type QuotaFallbackDraft = {
  id: string;
  source: 'self' | 'colleague';
  member_id: string;
  member_name?: string;
  agent_id: string;
  agent_name?: string;
  agent_kind?: string;
  harness: 'dsh' | 'codex' | 'agy';
  llm_provider: string;
  llm_model: string;
  reasoning_effort: string;
  status: 'ready' | 'pending_acceptance' | 'declined';
  codexweb_grant_id?: string | null;
  note: string;
};

const HARNESS_OPTS: Array<{ id: 'codex' | 'agy' | 'dsh'; label: string }> = [
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'AGY' },
  { id: 'dsh', label: 'DSH' },
];

const EFFORT_OPTS: Array<{ id: string; label: string }> = [
  { id: '', label: '跟随默认' },
  { id: 'low', label: '低 (low)' },
  { id: 'medium', label: '中 (medium)' },
  { id: 'high', label: '高 (high)' },
  { id: 'xhigh', label: '超高 (xhigh)' },
];

export function normalizeQuotaFallbackDrafts(raw: unknown): QuotaFallbackDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(x => x && typeof x === 'object')
    .map((x: Row, i: number) => ({
      id: String(x.id || `qfb_local_${i}`),
      source: x.source === 'colleague' ? 'colleague' : 'self',
      member_id: String(x.member_id || ''),
      member_name: x.member_name ? String(x.member_name) : undefined,
      agent_id: String(x.agent_id || ''),
      agent_name: x.agent_name ? String(x.agent_name) : undefined,
      agent_kind: x.agent_kind ? String(x.agent_kind) : undefined,
      harness: (x.harness === 'agy' || x.harness === 'dsh' ? x.harness : 'codex') as 'dsh' | 'codex' | 'agy',
      llm_provider: String(x.llm_provider || ''),
      llm_model: String(x.llm_model || ''),
      reasoning_effort: String(x.reasoning_effort || ''),
      status: (x.status === 'pending_acceptance' || x.status === 'declined' ? x.status : 'ready') as 'ready' | 'pending_acceptance' | 'declined',
      codexweb_grant_id: x.codexweb_grant_id ? String(x.codexweb_grant_id) : null,
      note: String(x.note || ''),
    }));
}

export function QuotaFallbackEditor({
  workflowId,
  branchKey,
  isMaster,
  currentAgentId,
  currentHarness,
  myInstances,
  colleagues,
  value,
  disabled,
  onChange,
}: {
  workflowId: string;
  branchKey: string;
  isMaster: boolean;
  currentAgentId: string;
  currentHarness: 'dsh' | 'codex' | 'agy';
  myInstances: Row[];
  colleagues: Row[];
  value: QuotaFallbackDraft[];
  disabled?: boolean;
  onChange: (next: QuotaFallbackDraft[]) => void;
}) {
  const [modelsCache, setModelsCache] = useState<Record<string, ModelsByHarness>>({});
  const [loadingKeys, setLoadingKeys] = useState<Record<string, boolean>>({});
  const fetchedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    for (const item of value) {
      if (!item.agent_id) continue;
      if (item.source === 'colleague' && (!item.codexweb_grant_id || item.status !== 'ready')) continue;
      const cacheKey = item.source === 'colleague'
        ? `grant:${item.codexweb_grant_id}:${item.agent_id}`
        : `self:${item.agent_id}`;
      if (fetchedRef.current.has(cacheKey)) continue;
      fetchedRef.current.add(cacheKey);
      setLoadingKeys(prev => ({ ...prev, [cacheKey]: true }));
      const qs = item.source === 'colleague' && item.codexweb_grant_id
        ? `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(item.agent_id)}&workflow_id=${encodeURIComponent(workflowId)}&grant_id=${encodeURIComponent(item.codexweb_grant_id)}&models_only=1`
        : `/tuning/codexweb/catalog?agent_id=${encodeURIComponent(item.agent_id)}&models_only=1`;
      api<Row>(qs)
        .then(res => {
          const mbh = res?.models_by_harness || res?.models;
          if (mbh && typeof mbh === 'object') {
            setModelsCache(prev => ({ ...prev, [cacheKey]: mbh as ModelsByHarness }));
          }
        })
        .catch(() => {})
        .finally(() => {
          setLoadingKeys(prev => ({ ...prev, [cacheKey]: false }));
        });
    }
  }, [value, workflowId]);

  const addFallback = (source: 'self' | 'colleague') => {
    if (value.length >= 8) return;
    const id = `qfb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    if (source === 'self') {
      const otherInst = myInstances.find(a => String(a.id) !== String(currentAgentId));
      const picked = otherInst || myInstances[0];
      const nextHarness: 'codex' | 'agy' = otherInst
        ? (currentHarness === 'agy' ? 'agy' : 'codex')
        : (currentHarness === 'agy' ? 'codex' : 'agy');
      onChange([
        ...value,
        {
          id,
          source: 'self',
          member_id: '',
          agent_id: picked ? String(picked.id) : currentAgentId,
          agent_name: picked ? String(picked.name || picked.id) : '',
          agent_kind: picked ? String(picked.kind || 'external') : 'external',
          harness: nextHarness,
          llm_provider: '',
          llm_model: '',
          reasoning_effort: '',
          status: 'ready',
          codexweb_grant_id: null,
          note: '',
        },
      ]);
    } else {
      const firstColleague = colleagues[0];
      onChange([
        ...value,
        {
          id,
          source: 'colleague',
          member_id: firstColleague ? String(firstColleague.id) : '',
          member_name: firstColleague ? String(firstColleague.name || firstColleague.id) : '',
          agent_id: '',
          agent_name: '',
          agent_kind: '',
          harness: currentHarness === 'agy' ? 'agy' : 'codex',
          llm_provider: '',
          llm_model: '',
          reasoning_effort: '',
          status: 'pending_acceptance',
          codexweb_grant_id: null,
          note: '',
        },
      ]);
    }
  };

  const updateAt = (idx: number, patch: Partial<QuotaFallbackDraft>) => {
    const next = value.map((item, i) => (i === idx ? { ...item, ...patch } : item));
    onChange(next);
  };

  const moveAt = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= value.length) return;
    const next = [...value];
    const [removed] = next.splice(idx, 1);
    next.splice(target, 0, removed);
    onChange(next);
  };

  const removeAt = (idx: number) => {
    onChange(value.filter((_, i) => i !== idx));
  };

  const readyCount = value.filter(v => v.status === 'ready').length;

  return (
    <div
      className="quota-fallback-section"
      data-testid={`quota-fallback-editor-${branchKey}`}
      style={{
        display: 'grid',
        gap: 10,
        padding: '10px 12px',
        background: 'var(--bg-soft, #f7f5fe)',
        borderRadius: 10,
        border: '1px solid var(--stroke, #dfd8f7)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '.84rem' }}>
            🛡️ 额度耗尽自动切换备选{isMaster ? '（主控防断链）' : ''}
          </strong>
          <span className={`tuning-pill ${readyCount > 0 ? 'quota-ok' : ''}`}>
            已就绪 {readyCount}/{value.length}
          </span>
        </div>
        <div className="row-actions" style={{ gap: 6 }}>
          <button
            type="button"
            className="dag-mini-btn"
            disabled={disabled || value.length >= 8 || myInstances.length === 0}
            data-testid={`quota-fallback-add-self-${branchKey}`}
            onClick={() => addFallback('self')}
          >
            + 本人备选实例
          </button>
          {colleagues.length > 0 && (
            <button
              type="button"
              className="dag-mini-btn"
              disabled={disabled || value.length >= 8}
              data-testid={`quota-fallback-add-colleague-${branchKey}`}
              onClick={() => addFallback('colleague')}
            >
              + 同事备选实例
            </button>
          )}
        </div>
      </div>
      <div className="muted" style={{ fontSize: '.76rem', lineHeight: 1.45 }}>
        当本节点当前实例/模型触发额度耗尽（<code>usage_limited</code> 或剩余 <code>0%</code>）时，系统将按优先级自动无缝切换至第一个已就绪备选，自动同步算力凭据、交接附件、未决问答与中断指令并继续执行。
      </div>

      {value.length === 0 ? (
        <div className="muted" style={{ fontSize: '.77rem', padding: '4px 0' }}>
          暂未配置备选模型。{isMaster ? '强烈建议为主控至少配置 1 个本人其他实例或跨 Harness 备选，防止主控额度耗尽导致所有子任务失去裁决。' : '可按需添加本人其他实例/Harness 或同事预授权实例作为兜底。'}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {value.map((item, idx) => {
            const cacheKey = item.source === 'colleague'
              ? `grant:${item.codexweb_grant_id}:${item.agent_id}`
              : `self:${item.agent_id}`;
            const cachedModels = modelsCache[cacheKey] || null;
            const isLoadingModels = Boolean(loadingKeys[cacheKey]);
            const canPickLiveModels = item.source === 'self' || (item.status === 'ready' && Boolean(item.codexweb_grant_id));
            return (
              <div
                key={item.id}
                data-testid={`quota-fallback-row-${branchKey}-${idx}`}
                style={{
                  display: 'grid',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--bg-card, #ffffff)',
                  border: '1px solid var(--stroke, #e2dcf5)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="tuning-pill mono">#{idx + 1}</span>
                    <span className={`tuning-pill ${item.source === 'colleague' ? 'overlay' : 'formal'}`}>
                      {item.source === 'colleague' ? '🤝 同事实例' : '🖥️ 本人实例'}
                    </span>
                    <span className={`tuning-pill ${item.status === 'ready' ? 'quota-ok' : item.status === 'declined' ? 'danger' : 'warn'}`}>
                      {item.status === 'ready' ? '✅ 已就绪' : item.status === 'declined' ? '🚫 同事已谢绝' : '⏳ 保存后待同事确认预授权'}
                    </span>
                  </div>
                  <div className="row-actions" style={{ gap: 4 }}>
                    <button type="button" className="dag-mini-btn" disabled={disabled || idx === 0} onClick={() => moveAt(idx, -1)} title="上移优先级">↑</button>
                    <button type="button" className="dag-mini-btn" disabled={disabled || idx === value.length - 1} onClick={() => moveAt(idx, 1)} title="下移优先级">↓</button>
                    <button type="button" className="dag-mini-btn" disabled={disabled} onClick={() => removeAt(idx)} title="移除该备选">删除</button>
                  </div>
                </div>

                <div className="tuning-form-grid" style={{ gap: 8 }}>
                  {item.source === 'self' ? (
                    <label style={{ display: 'grid', gap: 4, fontSize: '.78rem' }}>
                      <span className="muted">本人 CodexWeb 实例</span>
                      <select
                        disabled={disabled}
                        value={item.agent_id}
                        data-testid={`quota-fallback-agent-${branchKey}-${idx}`}
                        onChange={e => {
                          const aid = e.target.value;
                          const found = myInstances.find(a => String(a.id) === aid);
                          updateAt(idx, {
                            agent_id: aid,
                            agent_name: found ? String(found.name || aid) : aid,
                            agent_kind: found ? String(found.kind || 'external') : 'external',
                            llm_provider: '',
                            llm_model: '',
                            reasoning_effort: '',
                          });
                        }}
                      >
                        {myInstances.map(a => (
                          <option key={String(a.id)} value={String(a.id)}>
                            {a.name}{a.kind === 'external' ? '（外部）' : '（托管）'}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <label style={{ display: 'grid', gap: 4, fontSize: '.78rem' }}>
                      <span className="muted">备选同事{item.status === 'ready' && item.agent_name ? `（已授权实例：${item.agent_name}）` : ''}</span>
                      <select
                        disabled={disabled}
                        value={item.member_id}
                        data-testid={`quota-fallback-colleague-${branchKey}-${idx}`}
                        onChange={e => {
                          const mid = e.target.value;
                          const mem = colleagues.find(m => String(m.id) === mid);
                          updateAt(idx, {
                            member_id: mid,
                            member_name: mem ? String(mem.name || mid) : mid,
                            agent_id: '',
                            agent_name: '',
                            codexweb_grant_id: null,
                            status: 'pending_acceptance',
                            llm_provider: '',
                            llm_model: '',
                            reasoning_effort: '',
                          });
                        }}
                      >
                        <option value="">请选择同事…</option>
                        {colleagues.map(m => (
                          <option key={String(m.id)} value={String(m.id)}>
                            {m.name} (@{m.id})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  <label style={{ display: 'grid', gap: 4, fontSize: '.78rem' }}>
                    <span className="muted">执行 Harness</span>
                    <select
                      disabled={disabled}
                      value={item.harness}
                      data-testid={`quota-fallback-harness-${branchKey}-${idx}`}
                      onChange={e => {
                        const nextH = e.target.value as 'dsh' | 'codex' | 'agy';
                        updateAt(idx, { harness: nextH, llm_provider: '', llm_model: '', reasoning_effort: '' });
                      }}
                    >
                      {HARNESS_OPTS.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}
                    </select>
                  </label>
                </div>

                {canPickLiveModels ? (
                  <HarnessModelEffortPicker
                    harness={item.harness}
                    modelsByHarness={cachedModels}
                    loading={isLoadingModels}
                    model={item.llm_model}
                    effort={item.reasoning_effort}
                    disabled={disabled}
                    sourceNote={item.source === 'colleague' && item.member_id ? `来自 @${item.member_id} 预授权实例（隐私目录已隔离）` : ''}
                    testIdPrefix={`quota-fallback-model-${branchKey}-${idx}`}
                    onChange={v => updateAt(idx, {
                      llm_provider: v.llm_provider,
                      llm_model: v.llm_model,
                      reasoning_effort: v.reasoning_effort,
                    })}
                  />
                ) : (
                  <div className="tuning-form-grid" style={{ gap: 8 }}>
                    <label style={{ display: 'grid', gap: 4, fontSize: '.78rem' }}>
                      <span className="muted">期望模型（选填 · 同事确认时可微调）</span>
                      <input
                        disabled={disabled}
                        value={item.llm_model}
                        placeholder="留空则跟随同事实例默认模型"
                        onChange={e => updateAt(idx, { llm_model: e.target.value })}
                      />
                    </label>
                    <label style={{ display: 'grid', gap: 4, fontSize: '.78rem' }}>
                      <span className="muted">思考强度</span>
                      <select
                        disabled={disabled}
                        value={item.reasoning_effort}
                        onChange={e => updateAt(idx, { reasoning_effort: e.target.value })}
                      >
                        {EFFORT_OPTS.map(ef => <option key={ef.id} value={ef.id}>{ef.label}</option>)}
                      </select>
                    </label>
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

export function QuotaFallbackInviteBanner({
  wf,
  branches,
  me,
  busy,
  onRunControl,
}: {
  wf: Row;
  branches: Row[];
  me: Identity | null;
  busy: boolean;
  onRunControl: (body: Record<string, unknown>, okMsg: string) => Promise<void>;
}) {
  const myId = String(me?.member?.id || '');
  const pendingInvites: Array<{ branch: Row; fallback: Row }> = [];
  if (myId) {
    for (const b of branches || []) {
      const qfs = Array.isArray(b.runtime_context_json?.quota_fallbacks) ? b.runtime_context_json.quota_fallbacks : [];
      for (const qf of qfs) {
        if (qf?.source === 'colleague' && String(qf.member_id || '') === myId && qf.status === 'pending_acceptance') {
          pendingInvites.push({ branch: b, fallback: qf });
        }
      }
    }
  }

  const [myAgents, setMyAgents] = useState<Row[]>([]);
  const [selectedAgents, setSelectedAgents] = useState<Record<string, string>>({});
  const [selectedHarnesses, setSelectedHarnesses] = useState<Record<string, 'codex' | 'agy' | 'dsh'>>({});

  useEffect(() => {
    if (!pendingInvites.length) return;
    api<{ instances?: Row[] }>('/tuning/codexweb/instances')
      .then(res => {
        const list = Array.isArray(res?.instances) ? res.instances.filter(a => a.state === 'ready' || a.kind === 'external' || a.kind === 'managed') : [];
        setMyAgents(list);
      })
      .catch(() => {});
  }, [pendingInvites.length]);

  if (!pendingInvites.length) return null;

  return (
    <div
      className="wf-status-banner tone-info"
      data-testid="quota-fallback-invite-banner"
      style={{ marginBottom: 8 }}
    >
      <div className="wf-status-banner-main">
        <div className="wf-status-banner-head">
          <strong>🔋 额度耗尽备选预授权邀请（{pendingInvites.length} 项待您确认）</strong>
        </div>
        <div className="wf-status-banner-body" style={{ display: 'grid', gap: 8, marginTop: 4 }}>
          {pendingInvites.map(({ branch, fallback }) => {
            const key = `${branch.branch_key}:${fallback.id}`;
            const aid = selectedAgents[key] || (myAgents[0] ? String(myAgents[0].id) : '');
            const h = selectedHarnesses[key] || ((fallback.harness === 'agy' || fallback.harness === 'dsh' ? fallback.harness : 'codex') as 'codex' | 'agy' | 'dsh');
            const isMaster = branch.role === 'master' || branch.branch_key === 'lead';
            return (
              <div
                key={key}
                data-testid={`quota-fallback-invite-${branch.branch_key}`}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}
              >
                <span style={{ fontSize: '.82rem' }}>
                  任务负责人 @{wf.created_by} 邀请您作为 <b>{branch.branch_key}{isMaster ? '（主控）' : ''}</b> 的额度耗尽备选实例
                  （期望 <b>{String(fallback.harness || 'codex').toUpperCase()}</b>{fallback.llm_model ? ` · ${fallback.llm_model}` : ''}）
                </span>
                <div className="row-actions" style={{ gap: 6 }}>
                  <select
                    value={aid}
                    disabled={busy || !myAgents.length}
                    onChange={e => setSelectedAgents(prev => ({ ...prev, [key]: e.target.value }))}
                    style={{ fontSize: '.78rem', padding: '2px 6px' }}
                  >
                    {myAgents.length === 0 ? (
                      <option value="">无可用 CodexWeb 实例</option>
                    ) : myAgents.map(a => (
                      <option key={String(a.id)} value={String(a.id)}>{a.name}</option>
                    ))}
                  </select>
                  <select
                    value={h}
                    disabled={busy}
                    onChange={e => setSelectedHarnesses(prev => ({ ...prev, [key]: e.target.value as 'codex' | 'agy' | 'dsh' }))}
                    style={{ fontSize: '.78rem', padding: '2px 6px' }}
                  >
                    {HARNESS_OPTS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                  <button
                    type="button"
                    className="button primary"
                    style={{ padding: '4px 10px', fontSize: '.78rem' }}
                    disabled={busy || !aid}
                    data-testid={`quota-fallback-accept-${branch.branch_key}`}
                    onClick={() => onRunControl(
                      {
                        action: 'accept_quota_fallback',
                        branch_key: branch.branch_key,
                        fallback_id: fallback.id,
                        agent_id: aid,
                        harness: h,
                      },
                      `已预授权实例作为 ${branch.branch_key} 的额度耗尽自动备选`,
                    )}
                  >
                    ✅ 同意预授权
                  </button>
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={busy}
                    data-testid={`quota-fallback-decline-${branch.branch_key}`}
                    onClick={() => onRunControl(
                      {
                        action: 'decline_quota_fallback',
                        branch_key: branch.branch_key,
                        fallback_id: fallback.id,
                      },
                      `已谢绝 ${branch.branch_key} 的备选预授权邀请`,
                    )}
                  >
                    谢绝
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
