import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const WORKSPACE_ROOT = path.resolve(process.env.HUB_WORKSPACE_ROOT || '/workspace');

// Skip non-workflow meta sections when extracting workflow steps from SKILL.md
const SKIP_HEADING_RE = /^(命令入口|自检|维护检查|谁负责决定|与其他调优方法组合|本项目样例|参考|参考文献|目标|附录|changelog|references?|commands?|self[- ]?check)/i;
const LOOP_CUE_RE = /(循环|反复|往返|下一轮|继续探索|继续调优|回接|复测|递进|重试|复跑|重选|缩小切点|缩小范围|loop|start-next-round|推进真实循环|反复进入|迭代|\+20%)/i;
const NON_LOOP_SKILL_RE = /^(inference-kb|inference-reproduction|inference-request-trace|professional-technical-docs|technical-docs-review|long-context-orchestrator)$/i;
const GATE_CUE_RE = /(是否|达标|通过|失败|未达|止损|分叉|复核|闸门|门禁|gate|放行|退回|触顶|卡住|裁决|验收|签收|决定)/i;
const SIDE_BRANCH_CUE_RE = /(按需召回|按需使用配套|配套能力|召回历史|按问题委派|委派|子会话的复用与交接|转向与重试|复核触顶|中断与恢复|异常处理|被抢占|结果复用与交接)/i;
const EXIT_CUE_RE = /(交接|收尾|交付|签收|结项|发布|送审|复验|归档|gate-?2|泛化总闸|走到采用|成稿后执行|integrate and finish|记录反馈与写回)/i;

// A Markdown edit may move a step. Never reuse its old ordinal for another step.
// Disambiguate identical headings with the document hash so stale IDs fail closed.
function makeNodeIds(skill, lane, steps, sha) {
  const seen = new Map();
  return steps.map(({ title }) => {
    const n = seen.get(title) || 0;
    seen.set(title, n + 1);
    const ambiguous = steps.filter(s => s.title === title).length > 1;
    const key = JSON.stringify([skill, lane, title, ...(ambiguous ? [sha, n] : [])]);
    return 'n_' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  });
}

