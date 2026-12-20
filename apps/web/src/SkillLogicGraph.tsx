import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './core';

type Row = Record<string, any>;

type GraphNode = {
  id: string;
  index: number;
  title: string;
  summary: string;
  kind: 'start' | 'stage' | 'loop_step' | 'gate' | 'branch' | 'exit';
  lane: 'main' | 'side';
  in_loop?: boolean;
  col: number;
  row: number;
  skill: string;
  status: 'active' | 'done' | 'waiting' | 'blocked' | 'pending' | 'skipped';
  visits: number;
  evidence?: string;
  live_note?: string;
};

type GraphEdge = {
  from: string;
  to: string;
  type: 'flow' | 'loop' | 'branch' | 'pass' | 'fail';
  label?: string;
  active?: boolean;
  passed?: boolean;
};

export type SkillGraphData = {
  version: number;
  skill: string;
  title: string;
  description?: string;
  source_path: string;
  source_mode?: string;
  sha256: string;
  sha256_full?: string;
  updated_at?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  loop?: null | {
    label: string;
    from_id: string;
    to_id: string;
    node_ids: string[];
  };
  runtime?: {
    active_node_id: string | null;
    active_edge_type: string | null;
    loop_round: number;
    has_iterated: boolean;
    loop_animating: boolean;
    is_live_running: boolean;
    summary: string;
    live_activity?: string;
    experiments_count?: number;
    turns_count?: number;
    repeats_count?: number | null;
    repeats_known_sum?: number | null;
    repeats_missing_batches?: number;
    branch_goal_met?: boolean;
    branch_adopted?: boolean;
    unmapped_steps?: Row[];
    operator_attribution?: Row;
    external_job_status?: string | null;
  };
};

const NODE_STATUS_TEXT: Record<string, string> = {
  active: '执行中',
  done: '已完成',
  waiting: '等待中',
  blocked: '已阻塞',
  pending: '待执行',
  skipped: '已跳过',
  running: '执行中',
};

const NODE_KIND_TEXT: Record<string, string> = {
  start: '起点',
  stage: '阶段',
  loop_step: '循环环节',
  gate: '决策闸门',
  branch: '条件分支',
  exit: '收口交付',
};

export type SkillVersionMeta = {
  sha256: string;
  sha256_full?: string;
  updated_at?: string;
  source_path?: string;
  source_mode?: string;
  title?: string;
};

