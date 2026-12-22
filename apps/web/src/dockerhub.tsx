import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Empty, ErrorMessage, Field, Icon, Loading, Panel,
  api, bytes, chineseDate, useData, useRoute, type Identity, type Row,
} from './core';
import { MarkdownDocument } from './markdown-document';

export type DockerLabelColor = 'purple' | 'blue' | 'emerald' | 'amber' | 'rose' | 'cyan' | 'indigo' | 'slate';
export type DockerLabelCategory = 'hardware' | 'framework' | 'model' | 'topology' | 'custom';
export type DockerLabel = {
  text: string;
  color: DockerLabelColor;
  category: DockerLabelCategory;
};

const LABEL_COLOR_PALETTE: { key: DockerLabelColor; name: string; dot: string }[] = [
  { key: 'purple', name: '紫', dot: '#7c5ce6' },
  { key: 'blue', name: '蓝', dot: '#2b7de9' },
  { key: 'emerald', name: '绿', dot: '#1b9e63' },
  { key: 'amber', name: '琥珀', dot: '#d98218' },
  { key: 'rose', name: '玫红', dot: '#d93d6b' },
  { key: 'cyan', name: '青', dot: '#1395ac' },
  { key: 'indigo', name: '靛蓝', dot: '#4c5bd4' },
  { key: 'slate', name: '灰', dot: '#64708a' },
];
const LABEL_COLOR_SET = new Set<string>(LABEL_COLOR_PALETTE.map(c => c.key));

const LABEL_CATEGORY_META: { key: DockerLabelCategory; label: string }[] = [
  { key: 'custom', label: '自定义' },
  { key: 'hardware', label: '硬件生态' },
  { key: 'framework', label: '推理框架' },
  { key: 'model', label: '模型' },
  { key: 'topology', label: '拓扑' },
];
const LABEL_CATEGORY_SET = new Set<string>(LABEL_CATEGORY_META.map(c => c.key));

const PRESET_COLOR_LABELS: DockerLabel[] = [
  { text: 'Ascend 910C', color: 'purple', category: 'hardware' },
  { text: 'Ascend 910B', color: 'purple', category: 'hardware' },
  { text: 'Ascend 950', color: 'indigo', category: 'hardware' },
  { text: 'MetaX C600U', color: 'cyan', category: 'hardware' },
  { text: 'SGLang', color: 'blue', category: 'framework' },
  { text: 'vLLM', color: 'blue', category: 'framework' },
  { text: 'DeepInfer', color: 'indigo', category: 'framework' },
  { text: 'MindIE', color: 'cyan', category: 'framework' },
  { text: '混布', color: 'emerald', category: 'topology' },
  { text: 'PD分离', color: 'amber', category: 'topology' },
  { text: '生产推荐', color: 'emerald', category: 'custom' },
  { text: '融合优化', color: 'rose', category: 'custom' },
];

const DEFAULT_OTHER_REPO_RE = /(?:^|\/)(?:codexweb|agentmesh|team-agent-hub|hello-world|ext-test|nginx|caddy|postgres|postgresql|redis|mysql|alpine|busybox|ubuntu|debian|centos|openclaw|hermes|grafana|prometheus|minio|registry)(?:$|[-_])/i;

const NON_FRAMEWORK_STACK_TOKENS = new Set([
  'cann', 'cuda', 'rocm', 'maca', 'python', 'pytorch', 'torch', 'torch_npu', 'triton',
  'ubuntu', 'centos', 'debian', 'linux', 'arm64', 'amd64', 'aarch64', 'x86_64', 'ascend',
]);

function normalizeLabels(raw: unknown): DockerLabel[] {
  if (!Array.isArray(raw)) return [];
  const out: DockerLabel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let text = '';
    let color: DockerLabelColor = 'purple';
    let category: DockerLabelCategory = 'custom';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      text = String(obj.text || obj.label || '').trim();
      const c = String(obj.color || '').trim().toLowerCase();
      if (LABEL_COLOR_SET.has(c)) color = c as DockerLabelColor;
      const cat = String(obj.category || '').trim().toLowerCase();
      if (LABEL_CATEGORY_SET.has(cat)) category = cat as DockerLabelCategory;
    }
    if (!text) continue;
    if (text.length > 48) text = text.slice(0, 48).trim();
    const k = text.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ text, color, category });
    if (out.length >= 24) break;
  }
  return out;
}

function normalizeModelShortName(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const idx = s.lastIndexOf('/');
  return idx >= 0 && idx < s.length - 1 ? s.slice(idx + 1).trim() : s;
}

function extractImageHardwares(img: Row): string[] {
  const found: string[] = [];
  const pushUnique = (v: string) => {
    const clean = v.trim();
    if (!clean || /^(通用服务器|通用|未知|无|-|—)$/.test(clean)) return;
    if (!found.some(x => x.toLowerCase() === clean.toLowerCase())) found.push(clean);
  };
  const hwRaw = String(img.hardware_target || '').trim();
  if (hwRaw) {
    for (const part of hwRaw.split(/[,，|]+/)) pushUnique(part);
  }
  for (const lbl of normalizeLabels(img.tags)) {
    if (lbl.category === 'hardware') pushUnique(lbl.text);
  }
  return found;
}

function extractImageFrameworks(img: Row): string[] {
  const found: string[] = [];
  const pushUnique = (v: string) => {
    const clean = v.trim();
    if (!clean || clean.length < 2) return;
    if (!found.some(x => x.toLowerCase() === clean.toLowerCase())) found.push(clean);
  };
  for (const lbl of normalizeLabels(img.tags)) {
    if (lbl.category === 'framework') pushUnique(lbl.text);
  }
  const stackRaw = String(img.framework_stack || '').trim();
  if (stackRaw) {
    const segments = stackRaw.split(/[·|,/；;]+/).map(s => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const asciiMatch = seg.match(/^([A-Za-z][A-Za-z0-9+._-]{1,24})/);
      if (asciiMatch) {
        const tok = asciiMatch[1];
        if (!NON_FRAMEWORK_STACK_TOKENS.has(tok.toLowerCase())) {
          pushUnique(tok);
          break;
        }
      } else if (seg.length <= 24) {
        pushUnique(seg);
        break;
      }
    }
  }
  return found;
}

function extractImageTopologies(img: Row): string[] {
  const found: string[] = [];
  const pushUnique = (v: string) => {
    const clean = v.trim();
    if (!clean) return;
    if (!found.some(x => x.toLowerCase() === clean.toLowerCase())) found.push(clean);
  };
  const explicitTopo = String(img.topology || '').trim();
  if (explicitTopo) {
    for (const part of explicitTopo.split(/[\/,，·|]+/)) pushUnique(part);
  }
  for (const lbl of normalizeLabels(img.tags)) {
    if (lbl.category === 'topology') pushUnique(lbl.text);
  }
  if (found.length === 0) {
    const tagAndDesc = `${String(img.tag || '')} ${String(img.description || '').slice(0, 600)} ${String(img.framework_stack || '')}`.toLowerCase();
    if (/(?:^|[-_\s/])pd(?:[-_\s/]|分离|$)|prefill.*decode|disaggregated/.test(tagAndDesc)) {
      pushUnique('PD分离');
    } else if (/混布|混部|单机单框架|colocated/.test(tagAndDesc)) {
      pushUnique('混布');
    }
  }
  return found;
}

function matchesHardwareFilter(img: Row, selected: string): boolean {
  if (!selected) return true;
  const target = selected.trim().toLowerCase();
  if (extractImageHardwares(img).some(h => h.toLowerCase() === target || h.toLowerCase().includes(target))) return true;
  const labels = normalizeLabels(img.tags);
  if (labels.some(l => l.text.toLowerCase() === target || l.text.toLowerCase().includes(target))) return true;
  const hay = `${String(img.hardware_target || '')} ${String(img.description || '').slice(0, 600)}`.toLowerCase();
  return hay.includes(target);
}

function matchesFrameworkFilter(img: Row, selected: string): boolean {
  if (!selected) return true;
  const target = selected.trim().toLowerCase();
  if (extractImageFrameworks(img).some(f => f.toLowerCase() === target || f.toLowerCase().includes(target))) return true;
  const labels = normalizeLabels(img.tags);
  if (labels.some(l => l.text.toLowerCase() === target || l.text.toLowerCase().includes(target))) return true;
  const hay = `${String(img.framework_stack || '')} ${String(img.repository || '')} ${String(img.description || '').slice(0, 600)}`.toLowerCase();
  return hay.includes(target);
}

function matchesModelFilter(img: Row, selected: string): boolean {
  if (!selected) return true;
  const targetNorm = normalizeModelShortName(selected).toLowerCase();
  const rawTarget = selected.trim().toLowerCase();
  const modelVal = String(img.model_target || '').trim();
  if (modelVal) {
    const mvLow = modelVal.toLowerCase();
    const mvShort = normalizeModelShortName(modelVal).toLowerCase();
    if (mvLow === rawTarget || mvShort === targetNorm || mvLow.includes(targetNorm)) return true;
  }
  const labels = normalizeLabels(img.tags);
  if (labels.some(l => l.text.toLowerCase() === rawTarget || normalizeModelShortName(l.text).toLowerCase() === targetNorm)) {
    return true;
  }
  return String(img.description || '').slice(0, 600).toLowerCase().includes(targetNorm);
}

function matchesTopologyFilter(img: Row, selected: string): boolean {
  if (!selected) return true;
  const target = selected.trim().toLowerCase();
  if (extractImageTopologies(img).some(t => t.toLowerCase() === target || t.toLowerCase().includes(target))) return true;
  const labels = normalizeLabels(img.tags);
  if (labels.some(l => l.text.toLowerCase() === target)) return true;
  return String(img.description || '').slice(0, 600).toLowerCase().includes(target);
}

function matchesCustomTagFilter(img: Row, selected: string): boolean {
  if (!selected) return true;
  const target = selected.trim().toLowerCase();
  return normalizeLabels(img.tags).some(l => l.text.toLowerCase() === target);
}

const FALLBACK_DESCRIPTION_SPEC_TEMPLATE = [
  '## 镜像用途',
  '（写清框架/硬件/形态定位、适用模型、对应任务与实验编号，以及是否自包含代码补丁/算子/缓存或依赖外部复现包）',
  '',
  '## 基础环境',
  '| 配置项 | 版本及配置 |',
  '|---|---|',
  '| CPU 架构 | arm64（aarch64）/ amd64 |',
  '| 适配硬件与拓扑 | Ascend 910C（A3）单机 8 卡 16 Die / 双机 PD 分离 / MetaX C600U |',
  '| 推理框架与 Commit | SGLang / vLLM / DeepInfer @ <git_commit_sha> |',
  '| CANN / 驱动 / 固件 | CANN <版本> · 宿主驱动 <版本> · NPU 固件 <版本> |',
  '| Python / PyTorch / 加速库 | Python <版本> · PyTorch <版本> · torch_npu <版本> · Triton Ascend <版本> |',
  '| 权重与量化 / KV Cache | <模型全名与量化方式> · KV Cache <BF16/INT8> |',
  '',
  '## 核心优化内容',
  '1. **<优化项 1>**：改动模块、核心机制、生效开关与解决的瓶颈。',
  '',
  '## 推荐推理配置（复现性能必填，禁止省略）',
  '| 参数 | 实测配置 |',
  '|---|---|',
  '| 物理卡 / 逻辑设备 | 如 8 卡 / 16 × 64 GiB |',
  '| TP / EP / Attention DP | 如 TP=16 / EP=16 / DP=4 |',
  '| Context Length / Max Total Tokens / Max Running Requests | 如 270336 / 1100000 / 16 |',
  '| Chunked Prefill Size / 每路 Prefill / Mem Fraction Static | 如 32768 / 8192 / 0.93 |',
  '| Attention / MoE / 投机解码后端 | 如 dsv4 / ascend_fuseep / DSPARK |',
  '| Random Seed / 确定性开关 | 如 Random Seed / HCCL_DETERMINISTIC=1 |',
  '',
  '## 实测性能与精度对拍',
  '- 测试日期与节点 / 测试口径（并发、输入输出长度、预热/正式条数、统计轮数、冷热启动）/ 基线来源',
  '',
  '| 输入长度 | 输出吞吐（tok/s） | 平均 / P99 TTFT（s） | 平均 / P99 TPOT（ms） | 相对基线提升 | 精度对拍 |',
  '|---|---:|---:|---:|---:|---|',
  '| 32K | - | - | - | - | PASS / 指标 |',
  '',
  '## 关联资料与注意事项',
  '- 关联任务 / 实验报告 / 复现包链接（含 SHA256）/ PR 链接；写清硬件驱动限制、是否含权重及精度稳定性边界。',
].join('\n');

const FALLBACK_USAGE_NOTES_SPEC_TEMPLATE = [
  '## 1. 镜像拉取与校验（固定 Tag + Digest）',
  '```bash',
  'docker pull dockerhub.leafs.dpdns.org:8899/<repository>:<tag>',
  '```',
  '',
  '## 2. 前置依赖与挂载目录（复现必备，缺一不可）',
  '- 模型权重（`:ro`）：`<宿主机权重绝对路径>`',
  '- 外部复现包 / 补丁 / 初始缓存（若未内置于镜像则必填）：下载地址、SHA256 与挂载路径',
  '- 驱动与网络配置：`/usr/local/Ascend/driver:ro`、`/etc/hccn.conf:ro`、设备映射与 shm 要求',
  '',
  '## 3. 完整容器启动命令 + 必填环境变量 + 服务拉起命令',
  '```bash',
  '# 完整 docker run 命令 + 全部影响性能/精度的环境变量 + 完整服务启动参数（PD 分离需分列 P/D）',
  '```',
  '',
  '## 4. 离线自检、健康检查与同口径性能复现命令',
  '```bash',
  '# verify.py / health check / 完整 AISBench 或压测脚本命令（与「实测性能」口径严格一致）',
  '```',
  '',
  '## 构建说明',
  '### 官方基础镜像及融合版本演进',
  '',
  'TASK-18 SGLang Fusion 融合版基于 Ascend 官方 SGLang A3 ARM64 开发镜像进行二次开发、模型适配及性能优化。',
  '',
  '在保留 SGLang 原有推理框架的基础上，融合 xLLM、DeepInfer、vLLM 等框架的优化思路，针对 DeepSeek-V4.1-Flash-1017 W8A8 在 Ascend 910C 上的推理性能进行专项重构。',
  '',
  '#### 官方基础版本',
  '',
  '| 配置项 | 版本及配置 |',
  '|---|---|',
  '| 官方源码仓库 | https://github.com/Ascend/sglang |',
  '| 官方镜像仓库 | quay.io/ascend/sglang |',
  '| 官方镜像 Tag | cann9.2.0-a3-20261111 |',
  '| 基础镜像构建日期 | 2026-11-11 |',
  '| SGLang 版本 | 0.0.0.dev22278+gd0e354bb7.d20261111 |',
  '| 官方源码 Commit 短标识 | d0e354bb7 |',
  '| CANN | 9.2.0-A3 |',
  '| CPU 架构 | linux/arm64（aarch64） |',
  '| 适配硬件 | Ascend 910C（A3） |',
  '| 适配模型 | DeepSeek-V4.1-Flash-1017 W8A8 |',
  '',
  '官方基础镜像：',
  '',
  '`quay.io/ascend/sglang:cann9.2.0-a3-20261111`',
  '',
  '基础镜像 Manifest Digest：',
  '',
  '`sha256:8b52b8f5819cf48262f4a2212aa9218c5d4c063dbe71a78e641bb7d0b6d57ebf`',
  '',
  '基础镜像 Docker Image ID：',
  '',
  '`sha256:08367522c4f9803fb876808c2cd4afe459e7e2b0adaab5a0daf36061edf8e517`',
  '',
  '#### 融合版开发与构建信息',
  '',
  '| 配置项 | 版本及配置 |',
  '|---|---|',
  '| 研发任务 | TASK-18 |',
  '| 研发仓库 | Inference-Foundry |',
  '| 融合开发分支 | fusion-sglang(xllm_deepinfer)-dsv4.1flash1017-910c |',
  '| 单机融合版构建 Commit | 718cad4d6662c4e4a88dae0e0c74c0269375b98a |',
  '| 单机发行版本 | 20261218-r02 |',
  '| PD 融合版归档 Commit | 911b6366522acd0c45d6c2bff68dfefab8d1e1ba |',
  '| PD 发行版本 | 20261220-r01 |',
  '',
  '#### 融合优化范围',
  '',
  '- DeepSeek-V4.1-Flash-1017 W8A8 模型适配。',
  '- Ascend A3 Attention、SWA 有界回放及 QLI 优化。',
  '- FuseEP 专家并行、动态路由及专家副本布局优化。',
  '- DSpark 投机解码及目标模型验证优化。',
  '- Suffix Prompt 历史匹配提案。',
  '- Prefill 与 Decode 请求调度及跨 DP 组同步优化。',
  '- Engram 主机内存卸载及访问路径优化。',
  '- 自定义 Ascend 算子及运行时覆盖。',
  '- 编译缓存预置及长尾时延优化。',
  '- PD 版本额外集成 Mooncake KV 传输、双端角色调度、计算图复用及专用解码优化。',
  '',
  '#### 版本及构建依据',
  '',
  '- [官方基础镜像清单](https://github.com/wio1997/Inference-Foundry/blob/911b6366522acd0c45d6c2bff68dfefab8d1e1ba/reproduction/20261215/task18/images.json)',
  '- [融合版实际运行框架版本](https://github.com/wio1997/Inference-Foundry/blob/911b6366522acd0c45d6c2bff68dfefab8d1e1ba/reproduction/20261215/task18/receipts/fused_sglang/32768/server_info_before.json)',
  '- [单机融合版镜像构建校验](https://github.com/wio1997/Inference-Foundry/blob/911b6366522acd0c45d6c2bff68dfefab8d1e1ba/reproduction/20261215/deployment_audit/published-image-contract-check.json)',
  '- [融合版研发仓库首页](https://github.com/wio1997/Inference-Foundry/tree/fusion-sglang%28xllm_deepinfer%29-dsv4.1flash1017-910c)',
  '- [PD融合版部署及验收记录](https://github.com/wio1997/Inference-Foundry/blob/911b6366522acd0c45d6c2bff68dfefab8d1e1ba/reproduction/20261215/cohort_refill/pd-decode-c52-32k/live-1278-1279/intake-and-loops/matrix.md)',
].join('\n');