function cleanMdText(raw = '') {
  return String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\|[^\n]+\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractKeywords(title, body) {
  const src = `${title} ${body}`.toLowerCase();
  const kws = new Set();
  const domainTokens = [
    '基线', 'baseline', 'cold', '拓扑', '环境', 'environment', '启动', '拉起', '端口', '公式', '契约', 'shape',
    '瓶颈', 'profile', 'trace', '热点', '理论', 'theory', '数学', '边界', '融合', '选型', '设计', 'design', '任务书', 'taskbook',
    '参数', '配置', '实现', '代码', 'kernel', 'triton', 'tiling', '分块', '流水', '优化', 'hot', '改动', '开发', '算子', '派发',
    '压测', 'bench', 'aisbench', 'golden', '精度', '复测', '验证', '验收', '评审', 'review', 'gate', '闸门', '诊断', 'diagnosis', '回接', '委托',
    '交接', '交付', '签收', '收尾', '清理', '释放', '放卡', '报告', '总结', '送审', '泛化', '瘦身', '复核', '触顶', '止损',
  ];
  for (const tk of domainTokens) {
    if (src.includes(tk)) kws.add(tk);
  }
  const titleWords = String(title || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ').split(/\s+/).filter(w => w.length >= 2);
  for (const w of titleWords.slice(0, 6)) kws.add(w.toLowerCase());
  return [...kws];
}

function parseFrontmatter(mdText) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n/.exec(mdText);
  if (!m) return { fm: {}, body: mdText };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) {
      fm[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return { fm, body: mdText.slice(m[0].length) };
}

function cleanNodeTitle(raw = '') {
  return cleanMdText(raw)
    .replace(/[（(][^）)]{6,}[）)]/g, '')
    .replace(/^[一二三四五六七八九十\d]+[\.、\s]+/, '')
    .replace(/[。.:：，,\s]+$/, '')
    .trim()
    .slice(0, 28);
}

function extractNumberedBoldSteps(sectionBody, { orderedOnly = true } = {}) {
  const out = [];
  const re = orderedOnly
    ? /^\d+\.\s+\*\*([^*]+)\*\*[。.:：\s]*([^\n]*)/gm
    : /^(?:\d+\.|-)\s+\*\*([^*]+)\*\*[。.:：\s]*([^\n]*)/gm;
  let m;
  while ((m = re.exec(sectionBody)) !== null) {
    const title = cleanNodeTitle(m[1]);
    const rest = cleanMdText(m[2] || '');
    if (title.length >= 2) {
      out.push({ title, summary: rest.slice(0, 180) });
    }
  }
  return out;
}

/**
 * Compile ANY real SKILL.md Markdown document into a structured 2D Directed Logic & Loop Graph.
 * - Extracts real workflow stages from H2 headings & numbered method steps;
 * - Extracts real decision gates, loop-back iteration edges, and side branches directly from Markdown cues;
 * - Automatically reflects any SKILL.md updates via SHA-256 fingerprinting!
 */
export function compileSkillGraphFromMarkdown(skillName, mdText, meta = {}) {
  const text = String(mdText || '');
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  const { fm, body } = parseFrontmatter(text);
  const h1Match = /^#\s+(.+)$/m.exec(body);
  const title = (h1Match ? h1Match[1].trim() : fm.name || skillName).slice(0, 80);
  const description = (fm.description || '').slice(0, 260);

  // Split into ## H2 sections
  const rawSections = [];
  const h2Re = /^##\s+(.+)$/gm;
  const matches = [...body.matchAll(h2Re)];
  for (let i = 0; i < matches.length; i++) {
    const heading = matches[i][1].trim();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : body.length;
    const content = body.slice(start, end).trim();
    rawSections.push({ heading, content, clean: cleanMdText(content) });
  }

  const spineRaw = [];
  const sideRaw = [];

  for (const sec of rawSections) {
    const strippedHeading = cleanNodeTitle(sec.heading);
    if (SKIP_HEADING_RE.test(strippedHeading) || SKIP_HEADING_RE.test(sec.heading)) continue;

    // Detect side branches FIRST (recall KB / companion capabilities / role delegation / stop-loss / roof review / reuse handoff)
    if (SIDE_BRANCH_CUE_RE.test(strippedHeading) && sideRaw.length < 2) {
      sideRaw.push({
        title: strippedHeading,
        summary: sec.clean.slice(0, 160),
        raw: sec.content,
        isEarly: /召回|预研|经验|配套能力|按需使用配套/.test(strippedHeading),
        isSubLoop: /算子|委派|协同|子会话/.test(strippedHeading),
        isStopOrRoof: /转向|重试|触顶|止损|抢占/.test(strippedHeading),
      });
      continue;
    }

    // Detect if this section defines an ordered multi-step sub-workflow (numbered bold steps, e.g. "1. 取件 / 2. 离线复算 / 3. 独立实测" or "基本方法")
    const subSteps = extractNumberedBoldSteps(sec.content, { orderedOnly: true });
    if (subSteps.length >= 3 && subSteps.length <= 5 && spineRaw.length <= 3 && !/规范|铁律|验证与验收|注意事项|约束/.test(strippedHeading)) {
      for (const ns of subSteps) {
        spineRaw.push({
          title: ns.title,
          summary: ns.summary || sec.clean.slice(0, 150),
          raw: `${ns.title} ${ns.summary} ${sec.content}`,
          hasLoop: LOOP_CUE_RE.test(sec.content),
          hasGate: GATE_CUE_RE.test(`${ns.title} ${ns.summary}`),
        });
      }
      continue;
    }

    spineRaw.push({
      title: strippedHeading,
      summary: sec.clean.slice(0, 160),
      raw: sec.content,
      hasLoop: LOOP_CUE_RE.test(`${sec.heading} ${sec.content}`),
      hasGate: GATE_CUE_RE.test(`${sec.heading} ${sec.content}`),
    });
  }

  // Fallback if SKILL.md had no H2 sections (e.g., short role skill or numbered list only)
  if (spineRaw.length === 0) {
    const topNums = extractNumberedBoldSteps(body, { orderedOnly: false });
    if (topNums.length >= 2) {
      for (const ns of topNums.slice(0, 6)) {
        spineRaw.push({
          title: ns.title,
          summary: ns.summary,
          raw: `${ns.title} ${ns.summary}`,
          hasLoop: LOOP_CUE_RE.test(body),
          hasGate: GATE_CUE_RE.test(ns.title + ns.summary),
        });
      }
    } else {
      spineRaw.push(
        { title: '任务核验与基线', summary: description || '核对目标、约束与输入基线', raw: body, hasLoop: false, hasGate: false },
        { title: '分析设计与实施', summary: '结合硬件与算法约束实现候选改动', raw: body, hasLoop: true, hasGate: false },
        { title: '实测验证与评审', summary: '同口径验证精度与性能指标', raw: body, hasLoop: true, hasGate: true },
        { title: '结论交接与收尾', summary: '沉淀证据并完成交付', raw: body, hasLoop: false, hasGate: false },
      );
    }
  }

  // Cap spine to a super-scannable 4–6 core nodes while preserving start, loop core, and exit
  let coreSteps = spineRaw;
  if (coreSteps.length > 6) {
    coreSteps = [...coreSteps.slice(0, 4), coreSteps[coreSteps.length - 2], coreSteps[coreSteps.length - 1]];
  }

  // Determine whether this Skill genuinely defines an iterative optimization loop
  const isPureNonLoop = NON_LOOP_SKILL_RE.test(skillName) && !/^##\s+.*(循环|迭代|loop)/im.test(body);
  const fullHasLoop = !isPureNonLoop && (LOOP_CUE_RE.test(body) || coreSteps.some(s => s.hasLoop));
  const lastIsExit = coreSteps.length >= 2 && EXIT_CUE_RE.test(coreSteps[coreSteps.length - 1].title + ' ' + coreSteps[coreSteps.length - 1].summary);

  // Choose loop start index and loop end index (just before exit, or last step)
  let loopStartIdx = -1;
  let loopEndIdx = -1;
  if (fullHasLoop && coreSteps.length >= 3) {
    loopEndIdx = lastIsExit ? coreSteps.length - 2 : coreSteps.length - 1;
    // Prefer the true analysis / hypothesis / design / iteration step over setup/entry steps
    const strongLoopIdx = coreSteps.findIndex((s, i) => i >= 1 && i < loopEndIdx && /(根据目标|改动|数学|分析|设计|选型|推导|第二阶段|算子优化|研究|采集|方法)/.test(s.title));
    const fallbackLoopIdx = coreSteps.findIndex((s, i) => i >= 1 && i < loopEndIdx && /(实现|验证|委托|推进|循环|开发)/.test(s.title));
    loopStartIdx = strongLoopIdx >= 1 ? strongLoopIdx : (fallbackLoopIdx >= 1 ? fallbackLoopIdx : Math.max(1, loopEndIdx - 2));
    if (loopStartIdx >= loopEndIdx) loopStartIdx = Math.max(0, loopEndIdx - 1);
  }

  const nodes = [];
  const edges = [];
  const mainIds = makeNodeIds(skillName, 'main', coreSteps, sha256);
  const sideIds = makeNodeIds(skillName, 'side', sideRaw, sha256);

  for (let i = 0; i < coreSteps.length; i++) {
    const s = coreSteps[i];
    const isStart = i === 0;
    const isExit = lastIsExit && i === coreSteps.length - 1;
    const inLoop = loopStartIdx >= 0 && i >= loopStartIdx && i <= loopEndIdx;
    const kind = isStart ? 'start' : isExit ? 'exit' : inLoop ? 'loop_step' : 'stage';
    nodes.push({
      id: mainIds[i],
      index: i + 1,
      title: s.title,
      summary: s.summary || `按 ${skillName} 执行「${s.title}」`,
      kind,
      lane: 'main',
      in_loop: inLoop,
      skill: skillName,
      keywords: extractKeywords(s.title, s.raw),
    });
  }

  // Insert an explicit Decision Gate node right after loopEndIdx (before exit, or appended at end)
  let gateNode = null;
  let exitNode = lastIsExit ? nodes[nodes.length - 1] : null;
  if (fullHasLoop && loopStartIdx >= 0 && loopEndIdx >= 0) {
    const gateLabel = /(?=.*到头)(?=.*卡住)/s.test(body)
      ? '达标 / 到头 / 卡住?'
      : /双核心闸门|gate-?1|gate_checker/i.test(body)
        ? '双核闸门通过?'
        : /原生委托|有分叉/.test(body)
          ? '一致且无分叉?'
          : '目标达标 / 采纳?';
    const gateSummary = /(?=.*到头)(?=.*卡住)/s.test(body)
      ? '按精度与同口径性能判断：达标则交付，未达标继续下一轮 Loop，满 8 小时无突破或触顶复核后收尾。'
      : /双核心闸门|gate-?1|gate_checker/i.test(body)
        ? '核验精度不崩 + 性能真涨 + 硬件上限余量；未收敛则签发下一轮递进目标，收敛则进终验总闸。'
        : /原生委托|有分叉/.test(body)
          ? '核对原生与委托一致、精度与首读无分叉；有分叉则缩小切点修订复跑，一致则压缩用例送审。'
          : '按当前目标门槛与精度门禁判定：达标或可采纳则交接，未达标/有新瓶颈则沿循环进入下一轮迭代。';
    gateNode = {
      id: `gate_decision`,
      index: 0,
      title: gateLabel,
      summary: gateSummary,
      kind: 'gate',
      lane: 'main',
      in_loop: true,
      skill: skillName,
      keywords: ['达标', '通过', '验收', '评审', 'gate', '闸门', '复核', '采纳', '未达标'],
    };

    // Place gateNode right after loopEndIdx
    const insertAt = loopEndIdx + 1;
    nodes.splice(insertAt, 0, gateNode);

    // Ensure there is an Exit node after gateNode
    if (!exitNode) {
      exitNode = {
        id: 'exit_handoff',
        index: nodes.length + 1,
        title: /收尾|交接/.test(body) ? '结论交接与收尾' : '验收交付与放卡',
        summary: '汇总实测证据、已采纳方案与未决项，释放算力并完成交付。',
        kind: 'exit',
        lane: 'main',
        in_loop: false,
        skill: skillName,
        keywords: ['交接', '交付', '签收', '收尾', '释放', '放卡', '总结'],
      };
      nodes.push(exitNode);
    }
  }

  // Re-index main spine nodes cleanly and wire forward edges
  const mainNodes = nodes.filter(n => n.lane === 'main');
  let stepNo = 1;
  for (let i = 0; i < mainNodes.length; i++) {
    mainNodes[i].col = i;
    mainNodes[i].row = 0;
    if (mainNodes[i].kind !== 'gate') {
      mainNodes[i].index = stepNo++;
    }
    if (i > 0) {
      const prev = mainNodes[i - 1];
      const cur = mainNodes[i];
      edges.push({
        from: prev.id,
        to: cur.id,
        type: prev.kind === 'gate' ? 'pass' : 'flow',
        label: prev.kind === 'gate' ? '达标' : '',
      });
    }
  }

  // Wire the explicit Loop-Back Edge from Gate back to Loop Start!
  let loopInfo = null;
  if (gateNode && loopStartIdx >= 0) {
    const loopEntry = mainNodes[loopStartIdx];
    const loopBackLabel = /\+20%|递进/.test(body)
      ? '未收敛 / +20% 递进 · 下一轮'
      : /新瓶颈|回接/.test(body)
        ? '仍有新瓶颈 · 回到算子/框架循环'
        : /8小时|卡住|往返/.test(body)
          ? '未达标 · 往返下一轮 Loop'
          : '未达标 / 发现新瓶颈 · 进入下轮';
    edges.push({
      from: gateNode.id,
      to: loopEntry.id,
      type: 'loop',
      label: loopBackLabel,
    });
    const loopNodeIds = mainNodes.slice(loopStartIdx, mainNodes.indexOf(gateNode) + 1).map(n => n.id);
    loopInfo = {
      label: /\+20%|递进/.test(body)
        ? '多轮递进迭代闭环'
        : /Task.*Loop.*Run/i.test(body)
          ? 'Task / Loop / Run 迭代闭环'
          : '真实负载迭代优化闭环',
      from_id: gateNode.id,
      to_id: loopEntry.id,
      node_ids: loopNodeIds,
    };
  }

  // Attach real Side Branches (Row 1) extracted from SKILL.md (or stop-loss/pause branch on Gate)
  const sideNodes = [];
  for (let i = 0; i < sideRaw.length; i++) {
    const sr = sideRaw[i];
    const anchorIdx = sr.isEarly
      ? 0
      : sr.isStopOrRoof && gateNode
        ? mainNodes.indexOf(gateNode)
        : Math.min(Math.max(1, loopStartIdx >= 0 ? loopStartIdx : 1), mainNodes.length - 1);
    const anchor = mainNodes[anchorIdx] || mainNodes[0];
    const sNode = {
      id: sideIds[i],
      index: 0,
      title: sr.title,
      summary: sr.summary || `按需触发分支：${sr.title}`,
      kind: 'branch',
      lane: 'side',
      in_loop: false,
      col: anchor.col,
      row: 1,
      skill: skillName,
      keywords: extractKeywords(sr.title, sr.raw),
    };
    sideNodes.push(sNode);
    nodes.push(sNode);
    edges.push({
      from: anchor.id,
      to: sNode.id,
      type: sr.isStopOrRoof ? 'fail' : 'branch',
      label: sr.isEarly ? '按需召回' : sr.isStopOrRoof ? '止损 / 触顶复核' : '按需协同',
    });
    // If it's an early recall or sub-process branch, wire a return arrow back into the main flow!
    if (!sr.isStopOrRoof && anchorIdx + 1 < mainNodes.length) {
      edges.push({
        from: sNode.id,
        to: mainNodes[anchorIdx + 1].id,
        type: 'branch',
        label: '结果回流',
      });
    }
  }

  // If no side stop-loss branch was parsed yet AND SKILL.md explicitly mentions stop-loss/pause/preempt/stuck, add a clean gate fail exit!
  if (gateNode && !sideNodes.some(n => n.col === gateNode.col) && /(止损|卡住|到头|触顶|暂停条件|回退|分叉)/.test(body)) {
    const stopNode = {
      id: 'side_stoploss',
      index: 0,
      title: /到头|卡住/.test(body) ? '触顶复核 / 8h 卡住收口' : '止损转向 / 暂挂请示',
      summary: '触发止损条件、精度异常或连续无进展时，保留证据与诊断记录并暂停或转向。',
      kind: 'branch',
      lane: 'side',
      in_loop: false,
      col: gateNode.col,
      row: 1,
      skill: skillName,
      keywords: ['止损', '卡住', '到头', '触顶', '暂停', '隔离', '失败', '回退'],
    };
    nodes.push(stopNode);
    edges.push({
      from: gateNode.id,
      to: stopNode.id,
      type: 'fail',
      label: '异常 / 止损',
    });
  }

  return {
    version: 2,
    skill: skillName,
    title,
    description,
    source_path: meta.source_path || `${skillName}/SKILL.md`,
    source_mode: meta.source_mode || 'workspace_live',
    sha256: sha256.slice(0, 8),
    sha256_full: sha256,
    updated_at: meta.updated_at || new Date().toISOString(),
    nodes,
    edges,
    loop: loopInfo,
  };
}

// Instantaneous mtime-aware file cache & workspace skill index:
// Any edit, creation, deletion, or rename of a SKILL.md is picked up immediately on the next poll (<1ms stat check)!
const compiledFileCache = new Map(); // absPath -> { mtimeMs, size, graph }
const remoteSkillCache = new Map(); // `${skill}:${projectPath}` -> { ts, graph }
let skillIndexCache = { ts: 0, dirMtimes: new Map(), map: new Map() };

async function readAndCompileLocalSkill(cleanSkill, absPath, relPath) {
  const st = await fs.stat(absPath);
  const cached = compiledFileCache.get(absPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.skill === cleanSkill && cached.relPath === relPath) {
    return cached.graph;
  }
  const content = await fs.readFile(absPath, 'utf8');
  const graph = compileSkillGraphFromMarkdown(cleanSkill, content, {
    source_path: relPath,
    source_mode: 'workspace_live',
    updated_at: st.mtime.toISOString(),
  });
  compiledFileCache.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, skill: cleanSkill, relPath, graph });
  return graph;
}