export function SkillLogicGraph({
  branchKey,
  projectPath,
  targetAgentId,
  boundSkills,
  primaryGraph,
  skillVersions,
  onForceRefresh,
}: {
  branchKey: string;
  projectPath: string;
  targetAgentId: string;
  boundSkills: string[];
  primaryGraph: SkillGraphData | null;
  skillVersions?: Record<string, SkillVersionMeta>;
  onForceRefresh?: () => Promise<void> | void;
}) {
  const primarySkillName = primaryGraph?.skill || boundSkills[0] || '';
  const [activeSkill, setActiveSkill] = useState<string>(primarySkillName);
  const [secondary, setSecondary] = useState<{ key: string; graph: SkillGraphData | null } | null>(null);
  const [retry, setRetry] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(false);
  const [hotReloadNotice, setHotReloadNotice] = useState<{ skill: string; from: string; to: string } | null>(null);
  const seenShaRef = useRef<Map<string, string>>(new Map());
  const wrapRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);
  const [wrapWidth, setWrapWidth] = useState<number>(840);
  const isPrimary = activeSkill === primarySkillName || !boundSkills.includes(activeSkill);
  const liveActiveSha = skillVersions?.[activeSkill]?.sha256 || '';
  const query = isPrimary ? '' : `/tuning/skills/graph?skill=${encodeURIComponent(activeSkill)}&project_path=${encodeURIComponent(projectPath || '')}&agent_id=${encodeURIComponent(targetAgentId || 'managed-default')}`;
  const secondaryKey = `${branchKey}:${query}:${liveActiveSha}:${retry}`;
  const graph = isPrimary ? primaryGraph : secondary?.key === secondaryKey ? secondary.graph : (secondary?.graph?.skill === activeSkill ? secondary.graph : null);
  const hasGraph = Boolean(graph?.nodes?.length);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect?.width || 840;
      if (w > 120) setWrapWidth(w);
    });
    ro.observe(el);
    setWrapWidth(el.clientWidth || 840);
    return () => ro.disconnect();
  }, [branchKey, hasGraph]);

  useEffect(() => {
    setActiveSkill(primarySkillName);
  }, [branchKey, primarySkillName, projectPath, targetAgentId]);

  useEffect(() => {
    setSelectedId(null);
    setZoom(false);
  }, [activeSkill, graph?.sha256, branchKey]);

  // Detect live SKILL.md updates (both primary AND secondary skills) and surface a non-intrusive hot-reload badge!
  useEffect(() => {
    const sk = graph?.skill || '';
    const sha = graph?.sha256 || '';
    if (!sk || !sha) return;
    const mapKey = `${branchKey}:${sk}`;
    const prev = seenShaRef.current.get(mapKey);
    seenShaRef.current.set(mapKey, sha);
    if (prev && prev !== sha) {
      setHotReloadNotice({ skill: sk, from: prev, to: sha });
      const timer = window.setTimeout(() => {
        setHotReloadNotice(cur => (cur && cur.to === sha && cur.skill === sk ? null : cur));
      }, 12000);
      return () => window.clearTimeout(timer);
    }
  }, [branchKey, graph?.skill, graph?.sha256]);

  useEffect(() => {
    if (selectedId) inspectorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  useEffect(() => {
    if (wrapRef.current) wrapRef.current.scrollLeft = 0;
  }, [zoom, activeSkill]);

  // Only the primary graph carries branch events. Never display those events on another Skill.
  // Automatically re-fetches whenever skillVersions[activeSkill].sha256 updates on disk!
  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    api<SkillGraphData>(query).then(g => {
      if (cancelled) return;
      setSecondary({ key: secondaryKey, graph: {
        ...g,
        nodes: (g.nodes || []).map(n => ({ ...n, status: 'pending', visits: 0, live_note: '', evidence: '' })),
        edges: (g.edges || []).map(e => ({ ...e, active: false, passed: false })),
        runtime: undefined,
      } });
    }).catch(() => {
      if (!cancelled) setSecondary({ key: secondaryKey, graph: null });
    });
    return () => { cancelled = true; };
  }, [query, secondaryKey]);

  function refreshGraph() {
    if (isPrimary) void onForceRefresh?.();
    else setRetry(n => n + 1);
  }

  const layout = useMemo(() => {
    if (!graph?.nodes?.length) return null;
    const mainNodes = graph.nodes.filter(n => n.lane === 'main').sort((a, b) => a.col - b.col);
    const sideNodes = graph.nodes.filter(n => n.lane === 'side').sort((a, b) => a.col - b.col);

    // Reflow the graph, never scale down its labels. Leave room for branch and loop captions.
    const PAD_X = 16;
    const TOP_PAD = graph.loop ? 44 : 16;
    const GAP_X = mainNodes.length > 6 ? 38 : 44;
    const LOOP_ARC_DROP = graph.loop ? 58 : 0;
    const SIDE_H = 82;

    const occupied = new Set<number>();
    const sideCols = sideNodes.map(node => {
      let c = node.col;
      while (occupied.has(c)) c++;
      occupied.add(c);
      return c;
    });
    const cols = 1 + Math.max(0, ...mainNodes.map(n => n.col), ...sideCols);
    const available = Math.floor((wrapWidth - 2 * PAD_X - GAP_X * (cols - 1)) / cols);
    const compact = available < 128;
    const NODE_W = compact ? 174 : Math.min(196, available);
    const longTitle = mainNodes.some(n => n.title.length > 2 * Math.floor((NODE_W - 23) / 15));
    const NODE_H = longTitle ? 126 : 86;
    const SIDE_ROW_Y = TOP_PAD + NODE_H + (graph.loop ? LOOP_ARC_DROP + 36 : 48);

    const colX = (col: number) => PAD_X + col * (NODE_W + GAP_X);
    const pos = new Map<string, { x: number; y: number; w: number; h: number; node: GraphNode }>();

    for (const n of mainNodes) {
      pos.set(n.id, { x: colX(n.col), y: TOP_PAD, w: NODE_W, h: NODE_H, node: n });
    }
    sideNodes.forEach((sn, i) => {
      pos.set(sn.id, { x: colX(sideCols[i]), y: SIDE_ROW_Y, w: NODE_W, h: SIDE_H, node: sn });
    });
    const width = PAD_X * 2 + cols * NODE_W + (cols - 1) * GAP_X;
    const height = sideNodes.length > 0
      ? SIDE_ROW_Y + SIDE_H + 14
      : TOP_PAD + NODE_H + (graph.loop ? LOOP_ARC_DROP + 20 : 18);

    // Loop frame bounding box around main loop nodes
    let loopBox: null | { x: number; y: number; w: number; h: number } = null;
    if (graph.loop && graph.loop.node_ids?.length) {
      const loopCoords = graph.loop.node_ids.map(id => pos.get(id)).filter(Boolean) as Array<{ x: number; y: number; w: number; h: number }>;
      if (loopCoords.length) {
        const minX = Math.min(...loopCoords.map(c => c.x)) - 10;
        const maxX = Math.max(...loopCoords.map(c => c.x + c.w)) + 10;
        loopBox = { x: minX, y: TOP_PAD - 30, w: maxX - minX, h: NODE_H + 42 };
      }
    }

    return { width, height, pos, mainNodes, sideNodes, compact, loopBox, loopArcY: TOP_PAD + NODE_H + LOOP_ARC_DROP - 8 };
  }, [graph, wrapWidth]);

  if (!graph || !layout) {
    return (
      <div className="skill-flow-box" data-testid={`skill-flow-${branchKey}`}>
        <div className="skill-flow-head">
          <small className="muted">
            {isPrimary ? '主 Skill 暂无可展示的步骤' : secondary?.key === secondaryKey ? `暂时无法读取 ${activeSkill} 的定义` : `正在读取 ${activeSkill} 的定义…`}
          </small>
          {!isPrimary && <button type="button" className="dag-mini-btn" onClick={() => setActiveSkill(primarySkillName)}>返回主 Skill</button>}
          <button type="button" className="dag-mini-btn" onClick={refreshGraph}>刷新图谱</button>
        </div>
      </div>
    );
  }

  const rt = graph.runtime || {
    active_node_id: null,
    active_edge_type: null,
    loop_round: 0,
    has_iterated: false,
    loop_animating: false,
    is_live_running: false,
    summary: '',
  };
  const roundLabel = rt.loop_round > 0 ? `第 ${rt.loop_round} 轮` : '未上报轮次';
  const vertical = layout.compact && !zoom;
  const inspectedNode = graph.nodes.find(n => n.id === selectedId) || null;
  const outgoingOfInspected = inspectedNode
    ? graph.edges.filter(e => e.from === inspectedNode.id).map(e => ({
        edge: e,
        target: graph.nodes.find(n => n.id === e.to),
      }))
    : [];
  const markerPrefix = `slg-${branchKey.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const renderNode = (node: GraphNode) => {
    const box = layout.pos.get(node.id);
    if (!box) return null;
    const isSel = selectedId === node.id;
    const isGate = node.kind === 'gate';
    const isSide = node.lane === 'side';
    return (
      <button
        key={node.id}
        type="button"
        className={`slg-node kind-${node.kind} st-${node.status}${isSel ? ' selected' : ''}${isSide ? ' side' : ''}`}
        aria-pressed={isSel}
        style={vertical ? undefined : { left: box.x, top: box.y, width: box.w, height: box.h }}
        onClick={() => setSelectedId(isSel ? null : node.id)}
        data-testid={`skill-node-${branchKey}-${node.id}`}
        title={`${node.title} — ${node.summary}${node.evidence ? ' · ' + node.evidence : ''}`}
      >
        <div className="slg-node-top">
          <span className="slg-node-idx">
            <span className={`dag-dot ${node.status === 'active' ? 'running' : node.status}`} />
            {isGate ? '◆ 闸门' : isSide ? '分支' : `${node.index}`}
          </span>
          <span className="slg-node-st">
            {isPrimary ? NODE_STATUS_TEXT[node.status] || node.status : '定义'}{node.visits > 1 ? ` ×${node.visits}` : ''}
          </span>
        </div>
        <div className="slg-node-title">{node.title}</div>
      </button>
    );
  };

  return (
    <div className="skill-flow-box" data-testid={`skill-flow-${branchKey}`}>
      <div className="skill-flow-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong>Skill 思维逻辑图</strong>
          {boundSkills.map(sk => (
            <button
              key={sk}
              type="button"
              className={`slg-skill-tab ${(isPrimary ? primarySkillName : activeSkill) === sk ? 'active' : ''}`}
              aria-pressed={(isPrimary ? primarySkillName : activeSkill) === sk}
              onClick={() => setActiveSkill(sk)}
              title={`查看 ${sk} 的逻辑图`}
            >
              {sk}
            </button>
          ))}
          <span
            data-testid="skill-graph-sha"
            title={`${graph.source_path} · ${graph.updated_at || '更新时间未知'} · SHA-256 ${graph.sha256_full || graph.sha256}`}
            className={`tuning-pill slg-source${graph.source_mode === 'fallback' ? ' warn' : ''}`}
          >
            {graph.source_mode === 'fallback' ? '默认模板 · 未读取原文件' : 'SKILL.md'} · {graph.sha256}
          </span>
          {hotReloadNotice && hotReloadNotice.skill === graph.skill && (
            <span
              data-testid="skill-hot-reload-badge"
              className="tuning-pill overlay"
              title={`检测到 ${hotReloadNotice.skill}/SKILL.md 更新，工作流图谱已自动同步`}
            >
              ✨ 已热更新 ({hotReloadNotice.from} → {hotReloadNotice.to})
            </span>
          )}
          {graph.loop && (
            <span className={`tuning-pill ${rt.loop_animating ? 'formal' : ''}`} data-testid="skill-loop-round">
              ↺ {roundLabel}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span
            className={`tuning-pill ${rt.is_live_running ? 'fast' : rt.loop_animating ? 'warn' : rt.branch_adopted ? 'overlay' : ''}`}
            data-testid="skill-runtime-badge"
          >
            {rt.is_live_running && <span className="dag-dot running" style={{ width: 6, height: 6 }} />}
            {isPrimary ? rt.summary || '暂无执行证据' : '附属 Skill 定义 · 不含执行记录'}
          </span>
          {layout.compact && (
            <button type="button" className="dag-mini-btn" aria-pressed={zoom} onClick={() => setZoom(v => !v)}>
              {zoom ? '适应宽度' : '放大至原尺寸'}
            </button>
          )}
          {(onForceRefresh || !isPrimary) && (
            <button
              type="button"
              className="dag-mini-btn"
              onClick={refreshGraph}
              title="重新读取 SKILL.md 与最新执行态"
            >
              刷新图谱
            </button>
          )}
        </div>
      </div>

      {isPrimary && graph.runtime && (
        <div className="slg-counts" data-testid="skill-runtime-counts">
          <span>对话 <b>{rt.turns_count ?? '—'}</b> 轮</span>
          <span>当期实测 <b>{rt.experiments_count ?? '—'}</b> 批</span>
          <span>重复测量 <b>{
            rt.repeats_count != null
              ? `${rt.repeats_count} 次`
              : (rt.repeats_known_sum || 0) > 0 && (rt.repeats_missing_batches || 0) > 0
                ? `≥${rt.repeats_known_sum} 次（${rt.repeats_missing_batches} 批缺报）`
                : '未上报'
          }</b></span>
          <span className="slg-key">{zoom && layout.compact ? '左右滑动查看完整流程' : '节点 ×N 表示访问次数'}</span>
        </div>
      )}
      <div className="slg-canvas-scroll skill-flow-strip" ref={wrapRef} data-testid="skill-logic-graph-canvas"
        style={{ overflowX: layout.compact && zoom ? 'auto' : 'hidden' }}>
        {vertical ? (
          <div className="slg-vertical">
            {layout.mainNodes.map((node, i) => {
              const edges = graph.edges.filter(e => e.from === node.id);
              const loop = edges.find(e => e.type === 'loop');
              const pass = edges.find(e => e.type === 'pass');
              const sides = layout.sideNodes.filter(side => edges.some(e => e.to === side.id));
              return (
                <div className={`slg-row${!sides.length && !loop ? ' single' : ''}`} key={node.id}>
                  <div className="slg-spine">
                    {renderNode(node)}
                    {i < layout.mainNodes.length - 1 && <span className="slg-next">↓ {pass && (pass.passed ? pass.label : '若通过')}</span>}
                  </div>
                  <div className="slg-paths">
                    {loop && <div className="slg-return" data-testid="skill-loop-edge">↺ {loop.label} · 返回 {graph.nodes.find(n => n.id === loop.to)?.index}</div>}
                    {sides.map(side => {
                      const edge = edges.find(e => e.to === side.id);
                      const back = graph.edges.find(e => e.from === side.id);
                      const target = layout.mainNodes.find(n => n.id === back?.to);
                      return (
                        <div key={side.id} className="slg-detour">
                          <span>↳ {edge?.label}{target && ` · 回到 ${target.index}`}</span>
                          {renderNode(side)}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
        <div className="slg-stage" style={{ width: layout.width, height: layout.height }}>
          <svg
            className="slg-svg"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-label={`${graph.skill} 思维逻辑与循环导向图`}
          >
            <defs>
              <marker id={`${markerPrefix}-arrow`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#9c8fd6" />
              </marker>
              <marker id={`${markerPrefix}-arrow-pass`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#18a35a" />
              </marker>
              <marker id={`${markerPrefix}-arrow-active`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#5b45d6" />
              </marker>
              <marker id={`${markerPrefix}-arrow-loop`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#d97706" />
              </marker>
              <marker id={`${markerPrefix}-arrow-fail`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" fill="#c84359" />
              </marker>
            </defs>

            {/* Dashed Loop Container Box */}
            {layout.loopBox && graph.loop && (
              <g>
                <rect
                  x={layout.loopBox.x}
                  y={layout.loopBox.y}
                  width={layout.loopBox.w}
                  height={layout.loopBox.h}
                  rx="11"
                  className={`slg-loop-frame ${rt.loop_animating ? 'live' : ''}`}
                />
                <text x={layout.loopBox.x + 10} y={layout.loopBox.y + 19} className="slg-loop-frame-label">
                  ↺ {graph.loop.label}{rt.loop_round > 0 ? ` · ${roundLabel}` : ''}
                </text>
              </g>
            )}

            {/* Directed Edges: Flow · Pass · Curved Loop-Back · Side Branches */}
            {/* Draw the opaque loop label above crossing return paths. */}
            {[...graph.edges].sort((a, b) => Number(a.type === 'loop') - Number(b.type === 'loop')).map((e, i) => {
              const pFrom = layout.pos.get(e.from);
              const pTo = layout.pos.get(e.to);
              if (!pFrom || !pTo) return null;

              if (e.type === 'loop') {
                const sx = pFrom.x + pFrom.w * 0.28;
                const sy = pFrom.y + pFrom.h;
                const ex = pTo.x + pTo.w * 0.72;
                const ey = pTo.y + pTo.h;
                const midY = layout.loopArcY;
                const d = `M ${sx} ${sy + 2} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey + 5}`;
                const labelX = (sx + ex) / 2;
                const labelY = midY - 6;
                const animating = Boolean(e.active || rt.loop_animating);
                return (
                  <g key={`e-${i}`} data-testid="skill-loop-edge">
                    <path
                      d={d}
                      fill="none"
                      className={`slg-edge-loop ${animating ? 'animating' : e.passed ? 'passed' : ''}`}
                      markerEnd={`url(#${markerPrefix}-${animating ? 'arrow-loop' : 'arrow'})`}
                    />
                    {animating && (
                      <circle r="3.5" fill="#d97706">
                        <animateMotion dur="2.2s" repeatCount="indefinite" path={d} />
                      </circle>
                    )}
                    {e.label && (
                      <g transform={`translate(${labelX}, ${labelY})`}>
                        <rect x="-110" y="-12" width="220" height="24" rx="12" className={`slg-edge-pill-bg ${animating ? 'loop-live' : ''}`} />
                        <text textAnchor="middle" y="4" className={`slg-edge-pill-txt ${animating ? 'loop-live' : ''}`}>
                          ↺ {e.label}
                        </text>
                      </g>
                    )}
                  </g>
                );
              }

              if (e.type === 'branch' || e.type === 'fail') {
                const down = pTo.y > pFrom.y;
                const sx = down ? pFrom.x + pFrom.w * 0.5 : pFrom.x + pFrom.w;
                const sy = down ? pFrom.y + pFrom.h : pFrom.y + pFrom.h * 0.5;
                const ex = pTo.x + pTo.w * (down ? 0.5 : 0.84);
                const ey = down ? pTo.y - 3 : pTo.y + pTo.h + 4;
                const d = down
                  ? `M ${sx} ${sy + 2} C ${sx} ${(sy + ey) / 2}, ${ex} ${(sy + ey) / 2}, ${ex} ${ey}`
                  : `M ${sx} ${sy} Q ${ex} ${sy}, ${ex} ${sy - 32} L ${ex} ${ey}`;
                const isFail = e.type === 'fail';
                return (
                  <g key={`e-${i}`}>
                    <path
                      d={d}
                      fill="none"
                      className={`slg-edge-branch ${isFail ? 'fail' : ''} ${e.active ? 'active' : ''}`}
                      markerEnd={`url(#${markerPrefix}-${isFail ? 'arrow-fail' : 'arrow'})`}
                    />
                    {e.label && down && (
                      <text x={(sx + ex) / 2 + 6} y={ey - 10} className={`slg-branch-lbl ${isFail ? 'fail' : ''}`}>
                        {e.label}
                      </text>
                    )}
                  </g>
                );
              }

              // Main forward flow / gate pass edge
              const sx = pFrom.x + pFrom.w;
              const sy = pFrom.y + pFrom.h * 0.5;
              const ex = pTo.x - 4;
              const ey = pTo.y + pTo.h * 0.5;
              const d = `M ${sx + 1} ${sy} L ${ex} ${ey}`;
              const isPass = e.type === 'pass';
              const marker = e.active
                ? `${markerPrefix}-arrow-active`
                : e.passed
                  ? `${markerPrefix}-arrow-pass`
                  : `${markerPrefix}-arrow`;
              return (
                <g key={`e-${i}`}>
                  <path
                    d={d}
                    fill="none"
                    className={`slg-edge-main ${e.active ? 'active' : e.passed ? 'passed' : ''}`}
                    markerEnd={`url(#${marker})`}
                  />
                  {e.active && (
                    <circle r="3.2" fill="#5b45d6">
                      <animateMotion dur="1.1s" repeatCount="indefinite" path={d} />
                    </circle>
                  )}
                  {isPass && e.label && (
                    <text x={(sx + ex) / 2} y={sy - 8} textAnchor="middle" className="slg-pass-lbl" style={e.passed ? undefined : { fill: '#726990' }}>
                      {e.passed ? e.label : '若通过'}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {graph.nodes.map(renderNode)}
        </div>
        )}
      </div>

      {isPrimary && Boolean(rt.unmapped_steps?.length) && (
        <details className="slg-unmapped" data-testid="skill-unmapped-steps">
          <summary>未关联到当前 Skill 节点的回执（{rt.unmapped_steps?.length}）</summary>
          {rt.unmapped_steps?.map(item => (
            <div key={item.id}>
              <b>{item.title || item.id}</b> · {NODE_STATUS_TEXT[item.status] || item.status}
              {item.evidence && <div>{item.evidence}</div>}
              {item.artifact_path && <code>{item.artifact_path}</code>}
            </div>
          ))}
        </details>
      )}
      {inspectedNode ? (
        <div ref={inspectorRef} className="skill-step-inspector" data-testid="skill-node-inspector">
          <div style={{ display: 'grid', gap: 4, flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className={`tuning-pill ${inspectedNode.kind === 'gate' ? 'warn' : inspectedNode.kind === 'exit' ? 'overlay' : 'formal'}`}>
                {NODE_KIND_TEXT[inspectedNode.kind] || inspectedNode.kind}
              </span>
              <strong>{inspectedNode.title}</strong>
              <span className={`tuning-pill ${inspectedNode.status === 'active' ? 'fast' : inspectedNode.status === 'done' ? 'overlay' : inspectedNode.status === 'blocked' ? 'danger' : inspectedNode.status === 'waiting' ? 'warn' : ''}`}>
                {isPrimary ? NODE_STATUS_TEXT[inspectedNode.status] || inspectedNode.status : '定义'}
                {inspectedNode.visits > 0 ? ` · 访问 ${inspectedNode.visits} 次` : ''}
              </span>
            </div>
            <div className="muted" style={{ fontSize: '.91rem', lineHeight: 1.4 }}>{inspectedNode.summary}</div>
            {inspectedNode.live_note && (
              <div style={{ fontSize: '.91rem', color: '#3b2e78' }}><b>实时动态：</b>{inspectedNode.live_note}</div>
            )}
            {inspectedNode.evidence && (
              <div className="mono" style={{ fontSize: '.87rem', color: '#3b3560', whiteSpace: 'pre-wrap' }}><b>关联证据：</b>{inspectedNode.evidence}</div>
            )}
            {outgoingOfInspected.length > 0 && (
              <div className="tuning-tags" style={{ marginTop: 2 }}>
                {outgoingOfInspected.map((o, idx) => (
                  <span key={idx} className={`tuning-pill ${o.edge.type === 'loop' ? 'warn' : o.edge.passed ? 'overlay' : o.edge.type === 'fail' ? 'danger' : ''}`}>
                    {o.edge.type === 'loop' ? '↺' : '→'} {o.edge.label ? `条件「${o.edge.label}」→ ` : ''}{o.target?.title || o.edge.to}
                  </span>
                ))}
              </div>
            )}
          </div>

        </div>
      ) : (
        <div className="slg-foot-hint">
          <span>点击节点查看步骤说明、分支去向与证据</span>
          <span className="mono">{graph.source_path}</span>
        </div>
      )}
    </div>
  );
}