function buildDualSpecTemplateForAgent(descTpl: string, usageTpl: string): string {
  return [
    '请严格按照以下两段规范模板，结合本次任务的真实镜像配置、启动脚本、环境变量与实测记录，完整总结并分别输出可直接粘贴到 AgentMesh DockerHub 仓库「镜像描述」与「启动命令 / 挂载与使用备注」两个输入框的 Markdown 内容。',
    '',
    '> **完整性强制要求（确保他人复制即可独立复现同等性能与精度）**：',
    '> 1. 所有影响性能与精度的参数（架构/卡型/宿主驱动/固件/CANN/框架 Commit、TP/EP/DP、上下文与批处理上限、Chunked Prefill、显存占比、Attention/MoE/投机解码配置、随机种子与确定性开关、全部生效环境变量、挂载路径、完整启动与压测复现命令）必须写全写实，禁止使用“略/同上/默认”省略。',
    '> 2. 必须在「构建说明」中写清本镜像基于哪个官方基础镜像（含镜像 Tag、Manifest Digest、Docker Image ID、官方源码仓库与 Commit）、二次开发/融合构建分支与 Commit、优化改动范围以及版本构建依据链接，便于后续源码升级和性能回溯对比。',
    '> 3. 仅依据真实实测记录填写，未验证项或依赖外部复现包/预编译缓存/权重的条件必须在「注意事项」与「前置依赖」中明确声明，严禁编造数据。',
    '',
    '---',
    '',
    '# 一、【镜像描述】填写规范模板',
    '',
    descTpl.trim(),
    '',
    '---',
    '',
    '# 二、【启动命令 / 挂载与使用备注】填写规范模板',
    '',
    usageTpl.trim(),
    '',
  ].join('\n');
}