async function indexStillFresh() {
  if (skillIndexCache.map.size === 0 || skillIndexCache.dirMtimes.size === 0) return false;
  if (Date.now() - skillIndexCache.ts > 15000) return false;
  for (const [d, prevMtime] of skillIndexCache.dirMtimes) {
    try {
      const st = await fs.stat(d);
      if (st.mtimeMs !== prevMtime) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function buildWorkspaceSkillIndex() {
  if (await indexStillFresh()) {
    return skillIndexCache.map;
  }
  const now = Date.now();
  const map = new Map();
  const dirMtimes = new Map();
  async function trackDir(d) {
    try {
      const st = await fs.stat(d);
      dirMtimes.set(d, st.mtimeMs);
    } catch { /* ignore */ }
  }
  async function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (depth <= 2) await trackDir(dir);
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist' || ent.name === 'tests') continue;
      const full = path.join(dir, ent.name);
      if (ent.name === '.agents') {
        const skillsDir = path.join(full, 'skills');
        await trackDir(skillsDir);
        let skDirs;
        try { skDirs = await fs.readdir(skillsDir, { withFileTypes: true }); } catch { skDirs = []; }
        for (const sk of skDirs) {
          if (!sk.isDirectory() && !sk.isSymbolicLink()) continue;
          const mdPath = path.join(skillsDir, sk.name, 'SKILL.md');
          try {
            await fs.access(mdPath);
            if (!map.has(sk.name)) map.set(sk.name, []);
            map.get(sk.name).push(mdPath);
          } catch { /* ignore */ }
        }
        continue;
      }
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(WORKSPACE_ROOT, 0);
  skillIndexCache = { ts: now, dirMtimes, map };
  return map;
}

/**
 * Locate the exact SKILL.md for a given (skillName, projectPath) walking up from projectPath -> workspace root,
 * then falling back to workspace-wide skill index. Always reads LIVE content & mtime so edits take effect immediately!
 */
export async function resolveAndCompileSkillGraph(skillName, { projectPath = '', remoteReadFile = null, remoteCacheKey = '' } = {}) {
  const cleanSkill = String(skillName || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  if (!cleanSkill) {
    return compileSkillGraphFromMarkdown('default', '# 通用调优流程\n\n## 1. 基线与目标核验\n\n## 2. 分析与候选实现\n\n## 3. 压测与精度评审\n\n未达标则循环继续优化。\n\n## 4. 验收与交付\n', {
      source_path: 'builtin-fallback',
      source_mode: 'fallback',
    });
  }

  // 1. Build prioritized candidate paths from projectPath walking up to WORKSPACE_ROOT
  const relProj = String(projectPath || '').replace(/^\/+|\/+$/g, '');
  const candidateRelPaths = [];
  if (relProj) {
    const parts = relProj.split('/').filter(Boolean);
    for (let len = parts.length; len >= 0; len--) {
      const prefix = parts.slice(0, len).join('/');
      candidateRelPaths.push(prefix ? `${prefix}/.agents/skills/${cleanSkill}/SKILL.md` : `.agents/skills/${cleanSkill}/SKILL.md`);
    }
  } else {
    candidateRelPaths.push(`.agents/skills/${cleanSkill}/SKILL.md`);
  }

  // 2. If targeting an external CodexWeb (remoteReadFile provided), prefer live remote file (short 6s TTL so edits auto-refresh quickly!)
  if (typeof remoteReadFile === 'function') {
    const rKey = `${remoteCacheKey || 'ext'}:${relProj}:${cleanSkill}`;
    const rc = remoteSkillCache.get(rKey);
    if (rc && Date.now() - rc.ts < 6000) {
      return rc.graph;
    }
    for (const rel of candidateRelPaths) {
      try {
        const content = await remoteReadFile(rel);
        if (content && content.length > 20) {
          const graph = compileSkillGraphFromMarkdown(cleanSkill, content, {
            source_path: rel,
            source_mode: 'remote_codexweb',
          });
          remoteSkillCache.set(rKey, { ts: Date.now(), graph });
          return graph;
        }
      } catch { /* continue */ }
    }
  }

  // 3. Direct local read-only /workspace mount (<0.1ms stat hit, instantaneous hot-reload on edit!)
  for (const rel of candidateRelPaths) {
    const abs = path.resolve(WORKSPACE_ROOT, rel);
    if (!abs.startsWith(WORKSPACE_ROOT)) continue;
    try {
      return await readAndCompileLocalSkill(cleanSkill, abs, rel);
    } catch { /* try next */ }
  }

  // 3b. Custom template uploaded/imported skills stored under HUB_OBJECT_DIR/template-skills/<skill>/SKILL.md
  const tplSkillsRoot = path.resolve(process.env.HUB_OBJECT_DIR || '/state/am-objects', 'template-skills');
  const tplMdAbs = path.resolve(tplSkillsRoot, cleanSkill, 'SKILL.md');
  if (tplMdAbs.startsWith(tplSkillsRoot + path.sep)) {
    try {
      return await readAndCompileLocalSkill(cleanSkill, tplMdAbs, `template-skills/${cleanSkill}/SKILL.md`);
    } catch { /* try next */ }
  }

  // 4. Workspace-wide skill index (handles cross-project skills like projects/算子调优/... from a framework project!)
  const idx = await buildWorkspaceSkillIndex();
  const indexedPaths = idx.get(cleanSkill) || [];
  if (indexedPaths.length > 0) {
    const sorted = [...indexedPaths].sort((a, b) => {
      const ra = path.relative(WORKSPACE_ROOT, a);
      const rb = path.relative(WORKSPACE_ROOT, b);
      const scoreA = relProj && ra.startsWith(relProj.split('/')[0]) ? 1 : 0;
      const scoreB = relProj && rb.startsWith(relProj.split('/')[0]) ? 1 : 0;
      return scoreB - scoreA || ra.length - rb.length;
    });
    try {
      const chosen = sorted[0];
      return await readAndCompileLocalSkill(cleanSkill, chosen, path.relative(WORKSPACE_ROOT, chosen));
    } catch { /* fallback below */ }
  }

  // 5. Clean synthetic fallback if SKILL.md genuinely doesn't exist anywhere
  return compileSkillGraphFromMarkdown(
    cleanSkill,
    `# ${cleanSkill}\n\n## 1. 目标与基线核验\n核实任务契约、环境与基线。\n\n## 2. 瓶颈分析与方案设计\n定位瓶颈并选择候选改动。\n\n## 3. 实验验证与评审\n同口径压测与精度核验，未达标循环进入下一轮。\n\n## 4. 验收交付与释放\n整理证据并释放共享算力。\n`,
    { source_path: `${cleanSkill}/SKILL.md (默认模板)`, source_mode: 'fallback' },
  );
}

/**
 * Lightweight live version fingerprint map for ALL bound skills (primary + secondary) of a branch.
 * Powered by mtime+size stat cache so the 2.5s workflow poll detects ANY SKILL.md change automatically at ~0ms cost!
 */
export async function resolveSkillVersions(skillNames = [], { projectPath = '', remoteReadFile = null, remoteCacheKey = '' } = {}) {
  const unique = [...new Set((Array.isArray(skillNames) ? skillNames : []).map(s => String(s || '').trim()).filter(Boolean))];
  const versions = {};
  await Promise.all(unique.map(async name => {
    try {
      const g = await resolveAndCompileSkillGraph(name, { projectPath, remoteReadFile, remoteCacheKey });
      versions[name] = {
        sha256: g.sha256,
        sha256_full: g.sha256_full,
        updated_at: g.updated_at,
        source_path: g.source_path,
        source_mode: g.source_mode,
        title: g.title,
      };
    } catch { /* ignore individual skill failure */ }
  }));
  return versions;
}

// The legacy branch templates and SKILL.md documents are two different graphs.
// Join only stable IDs with a specific semantic counterpart in that document.
// Any other step stays visible in the separate, unlinked list with its evidence.
const STEP_BINDINGS = new Map(Object.entries({
  'agent-led-inference-tuner': {
    goal_decompose: '接手任务与暂停条件',
    dual_dispatch: '按问题委派',
    live_coordinate: '推进真实循环',
    handoff_close: '核对结论与交接',
    topo_baseline: '接手任务与暂停条件',
    profile_bottleneck: '根据目标负载选择改动',
    param_op_plan: '根据目标负载选择改动',
    concurrent_bench: '推进真实循环',
  },
  'megakernel-optimization': {
    shape_contract: '推导数学和边界',
    math_rewrite: '推导数学和边界',
    dynamic_kernel: '按整段价值处理本体',
    ub_tiling: '按整段价值处理本体',
    formal_acceptance: '从最小对照走到采用',
  },
  'megakernel-design': {
    design_ready_gate: '选型和设计',
    dynamic_kernel: '按核放行',
    formal_acceptance: '验证与回接',
  },
  'flaggems-code': { ci_verify: '交付前必经的本地 CI 代码审查' },
}));

function stepNode(graph, step) {
  if (step.skill_sha256 && ![graph.sha256_full, graph.sha256].includes(step.skill_sha256)) return null;
  const id = step.skill_node_id || step.id;
  const direct = graph.nodes.find(n => n.id === id);
  if (direct || step.skill_node_id) return direct;
  const title = STEP_BINDINGS.get(graph.skill)?.[step.id];
  if (!title) return null;
  const matches = graph.nodes.filter(n => n.title === title);
  return matches.length === 1 ? matches[0] : null;
}

function positiveCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function validRef(value) {
  return typeof value === 'string' && value.trim().length >= 3 && value.trim() !== 'baseline-init';
}

function describeEvidence(record) {
  const parts = [record.evidence, record.evidence_ref, record.artifact_path,
    record.sha256 || record.config_json?.sha256];
  return [...new Set(parts.filter(v => typeof v === 'string' && v.trim()))].join(' · ');
}

function verifiedOperatorSteps(branch, version, eligible) {
  const source = branch.runtime_context_json?.operator_attribution || {};
  const result = { evidence_refs: {} };
  // K04: Require explicit positive branch_epoch match — NEVER accept missing branch_epoch!
  const matches = input => Number(input.objective_version) === version
    && input.branch_epoch != null
    && Number.isSafeInteger(Number(input.branch_epoch))
    && Number(input.branch_epoch) > 0
    && Number(input.branch_epoch) === Number(branch.epoch)
    && (!input.branch_key || input.branch_key === branch.branch_key);
  for (const key of ['operator_developed', 'standalone_verified', 'framework_integrated', 'runtime_hit_verified', 'e2e_gain_verified']) {
    const entry = source[key];
    const ref = entry?.evidence_ref || source.evidence_refs?.[key];
    result[key] = eligible && matches(source) && validRef(ref)
      && (entry === true || (entry?.verified === true && matches({ ...source, ...entry })));
    if (result[key]) result.evidence_refs[key] = ref;
  }
  return result;
}

/**
 * Project only explicit reports. The Markdown topology describes possible paths,
 * never proof of execution. A branch result is scored by the domain evaluator;
 * global goal state has no bearing on an individual branch.
 */
export function projectLiveSkillGraph(compiledGraph, {
  branch = {}, workflow = {}, experiments = [], waits = [], dispatches = [],
  branchCandidate = null, branchGoalMet = false, branchCounts = {},
} = {}) {
  const graph = {
    ...compiledGraph,
    nodes: compiledGraph.nodes.map(n => ({ ...n, status: 'pending', visits: 0, evidence: '', live_note: '' })),
    edges: compiledGraph.edges.map(e => ({ ...e, active: false, passed: false })),
  };
  const rt = branch.runtime_context_json || {};
  const version = Number(workflow.objective_version);
  const current = row => row && branch.branch_key && row.branch_key === branch.branch_key
    && Number(row.objective_version) === version && row.stale_for_objective !== true;
  const status = branch.status || 'idle';
  const unready = branch.track === 'track_formal' && branch.design_ready !== true;
  const notStarted = unready || status === 'queued' || rt.never_started === true;
  const quarantined = status === 'quarantined' || Number(branch.quarantined_leases_count) > 0;
  const stopped = ['cancelled', 'completed', 'signed'].includes(status) || workflow.status === 'completed';
  const paused = ['paused', 'paused_guardrail'].includes(status) || workflow.status === 'paused';
  const openQuestions = waits.filter(w => w.from_branch === branch.branch_key && w.status === 'open');
  const waiting = status === 'waiting_answer' || openQuestions.length > 0;
  const canRun = !notStarted && !quarantined && !stopped && !paused && workflow.status !== 'waiting_review';
  const live = status === 'running' && canRun && !waiting;
  const job = rt.external_job;
  const currentJob = job?.job_id && Number(job.objective_version) === version
    && Number(job.branch_epoch) === Number(branch.epoch)
    && (!job.branch_key || job.branch_key === branch.branch_key);
  const jobRunning = Boolean(currentJob && ['started', 'heartbeat', 'running'].includes(job.status));
  // A session may be idle during external measurement, or active after it exits.
  // Only a job explicitly linked to this step can drive that step's execution state.
  const running = step => canRun && (step.id === job?.step_id ? jobRunning : live);
  const branchExps = experiments.filter(current);
  const turns = branchCounts.turns_count ?? dispatches.filter(d =>
    current(d) && d.status === 'acked' && (
      (d.action === 'dsh_turn' && d.result_json?.model_turn_executed !== false && (!d.result_json || d.result_json.model_turn_executed === true || Number(d.result_json.tokens_delta || 0) > 0 || d.result_json.usage_unconfirmed === true))
      || (d.action === 'handoff_resume' && (d.result_json?.model_turn_executed === true || Number(d.result_json?.tokens_delta || 0) > 0))
    )).length;
  const batches = branchCounts.experiments_count ?? branchExps.length;
  // K08: Missing repeat metadata does not mean zero repeated measurements — report known sum + missing batches honestly!
  const hasServerRepeats = Object.hasOwn(branchCounts, 'repeats_count');
  const reportedExps = branchExps.filter(e => positiveCount(e.config_json?.repeats) > 0);
  const repeatsMissingBatches = Object.hasOwn(branchCounts, 'repeats_missing_batches')
    ? Number(branchCounts.repeats_missing_batches || 0)
    : (hasServerRepeats
        ? (branchCounts.repeats_count == null && batches > 0 ? batches : 0)
        : Math.max(0, batches - reportedExps.length));
  const repeatsKnownSum = Object.hasOwn(branchCounts, 'repeats_known_sum')
    ? Number(branchCounts.repeats_known_sum || 0)
    : (hasServerRepeats
        ? (branchCounts.repeats_count ?? 0)
        : reportedExps.reduce((num, e) => num + e.config_json.repeats, 0));
  const repeats = hasServerRepeats
    ? (repeatsMissingBatches > 0 ? null : branchCounts.repeats_count)
    : (batches > 0 && branchExps.length === batches && repeatsMissingBatches === 0 ? repeatsKnownSum : null);
  const loopRound = Number(rt.live_objective_version) === version && Number(rt.live_epoch) === Number(branch.epoch)
    ? positiveCount(rt.live_loop_round) : 0;
  const validCandidate = row => current(row) && !notStarted && !quarantined && branch.track !== 'track_fast'
    && row.accuracy_ok === true && row.is_reference_baseline !== true
    && row.scope !== 'exploratory' && row.config_json?.scope !== 'exploratory'
    && row.config_json?.exploratory !== true && row.config_json?.acceptance_eligible !== false
    && validRef(row.evidence_ref) && (row.experiment_id ?? row.id) != null;
  const candidate = validCandidate(branchCandidate) ? branchCandidate : null;
  const met = Boolean(candidate && branchGoalMet === true);
  const review = workflow.delivery_review_json;
  const snapshot = review?.snapshot;
  const adopted = Boolean(workflow.status === 'completed' && review?.decision === 'accepted'
    && Number(snapshot?.objective_version) === version && snapshot.branch_key === branch.branch_key
    && snapshot.experiment_id != null && validCandidate(snapshot.candidate)
    && String(snapshot.experiment_id) === String(snapshot.candidate.experiment_id));
  const evidence = adopted ? snapshot.candidate : candidate;
  const gate = graph.nodes.find(n => n.kind === 'gate');

  const steps = Array.isArray(branch.step_flow_json) ? branch.step_flow_json : [];
  const unmapped = [];
  const grouped = new Map();
  for (const step of steps) {
    if (!step?.id || !step.status || step.status === 'pending' || Number(step.objective_version) !== version
      || step.stale_for_objective || (step.branch_key && step.branch_key !== branch.branch_key)) continue;
    if (step.status === 'running' && step.branch_epoch != null && Number(step.branch_epoch) !== Number(branch.epoch)) continue;
    // K04 & L06: Pre-start / queued / unadmitted step records OR laundered draft evidence MUST NEVER light up green!
    const preStartStep = step.branch_admitted === false
      || step.branch_status_at_report === 'queued'
      || (step.status === 'done' && step.evidence_admitted === false)
      || (step.status === 'done' && step.evidence_objective_version != null && Number(step.evidence_objective_version) !== version)
      || (branch.track === 'track_formal' && step.design_ready_at_report === false && step.id !== 'design_ready_gate')
      || (rt.first_started_epoch != null
          && step.branch_epoch != null
          && Number(step.branch_epoch) < Number(rt.first_started_epoch)
          && step.source !== 'control:mark_design_ready'
          && step.id !== 'design_ready_gate');
    const proof = describeEvidence(step) || (step.reused_from?.justification ? `沿用 v${step.reused_from.origin_objective_version}: ${step.reused_from.justification}` : '');
    if (!proof && (step.status === 'done' || (!step.event_id && !step.reported_at))) continue;
    const node = stepNode(graph, step);
    if (!node || node === gate || notStarted || preStartStep) {
      const reported = step.status === 'running' && !running(step) ? 'waiting' : step.status;
      unmapped.push({ ...step, evidence: proof, status: (notStarted || preStartStep) ? 'waiting' : reported });
      continue;
    }
    if (!grouped.has(node)) grouped.set(node, []);
    grouped.get(node).push(step);
  }

  for (const [node, records] of grouped) {
    const latest = records.reduce((a, b) => String(a.updated_at || '') > String(b.updated_at || '') ? a : b);
    node.step_ids = records.map(s => s.id);
    node.evidence = records.map(s => [s.title || s.id, describeEvidence(s)].filter(Boolean).join(' · ')).join('\n');
    node.visits = Math.max(...records.map(s => s.status === 'skipped' ? 0 : positiveCount(s.visits) || 1));
    node.updated_at = latest.updated_at;
    node.live_note = [latest.source, latest.reported_at || latest.updated_at].filter(Boolean).join(' · ');
    if (records.every(s => s.status === 'done')) node.status = 'done';
    else if (records.every(s => s.status === 'skipped')) node.status = 'skipped';
    else if (records.some(s => s.status === 'blocked') || quarantined) node.status = 'blocked';
    else if (records.some(s => s.status === 'running' && running(s))) node.status = 'active';
    else node.status = 'waiting';
    if (stopped && node.status === 'waiting') node.live_note = '分支已结束，本步骤缺少完成回执';
  }

  // A verified model-path hit has a distinct source from the shape contract.
  const attr = verifiedOperatorSteps(branch, version, !notStarted && !quarantined);
  if (graph.skill === 'megakernel-optimization' && attr.runtime_hit_verified) {
    const matches = graph.nodes.filter(n => n.title === '绑定真实路径');
    if (matches.length === 1) {
      const node = matches[0];
      node.status = 'done';
      node.visits = Math.max(1, node.visits);
      node.evidence = attr.evidence_refs.runtime_hit_verified;
      node.live_note = '实载命中已核验';
    }
  }

  // An integration-equivalence or dual-kernel gate requires its own evidence.
  if (gate && evidence && gate.title === '目标达标 / 采纳?') {
    gate.status = met || adopted ? 'done' : 'waiting';
    gate.evidence = [evidence.run_label, 'TTFT ' + (evidence.ttft_ms ?? '—') + ' ms',
      'TPOT ' + (evidence.tpot_ms ?? '—') + ' ms', 'TPS ' + (evidence.throughput_tps ?? '—'),
      describeEvidence(evidence)].filter(Boolean).join(' · ');
    gate.live_note = adopted ? '签收快照已采纳本分支实验' : met ? '本分支候选达标' : '本分支候选未达标';
    gate.visits = 1;
  }

  const active = graph.nodes.find(n => n.status === 'active');
  for (const edge of graph.edges) {
    if (!['flow', 'pass'].includes(edge.type)) continue;
    const from = graph.nodes.find(n => n.id === edge.from);
    const to = graph.nodes.find(n => n.id === edge.to);
    edge.passed = from?.status === 'done' && to?.status === 'done';
    edge.active = from?.status === 'done' && to?.status === 'active';
  }

  const hasEvents = currentJob || turns > 0 || batches > 0 || grouped.size > 0 || unmapped.length > 0;
  const outcome = adopted ? '已采纳本分支实验' : met ? '本分支候选达标'
    : candidate ? '本分支候选未达标' : batches ? '本分支暂无合格候选' : '';
  let summary;
  if (quarantined) summary = '已隔离，等待核查';
  else if (status === 'cancelled') summary = '试验已取消';
  else if (stopped) summary = status === 'signed' ? '分支已签收' : '分支已结束';
  else if (unready) summary = '待准入，尚未通过 DESIGN_READY';
  else if (notStarted) summary = '尚未启动，等待显式启动';
  else if (paused) summary = status === 'paused_guardrail' ? '守护暂停，待主控复核' : '已暂停';
  else if (workflow.status === 'waiting_review') summary = '等待独立审核';
  else if (waiting) summary = '等待跨分支回复' + (openQuestions.length ? ' · ' + openQuestions.length + ' 项' : '');
  else if (live) summary = '会话执行中';
  else summary = hasEvents ? '会话待命，已有记录' : '会话待命，暂无记录';
  if (jobRunning) summary += canRun ? ' · 外部实验运行中' : ' · 外部实验状态待核对';
  if (active) summary += ' · 已报进行中「' + active.title + '」';
  if (outcome) summary += ' · ' + outcome;

  return {
    ...graph,
    runtime: {
      active_node_id: active?.id || null,
      active_edge_type: null,
      loop_round: loopRound,
      has_iterated: loopRound > 1,
      loop_animating: false,
      is_live_running: live,
      external_job_status: currentJob ? job.status : job ? 'unknown' : null,
      summary,
      live_activity: live ? rt.live_activity || '' : '',
      turns_count: turns,
      experiments_count: batches,
      repeats_count: repeats,
      repeats_known_sum: repeatsKnownSum,
      repeats_missing_batches: repeatsMissingBatches,
      branch_goal_met: met,
      branch_adopted: adopted,
      unmapped_steps: unmapped,
      operator_attribution: attr,
    },
  };
}