function buildImageDetailMarkdown(img: Row, registryHost: string): string {
  const repo = String(img.repository || '').trim();
  const tag = String(img.tag || '').trim();
  const imageRef = String(img.image_ref || `${registryHost}/${repo}:${tag}`);
  const isPending = img.status === 'pending';
  const customTags = normalizeLabels(img.tags);
  const metaFacts = [
    img.size_bytes != null ? bytes(Number(img.size_bytes)) : null,
    img.digest ? String(img.digest).replace(/^sha256:/, '').slice(0, 12) : null,
    img.registry_created_at ? `推送 ${chineseDate(img.registry_created_at, true)}` : null,
    img.created_by_name ? `维护 ${img.created_by_name}` : null,
    img.updated_at ? `更新 ${chineseDate(img.updated_at, true)}` : null,
  ].filter(Boolean);

  const lines: string[] = [
    `# ${repo}:${tag}`,
    '',
    `- **镜像地址**：\`${imageRef}\``,
    `- **状态**：${isPending ? '待提交' : '已入库'}`,
  ];
  if (img.architecture) lines.push(`- **CPU 架构**：\`${String(img.architecture).trim()}\``);
  if (img.hardware_target) lines.push(`- **硬件生态**：${String(img.hardware_target).trim()}`);
  if (img.model_target) lines.push(`- **适用模型**：${String(img.model_target).trim()}`);
  if (img.framework_stack) lines.push(`- **框架 / 依赖**：${String(img.framework_stack).trim()}`);
  if (img.topology) lines.push(`- **部署拓扑**：${String(img.topology).trim()}`);
  if (img.source_image) lines.push(`- **源镜像**：\`${String(img.source_image).trim()}\``);
  if (img.task_ref) lines.push(`- **关联任务**：${String(img.task_ref).trim()}`);
  if (customTags.length > 0) {
    lines.push(`- **标签**：${customTags.map(t => `\`${t.text}\``).join('、')}`);
  }
  if (metaFacts.length > 0) {
    lines.push(`- **镜像信息**：${metaFacts.join(' · ')}`);
  }

  const descText = String(img.description || '').trim();
  if (descText) {
    lines.push('', '## 镜像描述', '', descText);
  }
  const usageText = String(img.usage_notes || '').trim();
  if (usageText) {
    lines.push('', '## 启动命令 / 挂载与使用备注', '', usageText);
  }
  return lines.join('\n').trim() + '\n';
}

function stripMarkdownToInlineText(raw: string): string {
  if (!raw) return '';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const parts: string[] = [];
  let inFence = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!trimmed) continue;
    // Skip pure section headings (e.g. "## 镜像用途", "### 用途与版本"), horizontal rules & table separators
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    const clean = trimmed
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) parts.push(clean);
    if (parts.join(' ').length >= 300) break;
  }
  if (parts.length === 0) {
    return raw.replace(/[#*_`>\-\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function buildUniformDescPreview(descText: string, usageText: string): string {
  const fromDesc = stripMarkdownToInlineText(descText);
  if (fromDesc.length >= 120) return fromDesc;
  const fromUsage = stripMarkdownToInlineText(usageText);
  if (fromDesc && fromUsage) return `${fromDesc} · ${fromUsage}`;
  return fromDesc || fromUsage;
}

function imageReleaseTimeMs(item: Row): number {
  const regTs = Date.parse(String(item.registry_created_at || '')) || 0;
  if (regTs > 0) return regTs;
  return Date.parse(String(item.created_at || '')) || 0;
}

function imageEffectiveTimeMs(item: Row): number {
  return Math.max(
    imageReleaseTimeMs(item),
    Date.parse(String(item.updated_at || '')) || 0,
  );
}

function extractTagDateNum(tag: unknown): number {
  const m = String(tag || '').match(/(?:^|[-_./])(20\d{6})(?:$|[-_./a-zA-Z])/);
  return m ? Number(m[1]) : 0;
}

function extractTagVersionTuple(tag: unknown): [number, number, number] {
  const m = String(tag || '').match(/(?:^|[-_./])[vr](\d+)(?:\.(\d+))?(?:\.(\d+))?(?:$|[-_./])/i);
  if (!m) return [0, 0, 0];
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
}

function compareDockerImageVersions(a: Row, b: Row): number {
  if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
  const aLatest = String(a.tag || '').toLowerCase() === 'latest';
  const bLatest = String(b.tag || '').toLowerCase() === 'latest';
  if (a.digest && a.digest === b.digest && aLatest !== bLatest) return aLatest ? -1 : 1;
  // T18: Rank by semantic date/revision tag, then image release/push timestamp (NEVER metadata updated_at!)
  const da = extractTagDateNum(a.tag);
  const db = extractTagDateNum(b.tag);
  if (db !== da) return db - da;
  const va = extractTagVersionTuple(a.tag);
  const vb = extractTagVersionTuple(b.tag);
  for (let i = 0; i < 3; i++) {
    if (vb[i] !== va[i]) return vb[i] - va[i];
  }
  const ta = imageReleaseTimeMs(a);
  const tb = imageReleaseTimeMs(b);
  if (Math.abs(tb - ta) > 1000) return tb - ta;
  if (aLatest !== bLatest) return aLatest ? -1 : 1;
  return String(b.tag || '').localeCompare(String(a.tag || ''), undefined, { numeric: true });
}

type RepoVersionGroup = {
  key: string;
  repository: string;
  variant: string;
  latest: Row;
  history: Row[];
  all: Row[];
};

const PURE_ALIAS_TAG_RE = /^(?:latest|stable|nightly|dev|main|master|edge|beta|alpha|canary)$/i;
const PURE_VERSION_TAG_RE = /^(?:20\d{6}(?:[-_.]?(?:\d{4,6}|[vr]\d+(?:\.\d+)*|rc\d+))?|[vr]?\d+(?:\.\d+){0,3}(?:[-_.](?:rc|alpha|beta|rev|build|b|r)\d+)?|(?:rc|rev|build)\d+)$/i;

function extractTagSeriesVariant(repository: string, tag: string): string {
  const repoNorm = repository.trim().toLowerCase();
  let t = tag.trim().toLowerCase();
  if (!t || PURE_ALIAS_TAG_RE.test(t) || PURE_VERSION_TAG_RE.test(t)) return '';

  t = t.replace(/[-_.](?:git|sha)[0-9a-f]{6,12}$/i, '');
  t = t.replace(/([-_.](?:20\d{6}|[vr]\d+(?:\.\d+)*))[-_.]\d{2,8}$/i, '$1');
  t = t.replace(/[-_.](?:rc|alpha|beta|rev|build|b|r)\d+$/i, '');
  t = t.replace(/[-_.]v\d+(?:\.\d+){0,3}$/i, '');
  t = t.replace(/[-_.]20\d{2}[-_.]\d{2}[-_.]\d{2}$/i, '');
  t = t.replace(/[-_.]20\d{6,12}$/i, '');
  t = t.replace(/[-_.]v\d+(?:\.\d+){0,3}$/i, '');

  const repoBase = repoNorm.includes('/') ? repoNorm.slice(repoNorm.lastIndexOf('/') + 1) : repoNorm;
  if (!t || PURE_ALIAS_TAG_RE.test(t) || PURE_VERSION_TAG_RE.test(t) || t === repoNorm || t === repoBase) {
    return '';
  }
  return t;
}

function groupDockerImagesByRepo(images: Row[]): RepoVersionGroup[] {
  const byRepo = new Map<string, Row[]>();
  for (const img of images) {
    const repo = String(img.repository || '');
    const list = byRepo.get(repo);
    if (list) list.push(img);
    else byRepo.set(repo, [img]);
  }

  const bySeries = new Map<string, { repository: string; variant: string; items: Row[] }>();
  for (const [repository, repoItems] of byRepo.entries()) {
    const digestToVariant = new Map<string, Set<string>>();
    const initialVariants = new Map<Row, string>();
    for (const img of repoItems) {
      const tag = String(img.tag || '');
      const variant = extractTagSeriesVariant(repository, tag);
      initialVariants.set(img, variant);
      if (!PURE_ALIAS_TAG_RE.test(tag.trim()) && img.digest) {
        const d = String(img.digest);
        let set = digestToVariant.get(d);
        if (!set) {
          set = new Set<string>();
          digestToVariant.set(d, set);
        }
        set.add(variant);
      }
    }

    for (const img of repoItems) {
      const tag = String(img.tag || '').trim();
      let variant = initialVariants.get(img) || '';
      if (PURE_ALIAS_TAG_RE.test(tag) && img.digest) {
        const matches = digestToVariant.get(String(img.digest));
        if (matches && matches.size === 1) {
          variant = [...matches][0];
        }
      }
      const key = variant ? `${repository}/${variant}` : repository;
      const bucket = bySeries.get(key);
      if (bucket) bucket.items.push(img);
      else bySeries.set(key, { repository, variant, items: [img] });
    }
  }

  const groups: RepoVersionGroup[] = [];
  for (const [key, { repository, variant, items }] of bySeries.entries()) {
    const sorted = [...items].sort(compareDockerImageVersions);
    groups.push({
      key,
      repository,
      variant,
      latest: sorted[0],
      history: sorted.slice(1),
      all: sorted,
    });
  }
  groups.sort((ga, gb) => {
    const cmp = compareDockerImageVersions(ga.latest, gb.latest);
    if (cmp !== 0) return cmp;
    return ga.key.localeCompare(gb.key);
  });
  return groups;
}

function getTodayYyyymmdd(): string {
  const d = new Date();
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTagDateAndRevision(rawTag: string): string {
  let t = String(rawTag || '').trim();
  if (!t || PURE_ALIAS_TAG_RE.test(t)) return '';
  if (/^20\d{6}(?:[-_.]?(?:r|v|rc|rev)\d+(?:\.\d+)*)?$/i.test(t)) return '';
  t = t.replace(/[-_.](?:r|rc|rev|build)\d+$/i, '');
  t = t.replace(/[-_.]20\d{2}[-_.]\d{2}[-_.]\d{2}$/i, '');
  t = t.replace(/[-_.]20\d{6}$/i, '');
  t = t.replace(/[-_.](?:r|rc|rev)\d+$/i, '');
  t = t.replace(/[-_.]+$/g, '');
  if (!t || PURE_ALIAS_TAG_RE.test(t)) return '';
  return t;
}

function buildInheritedNextTag(baseTag: string, existingTagsInRepo: string[], todayStr = getTodayYyyymmdd()): string {
  let effectiveBase = String(baseTag || '').trim();
  if (!effectiveBase || PURE_ALIAS_TAG_RE.test(effectiveBase)) {
    const dated = existingTagsInRepo.find(t => !PURE_ALIAS_TAG_RE.test(String(t || '').trim()));
    if (dated) effectiveBase = String(dated).trim();
  }
  const prefix = stripTagDateAndRevision(effectiveBase);
  const dateStem = prefix ? `${prefix}-${todayStr}` : todayStr;
  const revRe = new RegExp(`^${escapeRegExp(dateStem)}-r(\\d+)$`, 'i');
  const existingLower = new Set(existingTagsInRepo.map(t => String(t || '').trim().toLowerCase()));

  let maxRev = 0;
  for (const t of existingTagsInRepo) {
    const m = revRe.exec(String(t || '').trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxRev) maxRev = n;
    }
  }
  let nextRev = maxRev + 1;
  let candidate = `${dateStem}-r${String(nextRev).padStart(2, '0')}`;
  while (existingLower.has(candidate.toLowerCase())) {
    nextRev += 1;
    candidate = `${dateStem}-r${String(nextRev).padStart(2, '0')}`;
  }
  return candidate;
}

async function copyTextReliable(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for non-HTTPS LAN origins
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function maskPasswordInCmd(cmd: string): string {
  return cmd.replace(/echo '[^']*' \|/, "echo '********' |");
}

type BannerNotice = {
  kind: 'pull' | 'push' | 'info';
  title: string;
  detail: string;
  command?: string;
  imageRef?: string;
  copied: boolean;
};

export function DockerHubBoard({ me, tabsSlot }: { me: Identity; tabsSlot?: ReactNode }) {
  const cache = useQueryClient();
  const route = useRoute();
  const openTargetRef = new URLSearchParams(route.split('?')[1] || '').get('open') || '';
  const handledOpenRef = useRef('');
  const isAdmin = ['owner', 'admin'].includes(me.member.role);
  const canWrite = me.member.role !== 'viewer';

  const [queryInput, setQueryInput] = useState('');
  const [hardwareFilter, setHardwareFilter] = useState('');
  const [frameworkFilter, setFrameworkFilter] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [topologyFilter, setTopologyFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [banner, setBanner] = useState<BannerNotice | null>(null);
  const [showRawCmd, setShowRawCmd] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [actionErr, setActionErr] = useState<unknown>(null);

  const [submitOpen, setSubmitOpen] = useState(false);
  const [otherModalOpen, setOtherModalOpen] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  const [viewing, setViewing] = useState<Row | null>(null);
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});

  const qs = new URLSearchParams();
  if (refreshTick > 0) qs.set('refresh', '1');
  const url = '/dockerhub/images' + (qs.toString() ? `?${qs.toString()}` : '');
  const board = useData<Row>(url, true, 30000);

  const data = board.data || {};
  const allImages: Row[] = Array.isArray(data.images) ? data.images : [];
  const primaryImages = useMemo(() => allImages.filter(img => !img.is_other), [allImages]);
  const otherImages = useMemo(() => allImages.filter(img => Boolean(img.is_other)), [allImages]);
  const otherRepoGroups = useMemo(() => groupDockerImagesByRepo(otherImages), [otherImages]);

  // Support deep-linking from Overview Docker仓库 card (?hub=dockerhub&open=repo:tag)
  useEffect(() => {
    if (!openTargetRef) {
      handledOpenRef.current = '';
      return;
    }
    if (handledOpenRef.current === openTargetRef || allImages.length === 0) return;
    const targetLower = openTargetRef.trim().toLowerCase();
    const matched = allImages.find(img => `${img.repository}:${img.tag}`.toLowerCase() === targetLower);
    if (matched) {
      handledOpenRef.current = openTargetRef;
      setViewing(matched);
    }
  }, [openTargetRef, allImages]);

  // Build 100% data-driven categorized filter options purely from actual primary images (zero hardcoded empty options)
  const hardwareOptions = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (v: string) => {
      const clean = v.trim();
      if (!clean) return;
      const k = clean.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      ordered.push(clean);
    };
    for (const img of primaryImages) {
      for (const h of extractImageHardwares(img)) add(h);
    }
    return ordered
      .map(val => ({
        value: val,
        count: primaryImages.filter(img => matchesHardwareFilter(img, val)).length,
      }))
      .filter(opt => opt.count > 0)
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }, [primaryImages]);

  const frameworkOptions = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (v: string) => {
      const clean = v.trim();
      if (!clean) return;
      const k = clean.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      ordered.push(clean);
    };
    for (const img of primaryImages) {
      for (const f of extractImageFrameworks(img)) add(f);
    }
    return ordered
      .map(val => ({
        value: val,
        count: primaryImages.filter(img => matchesFrameworkFilter(img, val)).length,
      }))
      .filter(opt => opt.count > 0)
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }, [primaryImages]);

  const modelOptions = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (v: string) => {
      const short = normalizeModelShortName(v);
      if (!short) return;
      const k = short.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      ordered.push(short);
    };
    for (const img of primaryImages) {
      if (img.model_target) add(String(img.model_target));
      for (const lbl of normalizeLabels(img.tags)) {
        if (lbl.category === 'model') add(lbl.text);
      }
    }
    return ordered
      .map(val => ({
        value: val,
        count: primaryImages.filter(img => matchesModelFilter(img, val)).length,
      }))
      .filter(opt => opt.count > 0)
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }, [primaryImages]);

  const topologyOptions = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (v: string) => {
      const clean = v.trim();
      if (!clean) return;
      const k = clean.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      ordered.push(clean);
    };
    for (const img of primaryImages) {
      for (const t of extractImageTopologies(img)) add(t);
    }
    return ordered
      .map(val => ({
        value: val,
        count: primaryImages.filter(img => matchesTopologyFilter(img, val)).length,
      }))
      .filter(opt => opt.count > 0)
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }, [primaryImages]);

  const customTagOptions = useMemo(() => {
    const map = new Map<string, { text: string; color: DockerLabelColor; count: number }>();
    for (const img of primaryImages) {
      const seenImg = new Set<string>();
      for (const lbl of normalizeLabels(img.tags)) {
        const k = lbl.text.toLowerCase();
        if (seenImg.has(k)) continue;
        seenImg.add(k);
        const cur = map.get(k);
        if (cur) cur.count += 1;
        else map.set(k, { text: lbl.text, color: lbl.color, count: 1 });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
  }, [primaryImages]);

  const searchNorm = queryInput.trim().toLowerCase();
  const hasActiveFilters = Boolean(
    searchNorm || hardwareFilter || frameworkFilter || modelFilter || topologyFilter || tagFilter,
  );

  const filteredPrimaryImages = useMemo(() => {
    return primaryImages.filter(img => {
      if (!matchesHardwareFilter(img, hardwareFilter)) return false;
      if (!matchesFrameworkFilter(img, frameworkFilter)) return false;
      if (!matchesModelFilter(img, modelFilter)) return false;
      if (!matchesTopologyFilter(img, topologyFilter)) return false;
      if (!matchesCustomTagFilter(img, tagFilter)) return false;
      if (searchNorm) {
        const hay = [
          img.repository,
          img.tag,
          img.description,
          img.architecture,
          img.hardware_target,
          img.framework_stack,
          img.model_target,
          img.topology,
          img.task_ref,
          img.usage_notes,
          img.created_by_name,
          ...normalizeLabels(img.tags).map(t => t.text),
          ...extractImageTopologies(img),
        ].join(' ').toLowerCase();
        if (!hay.includes(searchNorm)) return false;
      }
      return true;
    });
  }, [primaryImages, hardwareFilter, frameworkFilter, modelFilter, topologyFilter, tagFilter, searchNorm]);

  const repoGroups = useMemo(() => groupDockerImagesByRepo(filteredPrimaryImages), [filteredPrimaryImages]);
  const multiVersionRepos = useMemo(
    () => repoGroups.filter(g => g.history.length > 0).map(g => g.key),
    [repoGroups],
  );
  const allHistoryExpanded = multiVersionRepos.length > 0 && multiVersionRepos.every(r => Boolean(expandedRepos[r]));
  const historyHiddenCount = filteredPrimaryImages.length - repoGroups.length;
  const myAcc: Row | null = data.my_account || null;
  const registryHost = String(data.registry_host || 'dockerhub.leafs.dpdns.org:8899');
  const defaultTemplate = String(data.default_description_template || '').trim() || FALLBACK_DESCRIPTION_SPEC_TEMPLATE;
  const defaultUsageTemplate = String(data.default_usage_notes_template || '').trim() || FALLBACK_USAGE_NOTES_SPEC_TEMPLATE;

  function clearAllFilters() {
    setQueryInput('');
    setHardwareFilter('');
    setFrameworkFilter('');
    setModelFilter('');
    setTopologyFilter('');
    setTagFilter('');
  }

  function toggleRepoHistory(repo: string) {
    setExpandedRepos(prev => ({ ...prev, [repo]: !prev[repo] }));
  }

  function toggleAllHistory() {
    if (allHistoryExpanded) {
      setExpandedRepos({});
    } else {
      const next: Record<string, boolean> = {};
      for (const r of multiVersionRepos) next[r] = true;
      setExpandedRepos(next);
    }
  }

  async function refreshBoard(forceRemote = false) {
    if (forceRemote) {
      setRefreshTick(t => t + 1);
    }
    await cache.invalidateQueries({ queryKey: ['hub'], predicate: ({ queryKey }) => String(queryKey[1]).startsWith('/dockerhub/') });
  }

  async function handlePull(img: Row) {
    const key = `pull:${img.repository}:${img.tag}`;
    setBusyKey(key);
    setActionErr(null);
    try {
      const res = await api<Row>('/dockerhub/commands/pull', 'POST', {
        repository: img.repository,
        tag: img.tag,
      });
      const cmd = String(res.command || '');
      const copied = await copyTextReliable(cmd);
      setShowRawCmd(false);
      setBanner({
        kind: 'pull',
        copied,
        imageRef: String(res.image_ref || img.image_ref),
        command: cmd,
        title: copied ? '复制拉取命令成功！' : '已生成专属拉取命令（请点击右侧按钮手动复制）',
        detail: `已自动使用您的 AgentMesh 账号 ${res.username} 与专属随机 DockerHub 密码生成登录并拉取命令（${res.image_ref}），可直接粘贴到终端或发送给 Agent 执行。`,
      });
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  async function handleCopyPendingPush(img: Row) {
    const key = `push:${img.repository}:${img.tag}`;
    setBusyKey(key);
    setActionErr(null);
    try {
      const res = await api<Row>('/dockerhub/commands/push', 'POST', {
        repository: img.repository,
        tag: img.tag,
        source_image: img.source_image || '',
      });
      const cmd = String(res.command || '');
      const copied = await copyTextReliable(cmd);
      setShowRawCmd(false);
      setBanner({
        kind: 'push',
        copied,
        imageRef: String(res.image_ref || img.image_ref),
        command: cmd,
        title: copied ? '复制提交命令成功！' : '已生成专属提交命令（请手动复制）',
        detail: `已使用您的账号 ${res.username} 与专属随机 DockerHub 密码生成登录与推送命令（${res.image_ref}）${res.source_placeholder ? '；请将命令中的 <本地源镜像名:本地Tag> 替换为本机镜像名后执行' : ''}。推送完成后点击「刷新同步」将自动转为「已入库」。`,
      });
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  async function handleDeletePending(img: Row) {
    if (!img.id) return;
    setBusyKey(`del:${img.id}`);
    setActionErr(null);
    try {
      await api(`/dockerhub/images/${img.id}`, 'DELETE');
      await refreshBoard(false);
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  async function handleToggleVisibility(img: Row, nextIsOther: boolean, applyRepo = true) {
    const key = `vis:${img.repository}:${img.tag}`;
    setBusyKey(key);
    setActionErr(null);
    try {
      await api('/dockerhub/images/visibility', 'POST', {
        repository: img.repository,
        tag: img.tag,
        is_other: nextIsOther,
        apply_repo: applyRepo,
      });
      await refreshBoard(false);
      setBanner({
        kind: 'info',
        copied: true,
        title: nextIsOther
          ? `已将 ${img.repository} 归入「其他镜像」并从主列表隐藏`
          : `已将 ${img.repository} 移回推理框架主列表`,
        detail: nextIsOther
          ? '如需查看该镜像，可随时点击表格右下角「查看其他」。'
          : '该镜像现已在主列表正常展示。',
      });
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  async function handleSyncAllAccounts() {
    setBusyKey('sync-all');
    setActionErr(null);
    try {
      const res = await api<Row>('/dockerhub/accounts/sync', 'POST', {});
      await refreshBoard(false);
      setBanner({
        kind: 'info',
        copied: true,
        title: `全员 DockerHub 账号同步完成（已同步 ${res.synced}/${res.total}）`,
        detail: res.errors?.length
          ? `其中 ${res.errors.length} 个账号同步异常：${res.errors.map((x: Row) => `${x.member_id}(${x.error})`).join('；')}`
          : '所有活跃成员均已分配独立的随机密码 DockerHub 账号。',
      });
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  async function handleSyncMyAccount() {
    setBusyKey('sync-me');
    setActionErr(null);
    try {
      const res = await api<Row>('/dockerhub/accounts/me/sync', 'POST', {});
      await refreshBoard(false);
      setBanner({
        kind: 'info',
        copied: true,
        title: res.sync_state === 'synced' ? `我的 DockerHub 账号 (${res.username}) 同步成功` : `账号同步状态：${res.sync_state}`,
        detail: res.sync_error ? String(res.sync_error) : '现在可以直接点击任意镜像后的「拉取」或右上角「Docker 提交」自动使用您的专属账号密码。',
      });
    } catch (e) {
      setActionErr(e);
    } finally {
      setBusyKey('');
    }
  }

  return (
    <div className="dockerhub-board" data-testid="dockerhub-board">
      {/* Row 1: Hub Switch Tabs (Left) + Relocated History/Registry/Account/Sync Controls (Right) */}
      <div className="repo-hub-tabs-bar dh-top-strip" data-testid="repositories-hub-tabs">
        {tabsSlot && <div className="dh-top-tabs-left">{tabsSlot}</div>}
        <div className="row-actions dh-top-utility-bar" data-testid="dh-top-utility-bar">
          {multiVersionRepos.length > 0 && (
            <button
              type="button"
              className="button small"
              data-testid="dh-toggle-all-history"
              onClick={toggleAllHistory}
              title={`当前共 ${repoGroups.length} 个推理镜像组、${filteredPrimaryImages.length} 个版本；默认折叠历史版本`}
            >
              {allHistoryExpanded ? '收起全部历史' : `展开历史 (${historyHiddenCount})`}
            </button>
          )}
          <span className="tuning-pill mono" title="私有 DockerHub HTTPS 地址">
            🐳 {registryHost}
          </span>
          {myAcc && (
            <span
              className={`tuning-pill ${myAcc.sync_state === 'synced' ? 'overlay' : myAcc.sync_state === 'error' ? 'danger' : 'warn'}`}
              data-testid="dockerhub-my-account-pill"
              title={myAcc.sync_error || `专属私有仓库账号 ${myAcc.username}（密码已加密托管，点击拉取/提交自动带入）`}
            >
              账号：{myAcc.username} · {myAcc.sync_state === 'synced' ? '已就绪' : myAcc.sync_state === 'error' ? '同步失败' : '同步中'}
            </span>
          )}
          {myAcc && myAcc.sync_state !== 'synced' && (
            <button type="button" className="button small" disabled={Boolean(busyKey)} onClick={() => void handleSyncMyAccount()}>
              重试建号
            </button>
          )}
          <button
            type="button"
            className="button small"
            disabled={board.isFetching || Boolean(busyKey)}
            data-testid="dockerhub-refresh-btn"
            onClick={() => void refreshBoard(true)}
          >
            🔄 刷新同步
          </button>
          {isAdmin && (
            <button
              type="button"
              className="button small"
              disabled={Boolean(busyKey)}
              data-testid="dockerhub-sync-all-btn"
              onClick={() => void handleSyncAllAccounts()}
              title="批量核查并为全部活跃 AgentMesh 成员补齐私有 DockerHub 账号"
            >
              同步全员账号
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Search + Categorized Tag Filters (硬件生态 / 推理框架 / 模型 / 拓扑 / 标签) + Docker Submit CTA */}
      <div className="dh-toolbar" data-testid="dh-filter-toolbar">
        <form
          className="filters dh-filter-form"
          onSubmit={e => e.preventDefault()}
        >
          <label className="search dh-search-input">
            <Icon name="search" />
            <input
              aria-label="搜索镜像"
              placeholder="搜索镜像名、Tag、描述或标签"
              value={queryInput}
              onChange={e => setQueryInput(e.target.value)}
              maxLength={160}
            />
          </label>

          <select
            aria-label="硬件生态筛选"
            className={`dh-cat-select${hardwareFilter ? ' is-active' : ''}`}
            data-testid="dh-filter-hardware"
            value={hardwareFilter}
            onChange={e => setHardwareFilter(e.target.value)}
          >
            <option value="">硬件生态</option>
            {hardwareOptions.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.value}{opt.count > 0 ? ` (${opt.count})` : ''}
              </option>
            ))}
          </select>

          <select
            aria-label="推理框架筛选"
            className={`dh-cat-select${frameworkFilter ? ' is-active' : ''}`}
            data-testid="dh-filter-framework"
            value={frameworkFilter}
            onChange={e => setFrameworkFilter(e.target.value)}
          >
            <option value="">推理框架</option>
            {frameworkOptions.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.value}{opt.count > 0 ? ` (${opt.count})` : ''}
              </option>
            ))}
          </select>

          <select
            aria-label="模型筛选"
            className={`dh-cat-select dh-cat-select-model${modelFilter ? ' is-active' : ''}`}
            data-testid="dh-filter-model"
            value={modelFilter}
            onChange={e => setModelFilter(e.target.value)}
          >
            <option value="">模型</option>
            {modelOptions.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.value} ({opt.count})
              </option>
            ))}
          </select>

          <select
            aria-label="拓扑筛选"
            className={`dh-cat-select${topologyFilter ? ' is-active' : ''}`}
            data-testid="dh-filter-topology"
            value={topologyFilter}
            onChange={e => setTopologyFilter(e.target.value)}
          >
            <option value="">拓扑</option>
            {topologyOptions.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.value}{opt.count > 0 ? ` (${opt.count})` : ''}
              </option>
            ))}
          </select>

          {customTagOptions.length > 0 && (
            <select
              aria-label="自定义标签筛选"
              className={`dh-cat-select${tagFilter ? ' is-active' : ''}`}
              data-testid="dh-filter-tag"
              value={tagFilter}
              onChange={e => setTagFilter(e.target.value)}
            >
              <option value="">自定义标签</option>
              {customTagOptions.map(opt => (
                <option key={opt.text} value={opt.text}>
                  {opt.text} ({opt.count})
                </option>
              ))}
            </select>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              className="button small dh-filter-reset-btn"
              data-testid="dh-filter-reset"
              onClick={clearAllFilters}
            >
              清空筛选
            </button>
          )}
        </form>

        <div className="row-actions dh-toolbar-actions">
          {canWrite && (
            <button
              type="button"
              className="button primary"
              data-testid="dockerhub-submit-btn"
              onClick={() => {
                setActionErr(null);
                setSubmitOpen(true);
              }}
            >
              <Icon name="plus" /> Docker 提交
            </button>
          )}
        </div>
      </div>

      {/* Prominent Copy Success Banner */}
      {banner && (
        <div
          className={`dh-copy-banner ${banner.copied ? 'is-ok' : 'is-warn'}`}
          role="status"
          data-testid="dockerhub-copy-banner"
        >
          <div className="dh-copy-banner-main">
            <strong>{banner.copied ? '✅ ' : '⚠️ '}{banner.title}</strong>
            <div className="dh-copy-banner-desc">{banner.detail}</div>
            {banner.command && (
              <div className="dh-copy-cmd-preview">
                <code className="mono">{showRawCmd ? banner.command : maskPasswordInCmd(banner.command)}</code>
              </div>
            )}
          </div>
          <div className="row-actions" style={{ flexShrink: 0 }}>
            {banner.command && (
              <>
                <button
                  type="button"
                  className="button small primary"
                  data-testid="dockerhub-recopy-btn"
                  onClick={async () => {
                    const ok = await copyTextReliable(banner.command || '');
                    setBanner(prev => (prev ? { ...prev, copied: ok, title: ok ? '已再次复制到剪贴板！' : prev.title } : null));
                  }}
                >
                  再次复制
                </button>
                <button
                  type="button"
                  className="button small"
                  onClick={() => setShowRawCmd(v => !v)}
                >
                  {showRawCmd ? '隐藏密码' : '查看明文'}
                </button>
              </>
            )}
            <button type="button" className="button small" onClick={() => setBanner(null)} aria-label="关闭提示">
              关闭
            </button>
          </div>
        </div>
      )}

      {/* Registry Connectivity Warning if unreachable */}
      {data.registry_error && !board.isPending && (
        <div className="tuning-pill warn" style={{ padding: '7px 11px', borderRadius: 8, whiteSpace: 'normal' }}>
          ⚠️ 私有仓库实时目录探测异常：{String(data.registry_error)}（当前展示已登记列表，稍后可点击「刷新同步」重试）
        </div>
      )}

      {/* Collapsible Large Image Push Tips */}
      <details className="dh-tips-bar">
        <summary>💡 推送几十 GB 大镜像与客户端配置贴士（公网 HTTPS 免配 insecure-registries · 建议配置 NO_PROXY 与并发限制）</summary>
        <div className="dh-tips-body">
          <div>1. 本私有仓库 <code>{registryHost}</code> 已配置公网 Let&apos;s Encrypt 有效 HTTPS 证书，<b>无需</b>配置 <code>insecure-registries</code>。</div>
          <div>2. 若推送机配置了全局 <code>HTTP_PROXY</code> / <code>HTTPS_PROXY</code>，建议将 <code>{registryHost.split(':')[0]}</code> 加入 <code>NO_PROXY</code> 直连推送。</div>
          <div>3. 推送几十 GB 大镜像时，建议在 <code>/etc/docker/daemon.json</code> 设置 <code>&quot;max-concurrent-uploads&quot;: 2</code> 并重启 Docker，避免多条大层并发打满带宽断连重传。</div>
        </div>
      </details>

      <ErrorMessage error={board.error || actionErr} />

      <div className="reading-table dh-table-shell">
        <Panel>
          {board.isPending ? (
            <Loading />
          ) : repoGroups.length === 0 ? (
            <Empty
              title={hasActiveFilters ? '当前筛选条件下无匹配镜像' : '暂无推理框架镜像'}
              description={hasActiveFilters
                ? '可以点击「清空筛选」恢复全部推理框架镜像列表。'
                : '点击右上角「Docker 提交」登记镜像并一键复制登录推送命令，推送后刷新即自动入库。'}
            />
          ) : (
            <div className="table-scroll">
              <table className="table dh-image-table" aria-label="私有 DockerHub 镜像列表" data-testid="dockerhub-image-table">
                <colgroup>
                  <col className="dh-col-image" />
                  <col className="dh-col-env" />
                  <col className="dh-col-desc" />
                  <col className="dh-col-meta" />
                  <col className="dh-col-actions" />
                </colgroup>
                <thead>
                  <tr>
                    <th>镜像与版本</th>
                    <th>适配与环境配置</th>
                    <th>镜像描述与使用说明</th>
                    <th>提交与更新</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {repoGroups.map(group => {
                    const isHistoryOpen = Boolean(expandedRepos[group.key]) || (Boolean(searchNorm) && group.history.length > 0);
                    const renderImageRow = (img: Row, isHistory: boolean) => {
                      const rowKey = `${img.repository}:${img.tag}`;
                      const isPending = img.status === 'pending';
                      const canDelete = isPending && Boolean(img.id) && (isAdmin || img.created_by === me.member.id);
                      const descText = String(img.description || '').trim();
                      const usageText = String(img.usage_notes || '').trim();
                      const previewText = buildUniformDescPreview(descText, usageText);
                      const customTags = normalizeLabels(img.tags);
                      const metaFacts = [
                        img.size_bytes != null ? bytes(Number(img.size_bytes)) : null,
                        img.digest ? String(img.digest).replace(/^sha256:/, '').slice(0, 12) : null,
                        img.registry_created_at ? chineseDate(img.registry_created_at, true) : null,
                      ].filter(Boolean).join(' · ') || (isPending ? '等待终端或 Agent 执行推送命令' : '已同步自私有仓库');
                      const explicitTopology = String(img.topology || '').trim();
                      const customTagTextSet = new Set(customTags.map(t => t.text.toLowerCase()));
                      const showHwChip = Boolean(img.hardware_target && !customTagTextSet.has(String(img.hardware_target).trim().toLowerCase()));
                      const showTopoChip = Boolean(explicitTopology && !customTagTextSet.has(explicitTopology.toLowerCase()));
                      const hasAtomicChips = Boolean(
                        img.architecture || showHwChip || showTopoChip || img.task_ref || customTags.length > 0,
                      );
                      const hasEnvLines = Boolean(img.model_target || img.framework_stack || img.source_image);

                      return (
                        <tr
                          key={rowKey}
                          className={isHistory ? 'dh-history-row' : 'dh-latest-row'}
                          data-testid={`dh-row-${img.repository}-${img.tag}`}
                          data-dh-kind={isHistory ? 'history' : 'latest'}
                        >
                          <td className="dh-cell-image">
                            <div className={isHistory ? 'dh-image-head is-history' : 'dh-image-head'}>
                              {isHistory && <span className="dh-tree-glyph" aria-hidden="true">↳</span>}
                              <div className="dh-image-title" title={`完整镜像地址：${img.image_ref}`}>
                                {!isHistory ? (
                                  <>
                                    <strong className="dh-repo-name">{img.repository}</strong>
                                    <span className="dh-tag-colon">:</span>
                                    <span className="dh-tag-name">{img.tag}</span>
                                  </>
                                ) : (
                                  <span className="dh-tag-name is-history">{img.tag}</span>
                                )}
                              </div>
                            </div>
                            <div className={isHistory ? 'dh-image-badges is-history' : 'dh-image-badges'}>
                              <span
                                className={`dh-chip ${isPending ? 'is-warn' : 'is-ok'}`}
                                data-testid={`dh-status-${img.repository}-${img.tag}`}
                              >
                                {isPending ? '待提交' : '已入库'}
                              </span>
                                {!isHistory && group.history.length > 0 && (
                                <span className="dh-chip is-latest">最新</span>
                              )}
                              {img.auto_inherited && (
                                <span
                                  className="dh-chip is-inherited"
                                  data-testid={`dh-inherited-badge-${img.repository}-${img.tag}`}
                                  title={`由私有仓库直接推送同步，已自动继承自 ${String(img.inherited_from_tag || '上一版本')} 的描述、说明与标签；点击「编辑」主动修改保存后该标识消失`}
                                >
                                  自动继承
                                </span>
                              )}
                              {isHistory && (
                                <span className="dh-chip is-muted">历史版本</span>
                              )}
                              {!isHistory && group.history.length > 0 && (
                                <button
                                  type="button"
                                  className={`dh-history-toggle ${isHistoryOpen ? 'is-open' : ''}`}
                                  data-testid={`dh-history-toggle-${group.key}`}
                                  aria-expanded={isHistoryOpen}
                                  onClick={() => toggleRepoHistory(group.key)}
                                >
                                  {isHistoryOpen ? `▾ 收起历史 (${group.history.length})` : `▸ 历史版本 (${group.history.length})`}
                                </button>
                              )}
                            </div>
                            <div className={isHistory ? 'dh-image-meta is-history' : 'dh-image-meta'} title={String(img.image_ref || '')}>
                              {metaFacts}
                            </div>
                          </td>

                          <td className="dh-cell-env">
                            {hasAtomicChips && (
                              <div className="dh-chip-row">
                                {img.architecture && <span className="dh-chip is-neutral">{img.architecture}</span>}
                                {showHwChip && <span className="dh-chip is-accent">{img.hardware_target}</span>}
                                {showTopoChip && <span className="dh-chip is-topo">{explicitTopology}</span>}
                                {img.task_ref && <span className="dh-chip is-info">{img.task_ref}</span>}
                                {customTags.map(lbl => {
                                  const isSelected = tagFilter.toLowerCase() === lbl.text.toLowerCase();
                                  return (
                                    <button
                                      key={lbl.text}
                                      type="button"
                                      className={`dh-color-tag is-${lbl.color}${isSelected ? ' is-selected' : ''}`}
                                      data-testid={`dh-tag-pill-${img.repository}-${img.tag}-${lbl.text}`}
                                      title={isSelected ? '点击取消按此标签筛选' : `点击按标签「${lbl.text}」筛选`}
                                      onClick={() => setTagFilter(cur => (cur.toLowerCase() === lbl.text.toLowerCase() ? '' : lbl.text))}
                                    >
                                      {lbl.text}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {hasEnvLines && (
                              <div className="dh-env-lines">
                                {img.model_target && (
                                  <div className="dh-env-line" title={`适用模型：${img.model_target}`}>
                                    <span className="dh-env-k">模型</span>
                                    <span className="dh-env-v">{img.model_target}</span>
                                  </div>
                                )}
                                {img.framework_stack && (
                                  <div className="dh-env-line is-clamp2" title={`推理框架 / 依赖栈：${img.framework_stack}`}>
                                    <span className="dh-env-k">环境</span>
                                    <span className="dh-env-v">{img.framework_stack}</span>
                                  </div>
                                )}
                                {img.source_image && (
                                  <div className="dh-env-line" title={`源镜像：${img.source_image}`}>
                                    <span className="dh-env-k">源镜</span>
                                    <span className="dh-env-v">{img.source_image}</span>
                                  </div>
                                )}
                              </div>
                            )}
                            {!hasAtomicChips && !hasEnvLines && (
                              <span className="muted" style={{ fontSize: '.78rem' }}>未填写配置（点编辑补充）</span>
                            )}
                          </td>

                          <td className="dh-cell-desc">
                            {previewText ? (
                              <div className="dh-desc-cell-box">
                                <div
                                  className="dh-desc-clamp dh-desc-clickable"
                                  data-testid={`dh-desc-preview-${img.repository}-${img.tag}`}
                                  onClick={() => setViewing(img)}
                                  title="点击弹窗阅读完整 Markdown 说明"
                                >
                                  {previewText}
                                </div>
                                <div className="dh-desc-foot">
                                  <button
                                    type="button"
                                    className="dh-expand-link"
                                    data-testid={`dh-detail-${img.repository}-${img.tag}`}
                                    onClick={() => setViewing(img)}
                                  >
                                    查看详情
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="dh-desc-cell-box">
                                <div className="dh-desc-clamp is-empty">
                                  暂无镜像描述，点击「编辑」可补充规范说明
                                </div>
                              </div>
                            )}
                          </td>

                          <td className="dh-cell-meta">
                            {img.created_by_name ? (
                              <>
                                <div className="dh-meta-author">{img.created_by_name}</div>
                                {img.updated_at && <div className="dh-meta-time">{chineseDate(img.updated_at, true)}</div>}
                              </>
                            ) : img.auto_inherited ? (
                              <>
                                <div className="dh-meta-author" style={{ color: '#6b5e8a' }}>私有仓库同步</div>
                                <div
                                  className="dh-meta-time"
                                  title={`自动继承自 ${String(img.inherited_from_ref || img.inherited_from_tag || '上一版本')}${img.inherited_from_author ? `（原维护：${img.inherited_from_author}）` : ''}`}
                                >
                                  继承自 {String(img.inherited_from_tag || '上一版本')}
                                </div>
                              </>
                            ) : (
                              <span className="muted" style={{ fontSize: '.8rem' }}>私有仓库同步</span>
                            )}
                          </td>

                          <td className="dh-cell-actions">
                            <div className="row-actions">
                              <button
                                type="button"
                                className="button small primary"
                                disabled={Boolean(busyKey)}
                                data-testid={`dh-pull-${img.repository}-${img.tag}`}
                                onClick={() => void handlePull(img)}
                                title={`自动使用您的账号与专属随机密码复制 docker pull ${img.image_ref}`}
                              >
                                {busyKey === `pull:${rowKey}` ? '复制中…' : '拉取'}
                              </button>
                              {isPending && (
                                <button
                                  type="button"
                                  className="button small"
                                  disabled={Boolean(busyKey)}
                                  data-testid={`dh-copypush-${img.repository}-${img.tag}`}
                                  onClick={() => void handleCopyPendingPush(img)}
                                >
                                  复制提交命令
                                </button>
                              )}
                              {canWrite && (
                                <button
                                  type="button"
                                  className="button small"
                                  disabled={Boolean(busyKey)}
                                  data-testid={`dh-edit-${img.repository}-${img.tag}`}
                                  onClick={() => setEditing(img)}
                                >
                                  编辑
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  className="button small danger"
                                  disabled={Boolean(busyKey)}
                                  data-testid={`dh-del-${img.repository}-${img.tag}`}
                                  onClick={() => void handleDeletePending(img)}
                                >
                                  移除
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    };

                    return (
                      <Fragment key={group.key}>
                        {renderImageRow(group.latest, false)}
                        {isHistoryOpen && group.history.map(hImg => renderImageRow(hImg, true))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Subtle bottom footer with unobtrusive "查看其他" text link */}
          {!board.isPending && (
            <div className="dh-table-footer" data-testid="dh-table-footer">
              <span className="dh-footer-stat">
                推理镜像 · {repoGroups.length} 组 / {filteredPrimaryImages.length} 个版本
              </span>
              <button
                type="button"
                className="dh-other-link"
                data-testid="dh-view-other-btn"
                onClick={() => setOtherModalOpen(true)}
                title="查看已自动归类隐藏的软件/工具类镜像（如 codexweb 等）"
              >
                查看其他{otherRepoGroups.length > 0 ? ` (${otherRepoGroups.length})` : ''}
              </button>
            </div>
          )}
        </Panel>
      </div>

      {/* Modal 0: Other / Software Images Modal ("查看其他") */}
      {otherModalOpen && (
        <DockerOtherImagesModal
          groups={otherRepoGroups}
          totalCount={otherImages.length}
          canWrite={canWrite}
          busyKey={busyKey}
          escapeDisabled={Boolean(viewing || editing)}
          onClose={() => setOtherModalOpen(false)}
          onPull={img => void handlePull(img)}
          onView={img => setViewing(img)}
          onEdit={img => setEditing(img)}
          onRestoreToMain={img => void handleToggleVisibility(img, false, true)}
        />
      )}

      {/* Modal 1: Docker Submit Modal */}
      {submitOpen && (
        <DockerImageModal
          mode="submit"
          existingImages={allImages}
          registryHost={registryHost}
          defaultTemplate={defaultTemplate}
          defaultUsageTemplate={defaultUsageTemplate}
          onClose={() => setSubmitOpen(false)}
          onTagsMutated={() => void refreshBoard(false)}
          onSubmitted={async res => {
            const cmd = String(res.push_command || '');
            const copied = await copyTextReliable(cmd);
            setSubmitOpen(false);
            setShowRawCmd(false);
            setBanner({
              kind: 'push',
              copied,
              imageRef: String(res.image_ref || ''),
              command: cmd,
              title: copied
                ? `复制提交命令成功！已生成待提交镜像 ${res.image?.repository}:${res.image?.tag}`
                : `已登记待提交镜像 ${res.image?.repository}:${res.image?.tag}（请点击右侧复制命令）`,
              detail: `已自动使用您的 AgentMesh 账号 ${res.username} 与专属随机 DockerHub 密码生成登录并推送命令，直接粘贴到终端或发给 Agent 即可自动登录并推送${res.source_placeholder ? '（执行前请替换 <本地源镜像名:本地Tag> 为本机镜像名）' : ''}。推送完成后点击「刷新同步」即可自动转为「已入库」。`,
            });
            await refreshBoard(false);
          }}
        />
      )}

      {/* Modal 2: Spacious Markdown Image Detail Reader Modal */}
      {viewing && (
        <DockerDetailModal
          img={viewing}
          registryHost={registryHost}
          canWrite={canWrite}
          pullBusy={busyKey === `pull:${viewing.repository}:${viewing.tag}`}
          escapeDisabled={Boolean(editing)}
          onClose={() => setViewing(null)}
          onPull={() => void handlePull(viewing)}
          onEdit={() => setEditing(viewing)}
        />
      )}

      {/* Modal 3: Edit Image Configuration Modal */}
      {editing && (
        <DockerImageModal
          mode="edit"
          initial={editing}
          existingImages={allImages}
          registryHost={registryHost}
          defaultTemplate={defaultTemplate}
          defaultUsageTemplate={defaultUsageTemplate}
          onClose={() => setEditing(null)}
          onTagsMutated={() => void refreshBoard(false)}
          onSaved={async res => {
            const updated = res.image || res;
            const prevEditing = editing;
            setEditing(null);
            setViewing(cur => {
              if (!cur) return cur;
              const matchesCur = (cur.repository === prevEditing.repository && cur.tag === prevEditing.tag)
                || (cur.repository === updated.repository && cur.tag === updated.tag);
              return matchesCur ? { ...cur, ...updated } : cur;
            });
            setBanner({
              kind: 'info',
              copied: true,
              title: res.renamed
                ? `已同步重命名镜像：${res.old_ref} → ${updated.repository}:${updated.tag}`
                : `已保存镜像配置：${updated.repository}:${updated.tag}`,
              detail: res.registry_renamed
                ? '已零拷贝联动更新私有 DockerHub 服务器上的真实镜像名与 Tag（原旧 Tag 已移除，不影响共享同层摘要的其他版本），新地址立即可拉取。'
                : res.renamed
                  ? '已更新待提交镜像的登记名称与 Tag，可点击「复制提交命令」获取最新推送命令。'
                  : '镜像描述、标签与硬件/框架适配配置已更新并向团队成员可见。',
            });
            await refreshBoard(Boolean(res.renamed));
          }}
        />
      )}
    </div>
  );
}

function DockerOtherImagesModal({
  groups,
  totalCount,
  canWrite,
  busyKey,
  escapeDisabled = false,
  onClose,
  onPull,
  onView,
  onEdit,
  onRestoreToMain,
}: {
  groups: RepoVersionGroup[];
  totalCount: number;
  canWrite: boolean;
  busyKey: string;
  escapeDisabled?: boolean;
  onClose: () => void;
  onPull: (img: Row) => void;
  onView: (img: Row) => void;
  onEdit: (img: Row) => void;
  onRestoreToMain: (img: Row) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (escapeDisabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, escapeDisabled]);

  return (
    <div className="am-modal-backdrop dh-other-backdrop">
      <div
        className="am-compact-modal dh-other-modal"
        role="dialog"
        aria-modal="true"
        aria-label="其他镜像（软件与工具类）"
        data-testid="dockerhub-other-modal"
      >
        <div className="am-modal-head dh-detail-head">
          <div className="dh-detail-head-main">
            <div className="dh-detail-title-row">
              <strong className="dh-detail-title">其他镜像（软件 / 工具类）</strong>
              <span className="dh-chip is-muted">{groups.length} 组 · {totalCount} 个版本</span>
            </div>
            <div style={{ fontSize: 12, color: '#6f6690' }}>
              主列表默认仅展示推理框架镜像；此处展示扫描到的软件工具类或手工归入「其他」的镜像，可正常拉取、查看说明或一键移回主列表。
            </div>
          </div>
          <button
            type="button"
            className="button icon-button"
            aria-label="关闭其他镜像窗口"
            data-testid="dockerhub-other-close-btn"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="am-modal-body dh-other-body">
          {groups.length === 0 ? (
            <Empty
              title="暂无其他隐藏镜像"
              description="编辑任意镜像并勾选「归入其他镜像」，或推送软件工具类镜像（如 codexweb）后将自动收纳于此。"
            />
          ) : (
            <div className="table-scroll">
              <table className="table dh-other-table" aria-label="其他镜像列表" data-testid="dockerhub-other-table">
                <thead>
                  <tr>
                    <th style={{ width: '30%' }}>镜像与版本</th>
                    <th style={{ width: '24%' }}>架构与标签</th>
                    <th style={{ width: '24%' }}>说明</th>
                    <th style={{ width: '22%' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(group => {
                    const isOpen = Boolean(expanded[group.key]);
                    const renderOtherRow = (img: Row, isHistory: boolean) => {
                      const rowKey = `${img.repository}:${img.tag}`;
                      const previewText = buildUniformDescPreview(String(img.description || ''), String(img.usage_notes || ''));
                      const labels = normalizeLabels(img.tags);
                      const metaFacts = [
                        img.size_bytes != null ? bytes(Number(img.size_bytes)) : null,
                        img.digest ? String(img.digest).replace(/^sha256:/, '').slice(0, 12) : null,
                        img.registry_created_at ? chineseDate(img.registry_created_at, true) : null,
                      ].filter(Boolean).join(' · ') || '私有仓库同步';
                      return (
                        <tr
                          key={rowKey}
                          className={isHistory ? 'dh-history-row' : 'dh-latest-row'}
                          data-testid={`dh-other-row-${img.repository}-${img.tag}`}
                        >
                          <td className="dh-cell-image">
                            <div className={isHistory ? 'dh-image-head is-history' : 'dh-image-head'}>
                              {isHistory && <span className="dh-tree-glyph" aria-hidden="true">↳</span>}
                              <div className="dh-image-title" title={String(img.image_ref || '')}>
                                {!isHistory ? (
                                  <>
                                    <strong className="dh-repo-name">{img.repository}</strong>
                                    <span className="dh-tag-colon">:</span>
                                    <span className="dh-tag-name">{img.tag}</span>
                                  </>
                                ) : (
                                  <span className="dh-tag-name is-history">{img.tag}</span>
                                )}
                              </div>
                            </div>
                            <div className={isHistory ? 'dh-image-badges is-history' : 'dh-image-badges'}>
                              <span className={`dh-chip ${img.status === 'pending' ? 'is-warn' : 'is-ok'}`}>
                                {img.status === 'pending' ? '待提交' : '已入库'}
                              </span>
                              {img.auto_inherited && (
                                <span
                                  className="dh-chip is-inherited"
                                  data-testid={`dh-other-inherited-badge-${img.repository}-${img.tag}`}
                                  title={`自动继承自 ${String(img.inherited_from_tag || '上一版本')}，编辑保存后消失`}
                                >
                                  自动继承
                                </span>
                              )}
                              {!isHistory && group.history.length > 0 && (
                                <button
                                  type="button"
                                  className={`dh-history-toggle ${isOpen ? 'is-open' : ''}`}
                                  data-testid={`dh-other-history-toggle-${group.key}`}
                                  onClick={() => setExpanded(prev => ({ ...prev, [group.key]: !prev[group.key] }))}
                                >
                                  {isOpen ? `▾ 收起历史 (${group.history.length})` : `▸ 历史版本 (${group.history.length})`}
                                </button>
                              )}
                            </div>
                            <div className={isHistory ? 'dh-image-meta is-history' : 'dh-image-meta'}>{metaFacts}</div>
                          </td>
                          <td>
                            <div className="dh-chip-row">
                              {img.architecture && <span className="dh-chip is-neutral">{img.architecture}</span>}
                              {img.hardware_target && <span className="dh-chip is-accent">{img.hardware_target}</span>}
                              {labels.map(lbl => (
                                <span key={lbl.text} className={`dh-color-tag is-${lbl.color}`}>{lbl.text}</span>
                              ))}
                              {!img.architecture && !img.hardware_target && labels.length === 0 && (
                                <span className="muted" style={{ fontSize: '.78rem' }}>—</span>
                              )}
                            </div>
                          </td>
                          <td>
                            {previewText ? (
                              <div className="dh-desc-cell-box is-compact">
                                <div className="dh-desc-clamp is-2line dh-desc-clickable" onClick={() => onView(img)}>
                                  {previewText}
                                </div>
                                <div className="dh-desc-foot">
                                  <button type="button" className="dh-expand-link" onClick={() => onView(img)}>查看详情</button>
                                </div>
                              </div>
                            ) : (
                              <span className="muted" style={{ fontSize: '.78rem' }}>暂无描述</span>
                            )}
                          </td>
                          <td className="dh-cell-actions">
                            <div className="row-actions">
                              <button
                                type="button"
                                className="button small primary"
                                disabled={Boolean(busyKey)}
                                data-testid={`dh-other-pull-${img.repository}-${img.tag}`}
                                onClick={() => onPull(img)}
                              >
                                {busyKey === `pull:${rowKey}` ? '复制中…' : '拉取'}
                              </button>
                              {canWrite && (
                                <button
                                  type="button"
                                  className="button small"
                                  disabled={Boolean(busyKey)}
                                  data-testid={`dh-other-edit-${img.repository}-${img.tag}`}
                                  onClick={() => onEdit(img)}
                                >
                                  编辑
                                </button>
                              )}
                              {canWrite && !isHistory && (
                                <button
                                  type="button"
                                  className="button small"
                                  disabled={Boolean(busyKey)}
                                  data-testid={`dh-other-restore-${img.repository}`}
                                  onClick={() => onRestoreToMain(img)}
                                  title="将该仓库移回推理框架主列表展示"
                                >
                                  移回主表
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    };

                    return (
                      <Fragment key={group.key}>
                        {renderOtherRow(group.latest, false)}
                        {isOpen && group.history.map(h => renderOtherRow(h, true))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="am-modal-foot dh-detail-foot">
          <span className="dh-detail-char-stat muted">主列表聚焦推理框架镜像，工具软件类镜像收纳在此。</span>
          <button type="button" className="button" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}

type DetailTocItem = {
  id: string;
  text: string;
  level: number;
  depth: number;
  kind: 'section' | 'heading';
};

function DockerDetailModal({
  img,
  registryHost,
  canWrite,
  pullBusy,
  escapeDisabled = false,
  onClose,
  onPull,
  onEdit,
}: {
  img: Row;
  registryHost: string;
  canWrite: boolean;
  pullBusy: boolean;
  escapeDisabled?: boolean;
  onClose: () => void;
  onPull: () => void;
  onEdit: () => void;
}) {
  const [refCopied, setRefCopied] = useState(false);
  const [mdCopied, setMdCopied] = useState(false);
  const [tocItems, setTocItems] = useState<DetailTocItem[]>([]);
  const [activeTocId, setActiveTocId] = useState('');
  const [tocOpen, setTocOpen] = useState(false);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const tocAsideRef = useRef<HTMLElement | null>(null);
  const manualTocLockUntilRef = useRef<number>(0);
  const isPending = img.status === 'pending';
  const descText = String(img.description || '').trim();
  const usageText = String(img.usage_notes || '').trim();
  const customTags = normalizeLabels(img.tags);
  const imageRef = String(img.image_ref || `${registryHost}/${img.repository}:${img.tag}`);
  const fullMarkdown = useMemo(() => buildImageDetailMarkdown(img, registryHost), [img, registryHost]);
  const metaFacts = [
    img.size_bytes != null ? bytes(Number(img.size_bytes)) : null,
    img.digest ? String(img.digest).replace(/^sha256:/, '').slice(0, 12) : null,
    img.registry_created_at ? `推送 ${chineseDate(img.registry_created_at, true)}` : null,
    img.created_by_name ? `维护 ${img.created_by_name}` : null,
    img.updated_at ? `更新 ${chineseDate(img.updated_at, true)}` : null,
  ].filter(Boolean);

  // Extract rendered Markdown headings & section anchors directly from DOM so TOC always matches actual rendered structure (immune to # inside code fences)
  useLayoutEffect(() => {
    const container = bodyScrollRef.current;
    if (!container) {
      setTocItems([]);
      setActiveTocId('');
      return;
    }
    const rawItems: { el: HTMLElement; text: string; level: number; kind: 'section' | 'heading' }[] = [];
    const bothSections = Boolean(descText && usageText);

    const descSec = container.querySelector<HTMLElement>('[data-testid="dockerhub-detail-desc"]');
    if (descSec) {
      const descHeadings = Array.from(descSec.querySelectorAll<HTMLElement>('.dh-detail-doc h1, .dh-detail-doc h2, .dh-detail-doc h3, .dh-detail-doc h4'));
      if (bothSections && descHeadings.length === 0) {
        rawItems.push({ el: descSec, text: '镜像描述', level: 1, kind: 'section' });
      } else {
        if (bothSections) {
          rawItems.push({ el: descSec, text: '镜像描述', level: 1, kind: 'section' });
        }
        for (const h of descHeadings) {
          const text = String(h.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          const level = Number(h.tagName.slice(1)) || 2;
          rawItems.push({ el: h, text, level, kind: 'heading' });
        }
      }
    }

    const usageSec = container.querySelector<HTMLElement>('[data-testid="dockerhub-detail-usage"]');
    if (usageSec) {
      const labelEl = usageSec.querySelector<HTMLElement>('.dh-detail-section-label') || usageSec;
      rawItems.push({ el: labelEl, text: '启动命令 / 挂载与使用备注', level: 1, kind: 'section' });
      const usageHeadings = Array.from(usageSec.querySelectorAll<HTMLElement>('.dh-detail-doc h1, .dh-detail-doc h2, .dh-detail-doc h3, .dh-detail-doc h4'));
      for (const h of usageHeadings) {
        const text = String(h.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const level = Number(h.tagName.slice(1)) || 2;
        rawItems.push({ el: h, text, level, kind: 'heading' });
      }
    }

    // Only show TOC if there is at least 1 real heading (or both major sections exist)
    const hasHeading = rawItems.some(x => x.kind === 'heading');
    if (!hasHeading && !bothSections) {
      setTocItems([]);
      setActiveTocId('');
      return;
    }

    const headingLevels = rawItems.filter(x => x.kind === 'heading').map(x => x.level);
    const minHeadingLevel = headingLevels.length ? Math.min(...headingLevels) : 2;
    const hasSectionHeaders = rawItems.some(x => x.kind === 'section');

    const built: DetailTocItem[] = rawItems.map((item, idx) => {
      const id = `dh-toc-anchor-${idx}`;
      item.el.setAttribute('data-dh-toc-id', id);
      const depth = item.kind === 'section'
        ? 0
        : Math.min(3, Math.max(0, item.level - minHeadingLevel) + (hasSectionHeaders ? 1 : 0));
      return { id, text: item.text, level: item.level, depth, kind: item.kind };
    });

    setTocItems(built);
    setActiveTocId(built[0]?.id || '');
    setTocOpen(false);
    container.scrollTop = 0;
  }, [descText, usageText, img.repository, img.tag]);

  // Scroll-spy: highlight the heading currently in view as the user scrolls the document
  useEffect(() => {
    const container = bodyScrollRef.current;
    if (!container || tocItems.length === 0) return;
    let rafId = 0;
    const updateActive = () => {
      rafId = 0;
      if (Date.now() < manualTocLockUntilRef.current) return;
      const nearBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 6;
      if (nearBottom) {
        const lastId = tocItems[tocItems.length - 1].id;
        setActiveTocId(prev => (prev === lastId ? prev : lastId));
        return;
      }
      const cRect = container.getBoundingClientRect();
      const threshold = cRect.top + 88;
      let currentId = tocItems[0].id;
      for (const item of tocItems) {
        const el = container.querySelector<HTMLElement>(`[data-dh-toc-id="${item.id}"]`);
        if (!el) continue;
        const top = el.getBoundingClientRect().top;
        if (top <= threshold) {
          currentId = item.id;
        } else {
          break;
        }
      }
      setActiveTocId(prev => (prev === currentId ? prev : currentId));
    };
    const onScroll = () => {
      if (!rafId) rafId = window.requestAnimationFrame(updateActive);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [tocItems]);

  // Keep active TOC entry visible inside the sidebar if the TOC itself scrolls
  useEffect(() => {
    if (!tocOpen || !activeTocId || !tocAsideRef.current) return;
    const activeBtn = tocAsideRef.current.querySelector<HTMLElement>(`[data-toc-target="${activeTocId}"]`);
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ block: 'nearest' });
    }
  }, [activeTocId, tocOpen]);

  function scrollToTocItem(id: string) {
    const container = bodyScrollRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`[data-dh-toc-id="${id}"]`);
    if (!target) return;
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const targetTop = container.scrollTop + (tRect.top - cRect.top) - 14;
    manualTocLockUntilRef.current = Date.now() + 800;
    setActiveTocId(id);
    if (typeof window !== 'undefined' && window.innerWidth <= 860) {
      setTocOpen(false);
    }
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  }

  useEffect(() => {
    if (escapeDisabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, escapeDisabled]);

  async function handleCopyRef() {
    const ok = await copyTextReliable(imageRef);
    if (ok) {
      setRefCopied(true);
      window.setTimeout(() => setRefCopied(false), 1800);
    }
  }

  async function handleCopyMarkdown() {
    const ok = await copyTextReliable(fullMarkdown);
    if (ok) {
      setMdCopied(true);
      window.setTimeout(() => setMdCopied(false), 2000);
    }
  }

  const hasToc = tocItems.length > 0;
  const isTocVisible = hasToc && tocOpen;

  return (
    <div className="am-modal-backdrop dh-detail-backdrop">
      <div
        className={`am-compact-modal dh-detail-modal${isTocVisible ? ' is-toc-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={`镜像详情 ${img.repository}:${img.tag}`}
        data-testid="dockerhub-detail-modal"
      >
        <div className="am-modal-head dh-detail-head">
          <div className="dh-detail-head-main">
            <div className="dh-detail-title-row">
              <strong className="dh-detail-title">
                <span>{img.repository}</span>
                <span className="dh-tag-colon">:</span>
                <span className="dh-detail-tag">{img.tag}</span>
              </strong>
              <span className={`dh-chip ${isPending ? 'is-warn' : 'is-ok'}`}>
                {isPending ? '待提交' : '已入库'}
              </span>
              {img.auto_inherited && (
                <span
                  className="dh-chip is-inherited"
                  data-testid="dh-detail-inherited-badge"
                  title={`自动继承自 ${String(img.inherited_from_tag || '上一版本')}，编辑保存后消失`}
                >
                  自动继承
                </span>
              )}
              {img.architecture && <span className="dh-chip is-neutral">{img.architecture}</span>}
              {img.hardware_target && !customTags.some(t => t.text.toLowerCase() === String(img.hardware_target).trim().toLowerCase()) && (
                <span className="dh-chip is-accent">{img.hardware_target}</span>
              )}
              {img.topology && !customTags.some(t => t.text.toLowerCase() === String(img.topology).trim().toLowerCase()) && (
                <span className="dh-chip is-topo">{img.topology}</span>
              )}
              {img.task_ref && <span className="dh-chip is-info">{img.task_ref}</span>}
              {customTags.map(lbl => (
                <span key={lbl.text} className={`dh-color-tag is-${lbl.color}`}>{lbl.text}</span>
              ))}
            </div>
            <div className="dh-detail-ref-row">
              <code className="dh-detail-ref-code" title={imageRef}>{imageRef}</code>
              <button
                type="button"
                className="dh-detail-copy-ref"
                onClick={() => void handleCopyRef()}
              >
                {refCopied ? '已复制地址' : '复制地址'}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="button icon-button"
            aria-label="关闭详情窗口"
            data-testid="dockerhub-detail-close-btn"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>

        {(img.model_target || img.framework_stack || img.source_image || metaFacts.length > 0) && (
          <div className="dh-detail-meta-strip">
            {img.model_target && (
              <div className="dh-detail-meta-item">
                <span className="dh-detail-meta-k">适用模型</span>
                <span className="dh-detail-meta-v">{img.model_target}</span>
              </div>
            )}
            {img.framework_stack && (
              <div className="dh-detail-meta-item">
                <span className="dh-detail-meta-k">框架 / 依赖</span>
                <span className="dh-detail-meta-v">{img.framework_stack}</span>
              </div>
            )}
            {img.source_image && (
              <div className="dh-detail-meta-item">
                <span className="dh-detail-meta-k">源镜像</span>
                <span className="dh-detail-meta-v mono">{img.source_image}</span>
              </div>
            )}
            {metaFacts.length > 0 && (
              <div className="dh-detail-meta-facts">{metaFacts.join(' · ')}</div>
            )}
          </div>
        )}

        {img.auto_inherited && (
          <div className="dh-inherited-notice" data-testid="dh-detail-inherited-notice">
            <span>
              当前镜像说明、环境配置与标签<strong>自动继承</strong>自上一版本 <code>{String(img.inherited_from_tag || '')}</code>
              {img.inherited_from_author ? `（原维护：${String(img.inherited_from_author)}）` : ''}；点击下方「编辑」核对或修改保存后，将转为本版本独立说明并移除此标识。
            </span>
          </div>
        )}

        <div className="dh-detail-action-bar" data-testid="dockerhub-detail-action-bar">
          <div className="dh-detail-action-left">
            {hasToc && (
              <button
                type="button"
                className={`dh-detail-toc-toggle-btn${tocOpen ? ' is-open' : ''}`}
                data-testid="dh-detail-toc-toggle-btn"
                aria-expanded={tocOpen}
                onClick={() => setTocOpen(v => !v)}
                title={tocOpen ? '收起左侧目录导航，扩大阅读区域' : '展开 Markdown 目录导航，点击章节快速跳转'}
              >
                {tocOpen ? '✕ 收起目录' : `📑 目录导航 (${tocItems.length})`}
              </button>
            )}
          </div>
          <button
            type="button"
            className={`dh-detail-copy-md-btn${mdCopied ? ' is-copied' : ''}`}
            data-testid="dockerhub-detail-copy-md-btn"
            onClick={() => void handleCopyMarkdown()}
            title="一键复制完整镜像说明为 Markdown 源码（含镜像名、地址、模型、框架依赖、标签、正文描述及使用备注）"
          >
            {mdCopied ? '✓ 已复制 Markdown' : '📋 复制'}
          </button>
        </div>

        <div className={`dh-detail-workspace${isTocVisible ? ' is-toc-open' : ''}`}>
          {isTocVisible && (
            <>
              <button
                type="button"
                className="dh-detail-toc-scrim"
                aria-label="收起目录导航"
                data-testid="dh-detail-toc-scrim"
                onClick={() => setTocOpen(false)}
              />
              <aside
                ref={tocAsideRef}
                className="dh-detail-toc"
                aria-label="文档目录导航"
                data-testid="dockerhub-detail-toc"
              >
                <div className="dh-detail-toc-head">
                  <div className="dh-detail-toc-head-left">
                    <span className="dh-detail-toc-title">目录导航</span>
                    <span className="dh-detail-toc-count">{tocItems.length}</span>
                  </div>
                  <button
                    type="button"
                    className="dh-detail-toc-close"
                    aria-label="收起目录"
                    data-testid="dh-detail-toc-close-btn"
                    onClick={() => setTocOpen(false)}
                  >
                    ✕
                  </button>
                </div>
                <nav className="dh-detail-toc-list">
                  {tocItems.map((item, idx) => (
                    <button
                      key={item.id}
                      type="button"
                      data-toc-target={item.id}
                      data-testid={`dh-toc-item-${idx}`}
                      className={`dh-detail-toc-item is-depth-${item.depth}${item.kind === 'section' ? ' is-section' : ''}${activeTocId === item.id ? ' is-active' : ''}`}
                      title={item.text}
                      onClick={() => scrollToTocItem(item.id)}
                    >
                      <span className="dh-detail-toc-text">{item.text}</span>
                    </button>
                  ))}
                </nav>
              </aside>
            </>
          )}

          <div
            ref={bodyScrollRef}
            className="am-modal-body dh-detail-body"
            data-testid="dockerhub-detail-body"
          >
            {descText ? (
              <section className="dh-detail-section" data-testid="dockerhub-detail-desc">
                <div className="dh-detail-doc tuning-md">
                  <MarkdownDocument source={descText} />
                </div>
              </section>
            ) : null}

            {usageText ? (
              <section
                className={`dh-detail-section dh-detail-usage${descText ? ' has-sep' : ''}`}
                data-testid="dockerhub-detail-usage"
              >
                <div className="dh-detail-section-label">启动命令 / 挂载与使用备注</div>
                <div className="dh-detail-doc tuning-md">
                  <MarkdownDocument source={usageText} />
                </div>
              </section>
            ) : null}

            {!descText && !usageText && (
              <div className="tuning-summary-box muted">
                暂无镜像描述与使用备注，点击下方「编辑」即可补充不限字数的 Markdown 说明文档。
              </div>
            )}
          </div>
        </div>

        <div className="am-modal-foot dh-detail-foot">
          <span className="dh-detail-char-stat muted">
            {descText ? `描述 ${descText.length.toLocaleString()} 字` : '无描述'}
            {usageText ? ` · 备注 ${usageText.length.toLocaleString()} 字` : ''}
          </span>
          <div className="row-actions">
            <button
              type="button"
              className="button primary"
              disabled={pullBusy}
              data-testid="dockerhub-detail-pull-btn"
              onClick={onPull}
            >
              {pullBusy ? '复制中…' : '拉取镜像'}
            </button>
            {canWrite && (
              <button
                type="button"
                className="button"
                data-testid="dockerhub-detail-edit-btn"
                onClick={onEdit}
              >
                编辑
              </button>
            )}
            <button type="button" className="button" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DockerImageModal({
  mode,
  initial,
  existingImages = [],
  registryHost,
  defaultTemplate,
  defaultUsageTemplate,
  onClose,
  onTagsMutated,
  onSubmitted,
  onSaved,
}: {
  mode: 'submit' | 'edit';
  initial?: Row;
  existingImages?: Row[];
  registryHost: string;
  defaultTemplate: string;
  defaultUsageTemplate: string;
  onClose: () => void;
  onTagsMutated?: () => void;
  onSubmitted?: (res: Row) => Promise<void>;
  onSaved?: (img: Row) => Promise<void>;
}) {
  const isEdit = mode === 'edit';
  const origRepo = String(initial?.repository || '');
  const origTag = String(initial?.tag || '');
  const [expectedVersion, setExpectedVersion] = useState<number | null>(() => (
    isEdit && initial?.version != null ? Number(initial.version) : null
  ));
  const [repository, setRepository] = useState(origRepo);
  const [tag, setTag] = useState(origTag);
  const isRenaming = isEdit && (repository.trim().toLowerCase() !== origRepo.toLowerCase() || tag.trim() !== origTag);
  const [sourceImage, setSourceImage] = useState(String(initial?.source_image || ''));
  const [architecture, setArchitecture] = useState(String(initial?.architecture || 'arm64'));
  const [hardwareTarget, setHardwareTarget] = useState(String(initial?.hardware_target || (isEdit ? '' : 'Ascend 910C')));
  const [frameworkStack, setFrameworkStack] = useState(String(initial?.framework_stack || ''));
  const [modelTarget, setModelTarget] = useState(String(initial?.model_target || ''));
  const [topology, setTopology] = useState(String(initial?.topology || ''));
  const [taskRef, setTaskRef] = useState(String(initial?.task_ref || ''));
  const [tags, setTags] = useState<DockerLabel[]>(() => normalizeLabels(initial?.tags));
  const [newTagText, setNewTagText] = useState('');
  const [newTagColor, setNewTagColor] = useState<DockerLabelColor>('purple');
  const [newTagCategory, setNewTagCategory] = useState<DockerLabelCategory>('custom');
  const [editingTag, setEditingTag] = useState<null | { scope: 'local' | 'global'; origText: string }>(null);
  const [syncGlobalOnLocalEdit, setSyncGlobalOnLocalEdit] = useState(false);
  const [managePresets, setManagePresets] = useState(false);
  const [tagOpBusy, setTagOpBusy] = useState(false);
  const [tagOpFeedback, setTagOpFeedback] = useState('');
  const tagTextInputRef = useRef<HTMLInputElement | null>(null);
  const [isOther, setIsOther] = useState<boolean>(() => Boolean(initial?.is_other));
  const [isOtherTouched, setIsOtherTouched] = useState<boolean>(isEdit);
  const [description, setDescription] = useState(String(initial?.description || '').trim());
  const [usageNotes, setUsageNotes] = useState(String(initial?.usage_notes || ''));
  const [tplCopied, setTplCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const descSpecPlaceholder = defaultTemplate || FALLBACK_DESCRIPTION_SPEC_TEMPLATE;
  const usageSpecPlaceholder = defaultUsageTemplate || FALLBACK_USAGE_NOTES_SPEC_TEMPLATE;

  async function handleCopyDualTemplate() {
    const ok = await copyTextReliable(buildDualSpecTemplateForAgent(descSpecPlaceholder, usageSpecPlaceholder));
    if (ok) {
      setTplCopied(true);
      window.setTimeout(() => setTplCopied(false), 2000);
    }
  }

  const [inheritMenu, setInheritMenu] = useState<null | 'repo' | 'tag'>(null);
  const [tagMenuShowAll, setTagMenuShowAll] = useState(false);
  const [inheritedFrom, setInheritedFrom] = useState<null | { ref: string; nextTag: string; tagNames: string[] }>(null);
  const repoPickerRef = useRef<HTMLDivElement | null>(null);
  const tagPickerRef = useRef<HTMLDivElement | null>(null);

  const hardwareSuggestions = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const img of existingImages) {
      for (const h of extractImageHardwares(img)) {
        const k = h.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(h);
      }
    }
    return out;
  }, [existingImages]);

  const topologySuggestions = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const img of existingImages) {
      for (const t of extractImageTopologies(img)) {
        const k = t.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(t);
      }
    }
    return out;
  }, [existingImages]);

  const tagUsageCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const img of existingImages) {
      const seen = new Set<string>();
      for (const lbl of normalizeLabels(img.tags)) {
        const k = lbl.text.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        map.set(k, (map.get(k) || 0) + 1);
      }
    }
    return map;
  }, [existingImages]);

  const quickPresetLabels = useMemo(() => {
    const out: (DockerLabel & { usageCount: number; isBuiltin: boolean })[] = [];
    const seen = new Set<string>();
    const builtinKeys = new Set(PRESET_COLOR_LABELS.map(p => p.text.toLowerCase()));
    const add = (lbl: DockerLabel) => {
      const k = lbl.text.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push({
        ...lbl,
        usageCount: tagUsageCounts.get(k) || 0,
        isBuiltin: builtinKeys.has(k),
      });
    };
    // Prioritize labels already used across team images, then append compact starter presets
    for (const img of existingImages) {
      for (const lbl of normalizeLabels(img.tags)) add(lbl);
    }
    for (const p of PRESET_COLOR_LABELS) add(p);
    return out.slice(0, 24);
  }, [existingImages, tagUsageCounts]);

  function startEditTag(lbl: DockerLabel, scope: 'local' | 'global') {
    setEditingTag({ scope, origText: lbl.text });
    setNewTagText(lbl.text);
    setNewTagColor(lbl.color);
    setNewTagCategory(lbl.category);
    const globalCnt = tagUsageCounts.get(lbl.text.toLowerCase()) || 0;
    setSyncGlobalOnLocalEdit(scope === 'global' || globalCnt > 0);
    setTagOpFeedback('');
    setErr(null);
    window.setTimeout(() => {
      tagTextInputRef.current?.focus();
      tagTextInputRef.current?.select();
    }, 0);
  }

  function cancelEditTag() {
    setEditingTag(null);
    setSyncGlobalOnLocalEdit(false);
    setNewTagText('');
  }

  async function commitTagAction() {
    const clean = newTagText.trim().slice(0, 48);
    if (!clean) return;
    if (!editingTag) {
      addCustomTag(clean, newTagColor, newTagCategory);
      return;
    }
    const origLower = editingTag.origText.toLowerCase();
    const shouldSyncGlobal = editingTag.scope === 'global' || syncGlobalOnLocalEdit;
    const globalCnt = tagUsageCounts.get(origLower) || 0;

    if (shouldSyncGlobal && globalCnt > 0) {
      setTagOpBusy(true);
      setErr(null);
      try {
        const res = await api<Row>('/dockerhub/tags/rename', 'POST', {
          old_text: editingTag.origText,
          new_text: clean,
          color: newTagColor,
          category: newTagCategory,
        });
        // T17: Synchronize current image's optimistic-lock expectedVersion after our own global tag mutation so saving this modal never hits self-conflict 409!
        if (isEdit && Array.isArray(res.updated_images)) {
          const hit = res.updated_images.find((u: Row) => (
            (initial?.id && String(u.id) === String(initial.id))
            || (String(u.repository || '').toLowerCase() === origRepo.toLowerCase() && String(u.tag || '') === origTag)
          ));
          if (hit && hit.version != null) {
            setExpectedVersion(Number(hit.version));
          }
        }
        setTags(prev => normalizeLabels(prev.map(t => (
          t.text.toLowerCase() === origLower
            ? { text: clean, color: newTagColor, category: newTagCategory }
            : t
        ))));
        setTagOpFeedback(`已全局修改标签「${editingTag.origText}」→「${clean}」（同步更新 ${Number(res.updated_count || 0)} 个镜像，常用快选已刷新）`);
        cancelEditTag();
        onTagsMutated?.();
      } catch (e2) {
        setErr(e2);
      } finally {
        setTagOpBusy(false);
      }
      return;
    }

    // Local-only edit for current image
    setTags(prev => normalizeLabels(prev.map(t => (
      t.text.toLowerCase() === origLower
        ? { text: clean, color: newTagColor, category: newTagCategory }
        : t
    ))));
    setTagOpFeedback(`已更新本镜像标签「${editingTag.origText}」→「${clean}」（点击底部保存生效）`);
    cancelEditTag();
  }

  async function handleGlobalDeleteTag(tagText: string) {
    setTagOpBusy(true);
    setErr(null);
    try {
      const res = await api<Row>('/dockerhub/tags/delete', 'POST', { text: tagText });
      if (isEdit && Array.isArray(res.updated_images)) {
        const hit = res.updated_images.find((u: Row) => (
          (initial?.id && String(u.id) === String(initial.id))
          || (String(u.repository || '').toLowerCase() === origRepo.toLowerCase() && String(u.tag || '') === origTag)
        ));
        if (hit && hit.version != null) {
          setExpectedVersion(Number(hit.version));
        }
      }
      const targetLower = tagText.toLowerCase();
      setTags(prev => prev.filter(t => t.text.toLowerCase() !== targetLower));
      if (editingTag && editingTag.origText.toLowerCase() === targetLower) {
        cancelEditTag();
      }
      setTagOpFeedback(`已从全库 ${Number(res.updated_count || 0)} 个镜像与常用快选中移除标签「${tagText}」`);
      onTagsMutated?.();
    } catch (e2) {
      setErr(e2);
    } finally {
      setTagOpBusy(false);
    }
  }

  function addCustomTag(textRaw = newTagText, color: DockerLabelColor = newTagColor, category: DockerLabelCategory = newTagCategory) {
    const clean = textRaw.trim().slice(0, 48);
    if (!clean) return;
    setTags(prev => {
      if (prev.some(t => t.text.toLowerCase() === clean.toLowerCase())) {
        return prev.map(t => (t.text.toLowerCase() === clean.toLowerCase() ? { text: clean, color, category } : t));
      }
      if (prev.length >= 24) return prev;
      return [...prev, { text: clean, color, category }];
    });
    if (textRaw === newTagText) setNewTagText('');
  }

  function removeCustomTag(text: string) {
    setTags(prev => prev.filter(t => t.text.toLowerCase() !== text.toLowerCase()));
    if (editingTag && editingTag.origText.toLowerCase() === text.toLowerCase()) {
      cancelEditTag();
    }
  }

  function togglePresetTag(preset: DockerLabel) {
    const clean: DockerLabel = { text: preset.text, color: preset.color, category: preset.category };
    setTags(prev => {
      if (prev.some(t => t.text.toLowerCase() === clean.text.toLowerCase())) {
        return prev.filter(t => t.text.toLowerCase() !== clean.text.toLowerCase());
      }
      if (prev.length >= 24) return prev;
      return [...prev, clean];
    });
  }

  const sortedExistingImages = useMemo(
    () => [...existingImages].sort(compareDockerImageVersions),
    [existingImages],
  );

  const tagsByRepo = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const img of sortedExistingImages) {
      const r = String(img.repository || '').trim().toLowerCase();
      const t = String(img.tag || '').trim();
      if (!r || !t) continue;
      const list = m.get(r);
      if (list) list.push(t);
      else m.set(r, [t]);
    }
    return m;
  }, [sortedExistingImages]);

  const repoInheritOptions = useMemo(() => {
    const byRepo = new Map<string, Row[]>();
    for (const img of sortedExistingImages) {
      const r = String(img.repository || '').trim();
      if (!r) continue;
      const arr = byRepo.get(r);
      if (arr) arr.push(img);
      else byRepo.set(r, [img]);
    }
    const out: { repository: string; latest: Row; count: number; nextTag: string }[] = [];
    for (const [repoName, items] of byRepo.entries()) {
      const sorted = [...items].sort(compareDockerImageVersions);
      const nonAlias = sorted.filter(x => !PURE_ALIAS_TAG_RE.test(String(x.tag || '').trim()));
      const bestBase = nonAlias.find(x => normalizeLabels(x.tags ?? x.tags_json).length > 0 || String(x.description || '').trim())
        || nonAlias[0]
        || sorted[0];
      const existingTags = sorted.map(x => String(x.tag || '').trim()).filter(Boolean);
      out.push({
        repository: repoName,
        latest: bestBase,
        count: sorted.length,
        nextTag: buildInheritedNextTag(String(bestBase?.tag || ''), existingTags),
      });
    }
    out.sort((a, b) => compareDockerImageVersions(a.latest, b.latest));
    return out;
  }, [sortedExistingImages]);

  const currentRepoNorm = repository.trim().toLowerCase();
  const repoMatchedImages = useMemo(
    () => currentRepoNorm
      ? sortedExistingImages.filter(img => String(img.repository || '').trim().toLowerCase() === currentRepoNorm)
      : [],
    [sortedExistingImages, currentRepoNorm],
  );

  const tagInheritOptions = useMemo(() => {
    const srcList = (!tagMenuShowAll && repoMatchedImages.length > 0) ? repoMatchedImages : sortedExistingImages;
    return srcList.map(img => {
      const r = String(img.repository || '').trim();
      const t = String(img.tag || '').trim();
      const repoTags = tagsByRepo.get(r.toLowerCase()) || [t];
      return {
        img,
        repository: r,
        tag: t,
        nextTag: buildInheritedNextTag(t, repoTags),
      };
    });
  }, [tagMenuShowAll, repoMatchedImages, sortedExistingImages, tagsByRepo]);

  function applyInheritedImage(srcImg: Row, overrideNextTag?: string) {
    const nextRepo = String(srcImg.repository || '').trim();
    const srcTag = String(srcImg.tag || '').trim();
    const repoTags = tagsByRepo.get(nextRepo.toLowerCase()) || (srcTag ? [srcTag] : []);
    const nextTag = overrideNextTag || buildInheritedNextTag(srcTag, repoTags);
    setRepository(nextRepo);
    setTag(nextTag);
    setSourceImage(String(srcImg.source_image || ''));
    setTaskRef(String(srcImg.task_ref || ''));
    if (String(srcImg.architecture || '').trim()) {
      setArchitecture(String(srcImg.architecture || '').trim());
    }
    if (String(srcImg.hardware_target || '').trim()) {
      setHardwareTarget(String(srcImg.hardware_target || '').trim());
    }
    setFrameworkStack(String(srcImg.framework_stack || ''));
    setModelTarget(String(srcImg.model_target || ''));
    setTopology(String(srcImg.topology || ''));

    // Inherit custom color labels directly from chosen version; if empty, inherit from latest tagged version in the same series
    let inheritedLabels = normalizeLabels(srcImg.tags ?? srcImg.tags_json);
    if (inheritedLabels.length === 0) {
      const targetSeries = extractTagSeriesVariant(nextRepo, srcTag);
      const siblingWithTags = sortedExistingImages.find(cand => {
        if (String(cand.repository || '').trim().toLowerCase() !== nextRepo.toLowerCase()) return false;
        if (extractTagSeriesVariant(nextRepo, String(cand.tag || '')) !== targetSeries) return false;
        return normalizeLabels(cand.tags ?? cand.tags_json).length > 0;
      });
      if (siblingWithTags) {
        inheritedLabels = normalizeLabels(siblingWithTags.tags ?? siblingWithTags.tags_json);
      }
    }
    setTags(inheritedLabels);
    setNewTagText('');
    setIsOther(Boolean(srcImg.is_other));
    setIsOtherTouched(true);
    const inheritedDesc = String(srcImg.description || '').trim();
    if (inheritedDesc) {
      setDescription(inheritedDesc);
    }
    setUsageNotes(String(srcImg.usage_notes || ''));
    setInheritedFrom({
      ref: `${nextRepo}:${srcTag}`,
      nextTag,
      tagNames: inheritedLabels.map(t => t.text),
    });
    setInheritMenu(null);
    setErr(null);
  }

  function resetToBlankTemplate() {
    setRepository('');
    setTag('');
    setSourceImage('');
    setTaskRef('');
    setArchitecture('arm64');
    setHardwareTarget('Ascend 910C');
    setFrameworkStack('');
    setModelTarget('');
    setTopology('');
    setTags([]);
    setIsOther(false);
    setIsOtherTouched(false);
    setDescription('');
    setUsageNotes('');
    setInheritedFrom(null);
    setInheritMenu(null);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (inheritMenu) {
        e.stopPropagation();
        setInheritMenu(null);
        return;
      }
      if (editingTag) {
        e.stopPropagation();
        cancelEditTag();
        return;
      }
      if (!busy && !tagOpBusy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, tagOpBusy, onClose, inheritMenu, editingTag]);

  useEffect(() => {
    if (!inheritMenu) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (inheritMenu === 'repo' && repoPickerRef.current?.contains(target)) return;
      if (inheritMenu === 'tag' && tagPickerRef.current?.contains(target)) return;
      setInheritMenu(null);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [inheritMenu]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      // Auto-commit any pending text typed into the label input & strip any UI-only fields before sending to API
      const pendingTagText = !editingTag ? newTagText.trim().slice(0, 48) : '';
      const finalTags = normalizeLabels(
        pendingTagText
          ? [...tags, { text: pendingTagText, color: newTagColor, category: newTagCategory }]
          : tags,
      );
      const payload = {
        repository: repository.trim(),
        tag: tag.trim(),
        source_image: sourceImage.trim(),
        architecture: architecture.trim(),
        hardware_target: hardwareTarget.trim(),
        framework_stack: frameworkStack.trim(),
        model_target: modelTarget.trim(),
        topology: topology.trim(),
        task_ref: taskRef.trim(),
        description: description.trim(),
        usage_notes: usageNotes.trim(),
        tags: finalTags,
        is_other: isOther,
        ...(isEdit ? { original_repository: origRepo, original_tag: origTag } : {}),
        ...(isEdit && expectedVersion != null ? { expected_version: Number(expectedVersion) } : {}),
      };
      if (isEdit) {
        const res = await api<Row>('/dockerhub/images/config', 'POST', payload);
        await onSaved?.(res);
      } else {
        const res = await api<Row>('/dockerhub/images/submit', 'POST', payload);
        await onSubmitted?.(res);
      }
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  }

  const targetPreview = repository.trim() && tag.trim()
    ? `${registryHost}/${repository.trim().toLowerCase()}:${tag.trim()}`
    : `${registryHost}/<镜像名>:<Tag>`;

  return (
    <div className="am-modal-backdrop dh-edit-backdrop">
      <div
        className="am-compact-modal wide dh-edit-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? '编辑 Docker 镜像配置' : 'Docker 提交'}
        data-testid={isEdit ? 'dockerhub-edit-modal' : 'dockerhub-submit-modal'}
      >
        <div className="am-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '.96rem' }}>
              {isEdit ? `编辑镜像配置 · ${initial?.repository}:${initial?.tag}` : '🐳 Docker 提交（登记镜像并生成专属推送命令）'}
            </strong>
            <span className="tuning-pill mono">{targetPreview}</span>
          </div>
          <button type="button" className="dag-mini-btn" onClick={onClose} disabled={busy} aria-label="关闭">✕</button>
        </div>

        <form onSubmit={e => void onSubmit(e)} style={{ display: 'contents' }}>
          <div className="am-modal-body">
            <ErrorMessage error={err} />
            {isEdit && initial?.auto_inherited && (
              <div className="dh-inherited-notice is-modal" data-testid="dh-edit-inherited-notice">
                <span>
                  当前表单内容已<strong>自动继承</strong>自上一版本 <code>{String(initial.inherited_from_tag || '')}</code>，可直接在此基础上补充或修改差异；点击底部「保存配置」后即转为本版本独立配置，「自动继承」标识将自动消失。
                </span>
              </div>
            )}
            <div className="tuning-form-grid">
              <Field label="镜像名称（Repository · 规范：<软件/推理框架-环境>）">
                <div className="dh-input-with-inherit" ref={repoPickerRef}>
                  <input
                    name="repository"
                    required
                    disabled={busy}
                    value={repository}
                    onChange={e => {
                      const val = e.target.value;
                      setRepository(val);
                      if (!isOtherTouched) {
                        setIsOther(DEFAULT_OTHER_REPO_RE.test(val.trim().toLowerCase()));
                      }
                    }}
                    placeholder="规范：<框架-环境>，如 sglang-a3、sglang-fusion-a3、codexweb"
                    className={!isEdit ? 'has-inherit-btn' : undefined}
                  />
                  {!isEdit && (
                    <button
                      type="button"
                      className={`dh-inherit-btn${inheritMenu === 'repo' ? ' active' : ''}`}
                      data-testid="dh-inherit-repo-btn"
                      disabled={busy || repoInheritOptions.length === 0}
                      title={repoInheritOptions.length > 0 ? '从已有仓库继承名称、今日自动递增 Tag 及上一版全部配置、标签与描述' : '当前仓库暂无可继承的已有镜像'}
                      onClick={() => setInheritMenu(prev => (prev === 'repo' ? null : 'repo'))}
                    >
                      继承
                    </button>
                  )}
                  {!isEdit && inheritMenu === 'repo' && (
                    <div className="dh-inherit-popover" data-testid="dh-inherit-repo-popover" role="listbox" aria-label="选择继承的已有 Repository">
                      <div className="dh-inherit-pop-head">
                        <span>选择已有 Repository（自动递增今日修订号并继承描述）</span>
                        <button type="button" className="dh-inherit-pop-close" onClick={() => setInheritMenu(null)} aria-label="关闭继承列表">✕</button>
                      </div>
                      <div className="dh-inherit-pop-list">
                        {repoInheritOptions.map(opt => (
                          <button
                            key={opt.repository}
                            type="button"
                            className="dh-inherit-pop-item"
                            data-testid={`dh-inherit-repo-opt-${opt.repository}`}
                            onClick={() => applyInheritedImage(opt.latest, opt.nextTag)}
                          >
                            <div className="dh-inherit-pop-row">
                              <strong className="mono">{opt.repository}</strong>
                              <span className="dh-chip">{opt.count} 个版本</span>
                            </div>
                            <div className="dh-inherit-pop-sub mono">
                              上版：{opt.latest.tag}
                            </div>
                            <div className="dh-inherit-pop-sub mono">
                              新版：<b>{opt.nextTag}</b>
                            </div>
                            {(opt.latest.model_target || opt.latest.hardware_target || opt.latest.description) && (
                              <div className="dh-inherit-pop-desc">
                                {[opt.latest.hardware_target, opt.latest.model_target].filter(Boolean).join(' · ')
                                  || String(opt.latest.description || '').replace(/\s+/g, ' ').slice(0, 72)}
                              </div>
                            )}
                            {normalizeLabels(opt.latest.tags ?? opt.latest.tags_json).length > 0 && (
                              <div className="dh-inherit-pop-tags">
                                {normalizeLabels(opt.latest.tags ?? opt.latest.tags_json).slice(0, 5).map(lbl => (
                                  <span key={lbl.text} className={`dh-color-tag is-${lbl.color}`}>{lbl.text}</span>
                                ))}
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </Field>
              <Field label="Tag 名（规范：<模型>-<版本>-<量化>-<日期>-r<修订>）">
                <div className="dh-input-with-inherit" ref={tagPickerRef}>
                  <input
                    name="tag"
                    required
                    disabled={busy}
                    value={tag}
                    onChange={e => setTag(e.target.value)}
                    placeholder="如 deepseek-v4.1-flash-1017-w8a8-20261218-r01"
                    className={!isEdit ? 'has-inherit-btn' : undefined}
                  />
                  {!isEdit && (
                    <button
                      type="button"
                      className={`dh-inherit-btn${inheritMenu === 'tag' ? ' active' : ''}`}
                      data-testid="dh-inherit-tag-btn"
                      disabled={busy || sortedExistingImages.length === 0}
                      title={sortedExistingImages.length > 0 ? '套用已有版本并自动生成今日日期与下一个修订号，同时继承全部描述、标签与配置' : '当前仓库暂无可继承的已有版本'}
                      onClick={() => {
                        setTagMenuShowAll(false);
                        setInheritMenu(prev => (prev === 'tag' ? null : 'tag'));
                      }}
                    >
                      继承
                    </button>
                  )}
                  {!isEdit && inheritMenu === 'tag' && (
                    <div className="dh-inherit-popover is-right" data-testid="dh-inherit-tag-popover" role="listbox" aria-label="选择继承的已有版本 Tag">
                      <div className="dh-inherit-pop-head">
                        <span>
                          {!tagMenuShowAll && repoMatchedImages.length > 0
                            ? `${repository.trim()} 已有版本（点击自动生成今日新修订）`
                            : '选择已有镜像版本（自动生成今日日期 + 修订号并继承描述）'}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {repoMatchedImages.length > 0 && sortedExistingImages.length > repoMatchedImages.length && (
                            <button
                              type="button"
                              className="dh-inherit-pop-toggle"
                              data-testid="dh-inherit-tag-toggle-all"
                              onClick={() => setTagMenuShowAll(v => !v)}
                            >
                              {tagMenuShowAll ? '仅看当前仓' : '全部仓库'}
                            </button>
                          )}
                          <button type="button" className="dh-inherit-pop-close" onClick={() => setInheritMenu(null)} aria-label="关闭继承列表">✕</button>
                        </div>
                      </div>
                      <div className="dh-inherit-pop-list">
                        {tagInheritOptions.map(opt => (
                          <button
                            key={`${opt.repository}:${opt.tag}`}
                            type="button"
                            className="dh-inherit-pop-item"
                            data-testid={`dh-inherit-tag-opt-${opt.repository}-${opt.tag}`}
                            onClick={() => applyInheritedImage(opt.img, opt.nextTag)}
                          >
                            <div className="dh-inherit-pop-row">
                              <strong className="mono">{opt.repository}:{opt.tag}</strong>
                              <span className={`dh-chip ${opt.img.status === 'published' ? 'is-ok' : 'is-warn'}`}>
                                {opt.img.status === 'published' ? '已入库' : '待提交'}
                              </span>
                            </div>
                            <div className="dh-inherit-pop-sub mono">
                              自动生成 → <b>{opt.nextTag}</b>
                            </div>
                            {(opt.img.model_target || opt.img.description) && (
                              <div className="dh-inherit-pop-desc">
                                {opt.img.model_target
                                  ? `${opt.img.model_target}${opt.img.hardware_target ? ` · ${opt.img.hardware_target}` : ''}`
                                  : String(opt.img.description || '').replace(/\s+/g, ' ').slice(0, 72)}
                              </div>
                            )}
                            {normalizeLabels(opt.img.tags ?? opt.img.tags_json).length > 0 && (
                              <div className="dh-inherit-pop-tags">
                                {normalizeLabels(opt.img.tags ?? opt.img.tags_json).slice(0, 5).map(lbl => (
                                  <span key={lbl.text} className={`dh-color-tag is-${lbl.color}`}>{lbl.text}</span>
                                ))}
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </Field>
            </div>

            {!isEdit && inheritedFrom && (
              <div className="dh-inherit-banner" data-testid="dockerhub-inherit-notice">
                <span>
                  🧬 已继承自 <code className="mono">{inheritedFrom.ref}</code>：已自动生成今日修订 <b className="mono">{inheritedFrom.nextTag}</b>，并带入上一版本的全部配置与描述说明
                  {inheritedFrom.tagNames.length > 0 ? `（含 ${inheritedFrom.tagNames.length} 个标签：${inheritedFrom.tagNames.join('、')}）` : ''}，可直接修改后提交。
                </span>
                <button type="button" className="dh-inherit-reset-btn" data-testid="dh-inherit-reset-btn" onClick={resetToBlankTemplate}>
                  重置为空白模板
                </button>
              </div>
            )}

            {isRenaming && (
              <div className="tuning-pill warn" style={{ padding: '7px 10px', borderRadius: 8, whiteSpace: 'normal', lineHeight: 1.45 }} data-testid="dockerhub-rename-notice">
                {initial?.status === 'published'
                  ? `⚡ 检测到镜像名 / Tag 变更（${origRepo}:${origTag} → ${repository.trim().toLowerCase()}:${tag.trim()}）：保存时将零拷贝联动修改私有仓库真实 Tag（仅移除旧 Tag 指针，不影响共享同一摘要的 latest 等其他版本），无需重新推拉。`
                  : `ℹ️ 待提交镜像将同步更新登记名称与 Tag（${origRepo}:${origTag} → ${repository.trim().toLowerCase()}:${tag.trim()}），保存后可重新复制推送命令。`}
              </div>
            )}

            <div className="tuning-form-grid">
              <Field label="本地源镜像名（选填，填入后直接拼入 docker tag 命令）">
                <input
                  name="source_image"
                  disabled={busy}
                  value={sourceImage}
                  onChange={e => setSourceImage(e.target.value)}
                  placeholder="例如 deepinfer:dev（留空则生成占位符供推送前替换）"
                />
              </Field>
              <Field label="关联任务编号（选填）">
                <input
                  name="task_ref"
                  disabled={busy}
                  value={taskRef}
                  onChange={e => setTaskRef(e.target.value)}
                  placeholder="例如 TASK-32"
                />
              </Field>
            </div>

            <div className="tuning-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
              <Field label="CPU 架构">
                <select name="architecture" disabled={busy} value={architecture} onChange={e => setArchitecture(e.target.value)}>
                  <option value="arm64">arm64 (aarch64)</option>
                  <option value="amd64">amd64 (x86_64)</option>
                  <option value="arm64/amd64">multi-arch (arm64/amd64)</option>
                  <option value="">其他 / 自动识别</option>
                </select>
              </Field>
              <Field label="硬件生态 / 卡型">
                <input
                  name="hardware_target"
                  list="dh-hardware-datalist"
                  disabled={busy}
                  value={hardwareTarget}
                  onChange={e => setHardwareTarget(e.target.value)}
                  placeholder="例如 Ascend 910C / 910B / 950 / MetaX C600U"
                />
                <datalist id="dh-hardware-datalist">
                  {hardwareSuggestions.map(h => <option key={h} value={h} />)}
                </datalist>
              </Field>
              <Field label="推理框架 / 依赖栈">
                <input
                  name="framework_stack"
                  disabled={busy}
                  value={frameworkStack}
                  onChange={e => setFrameworkStack(e.target.value)}
                  placeholder="例如 SGLang / vLLM / DeepInfer · CANN 9.2"
                />
              </Field>
              <Field label="适用模型（选填）">
                <input
                  name="model_target"
                  disabled={busy}
                  value={modelTarget}
                  onChange={e => setModelTarget(e.target.value)}
                  placeholder="例如 DeepSeek-V4.1-Flash-1017-W8A8"
                />
              </Field>
              <Field label="部署拓扑（选填）">
                <input
                  name="topology"
                  list="dh-topology-datalist"
                  disabled={busy}
                  value={topology}
                  onChange={e => setTopology(e.target.value)}
                  placeholder="如 混布 / PD分离 / 单机 / 多机"
                />
                <datalist id="dh-topology-datalist">
                  {topologySuggestions.map(t => <option key={t} value={t} />)}
                </datalist>
              </Field>
            </div>

            {/* Custom Color Label Builder */}
            <div className="dh-label-editor" data-testid="dh-label-editor">
              <div className="dh-label-editor-head">
                <span className="dh-label-editor-title">自定义彩色标签（点击已选标签可直接修改文字/颜色/分类，支持全局修正错别字标签）</span>
                <span className="muted" style={{ fontSize: 11.5 }}>{tags.length} / 24</span>
              </div>

              {tags.length > 0 && (
                <div className="dh-label-selected" data-testid="dh-label-selected-list">
                  {tags.map(lbl => {
                    const isBeingEdited = Boolean(editingTag && editingTag.origText.toLowerCase() === lbl.text.toLowerCase());
                    return (
                      <span
                        key={lbl.text}
                        className={`dh-color-tag is-${lbl.color} is-removable${isBeingEdited ? ' is-editing' : ''}`}
                        data-testid={`dh-editor-tag-${lbl.text}`}
                      >
                        <button
                          type="button"
                          className="dh-color-tag-edit-btn"
                          disabled={busy || tagOpBusy}
                          data-testid={`dh-editor-tag-edit-${lbl.text}`}
                          title={`点击修改标签「${lbl.text}」的文字、颜色或分类`}
                          onClick={() => startEditTag(lbl, 'local')}
                        >
                          <span>{lbl.text}</span>
                          <span className="dh-color-tag-pencil" aria-hidden="true">✎</span>
                        </button>
                        <button
                          type="button"
                          className="dh-color-tag-x"
                          disabled={busy || tagOpBusy}
                          aria-label={`移除标签 ${lbl.text}`}
                          onClick={() => removeCustomTag(lbl.text)}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {editingTag && (
                <div className="dh-label-edit-banner" data-testid="dh-label-edit-banner">
                  <div className="dh-label-edit-banner-main">
                    <span>
                      ✎ 正在{editingTag.scope === 'global' ? '全局编辑常用标签' : '编辑标签'} <b>「{editingTag.origText}」</b>
                    </span>
                    {editingTag.scope === 'local' && (tagUsageCounts.get(editingTag.origText.toLowerCase()) || 0) > 0 && (
                      <label className="dh-label-sync-check">
                        <input
                          type="checkbox"
                          checked={syncGlobalOnLocalEdit}
                          disabled={busy || tagOpBusy}
                          data-testid="dh-label-sync-global-checkbox"
                          onChange={e => setSyncGlobalOnLocalEdit(e.target.checked)}
                        />
                        <span>同步修改全库使用此标签的 {tagUsageCounts.get(editingTag.origText.toLowerCase())} 个镜像（同时更新常用快选）</span>
                      </label>
                    )}
                    {editingTag.scope === 'global' && (
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        保存后将同步更新全库 {tagUsageCounts.get(editingTag.origText.toLowerCase()) || 0} 个使用此标签的镜像与常用快选
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className={`dh-label-composer${editingTag ? ' is-editing' : ''}`}>
                <div className="dh-color-swatches" role="radiogroup" aria-label="标签颜色">
                  {LABEL_COLOR_PALETTE.map(sw => (
                    <button
                      key={sw.key}
                      type="button"
                      className={`dh-color-swatch${newTagColor === sw.key ? ' is-active' : ''}`}
                      style={{ backgroundColor: sw.dot }}
                      title={`颜色：${sw.name}`}
                      aria-label={`选择${sw.name}色标签`}
                      aria-checked={newTagColor === sw.key}
                      role="radio"
                      data-testid={`dh-color-swatch-${sw.key}`}
                      disabled={busy || tagOpBusy}
                      onClick={() => setNewTagColor(sw.key)}
                    />
                  ))}
                </div>
                <select
                  aria-label="标签分类"
                  className="dh-label-cat-select"
                  data-testid="dh-label-category"
                  disabled={busy || tagOpBusy}
                  value={newTagCategory}
                  onChange={e => setNewTagCategory(e.target.value as DockerLabelCategory)}
                >
                  {LABEL_CATEGORY_META.map(c => (
                    <option key={c.key} value={c.key}>{c.label}</option>
                  ))}
                </select>
                <input
                  ref={tagTextInputRef}
                  type="text"
                  className="dh-label-text-input"
                  data-testid="dh-label-text-input"
                  disabled={busy || tagOpBusy}
                  value={newTagText}
                  maxLength={48}
                  placeholder={editingTag ? `修改「${editingTag.origText}」为新的标签文字…` : '输入自定义标签文字，如 PD分离、MetaX C600U、FP8、生产推荐…'}
                  onChange={e => setNewTagText(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitTagAction();
                    }
                  }}
                />
                <button
                  type="button"
                  className={`button small${editingTag ? ' primary' : ''}`}
                  data-testid="dh-label-add-btn"
                  disabled={busy || tagOpBusy || !newTagText.trim()}
                  onClick={() => void commitTagAction()}
                >
                  {tagOpBusy ? '保存中…' : editingTag ? (editingTag.scope === 'global' || (syncGlobalOnLocalEdit && (tagUsageCounts.get(editingTag.origText.toLowerCase()) || 0) > 0) ? '保存全局修改' : '保存修改') : '+ 添加标签'}
                </button>
                {editingTag && (
                  <button
                    type="button"
                    className="button small"
                    data-testid="dh-label-cancel-edit-btn"
                    disabled={busy || tagOpBusy}
                    onClick={cancelEditTag}
                  >
                    取消
                  </button>
                )}
              </div>

              {tagOpFeedback && (
                <div className="dh-label-feedback" role="status" data-testid="dh-label-feedback">
                  ✅ {tagOpFeedback}
                </div>
              )}

              <div className="dh-label-presets">
                <div className="dh-label-presets-head">
                  <span className="dh-label-presets-k">常用快选：</span>
                  <button
                    type="button"
                    className={`dh-manage-presets-btn${managePresets ? ' is-active' : ''}`}
                    data-testid="dh-manage-presets-btn"
                    disabled={busy || tagOpBusy}
                    onClick={() => setManagePresets(v => !v)}
                    title="对团队已有常用标签执行全局改名（修正错别字）或彻底删除"
                  >
                    {managePresets ? '✓ 完成管理' : '✎ 管理常用标签'}
                  </button>
                </div>
                <div className="dh-label-presets-list">
                  {quickPresetLabels.map(p => {
                    const active = tags.some(t => t.text.toLowerCase() === p.text.toLowerCase());
                    if (managePresets) {
                      const canManageGlobal = p.usageCount > 0;
                      const isEditingThis = Boolean(editingTag && editingTag.origText.toLowerCase() === p.text.toLowerCase());
                      return (
                        <span
                          key={p.text}
                          className={`dh-color-tag is-${p.color} is-preset is-managing${isEditingThis ? ' is-editing' : ''}`}
                          data-testid={`dh-preset-manage-${p.text}`}
                        >
                          <span>{p.text}</span>
                          {canManageGlobal ? (
                            <>
                              <small className="dh-preset-usage-cnt">{p.usageCount}</small>
                              <button
                                type="button"
                                className="dh-color-tag-x"
                                data-testid={`dh-preset-edit-${p.text}`}
                                disabled={busy || tagOpBusy}
                                title={`全局修改标签「${p.text}」（同步更新 ${p.usageCount} 个镜像）`}
                                aria-label={`编辑常用标签 ${p.text}`}
                                onClick={() => startEditTag(p, 'global')}
                              >
                                ✎
                              </button>
                              <button
                                type="button"
                                className="dh-color-tag-x"
                                data-testid={`dh-preset-del-${p.text}`}
                                disabled={busy || tagOpBusy}
                                title={`从全库 ${p.usageCount} 个镜像和常用快选中彻底删除「${p.text}」`}
                                aria-label={`删除常用标签 ${p.text}`}
                                onClick={() => void handleGlobalDeleteTag(p.text)}
                              >
                                ×
                              </button>
                            </>
                          ) : (
                            <small className="dh-preset-builtin-mark">内置</small>
                          )}
                        </span>
                      );
                    }
                    return (
                      <button
                        key={p.text}
                        type="button"
                        className={`dh-color-tag is-${p.color} is-preset${active ? ' is-selected' : ''}`}
                        data-testid={`dh-preset-tag-${p.text}`}
                        disabled={busy || tagOpBusy}
                        onClick={() => togglePresetTag(p)}
                      >
                        {active ? `✓ ${p.text}` : `+ ${p.text}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <label className="dh-other-toggle-row">
              <input
                type="checkbox"
                checked={isOther}
                disabled={busy}
                data-testid="dh-is-other-checkbox"
                onChange={e => {
                  setIsOther(e.target.checked);
                  setIsOtherTouched(true);
                }}
              />
              <span>归入「其他镜像」（软件 / 工具类镜像如 codexweb，默认在推理镜像主表隐藏，点击「查看其他」弹窗查看）</span>
            </label>

            <div className="dh-textarea-field">
              <div className="dh-field-head-row">
                <label className="dh-field-label" htmlFor="dh-desc-textarea">
                  镜像描述（支持 Markdown · 不限字数{description.length ? `，当前 ${description.length.toLocaleString()} 字` : ''}）
                </label>
                <button
                  type="button"
                  className={`dh-copy-template-btn${tplCopied ? ' is-copied' : ''}`}
                  data-testid="dh-copy-template-btn"
                  disabled={busy}
                  onClick={() => void handleCopyDualTemplate()}
                  title="一键复制「镜像描述」与「启动命令 / 挂载与使用备注」两份完整填写规范模板，可直接发给 Agent 总结生成"
                >
                  {tplCopied ? '✓ 已复制模板' : '📋 复制模板'}
                </button>
              </div>
              <textarea
                id="dh-desc-textarea"
                name="description"
                className="dh-spec-textarea"
                rows={13}
                disabled={busy}
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder={descSpecPlaceholder}
              />
            </div>

            <div className="dh-textarea-field">
              <div className="dh-field-head-row">
                <label className="dh-field-label" htmlFor="dh-usage-textarea">
                  启动命令 / 挂载与使用备注（选填 · 支持 Markdown · 不限字数{usageNotes.length ? `，当前 ${usageNotes.length.toLocaleString()} 字` : ''}）
                </label>
              </div>
              <textarea
                id="dh-usage-textarea"
                name="usage_notes"
                className="dh-spec-textarea"
                rows={12}
                disabled={busy}
                value={usageNotes}
                onChange={e => setUsageNotes(e.target.value)}
                placeholder={usageSpecPlaceholder}
              />
            </div>

            {!isEdit && (
              <div className="tuning-summary-box" style={{ fontSize: '.78rem' }}>
                点击「复制提交命令」后将关闭本窗口，在列表顶部生成一行 <b>待提交</b> 镜像，并自动复制包含您本人 AgentMesh 账号与专属随机 DockerHub 密码的 <code>docker login &amp;&amp; docker tag &amp;&amp; docker push</code> 命令。
              </div>
            )}
          </div>

          <div className="am-modal-foot">
            <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
            <button
              type="submit"
              className="button primary"
              disabled={busy}
              data-testid={isEdit ? 'dockerhub-edit-save-btn' : 'dockerhub-submit-confirm-btn'}
            >
              {busy ? (isRenaming ? '同步改名中…' : '处理中…') : isEdit ? (isRenaming ? '保存并同步改名' : '保存配置') : '📋 复制提交命令'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
