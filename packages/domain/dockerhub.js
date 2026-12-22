import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { db, json, many, one, transaction } from '../database/index.js';
import { orgAdmin } from '../auth/index.js';
import { ensure, forbid, HubError } from './errors.js';

export const DEFAULT_IMAGE_DESCRIPTION_TEMPLATE = [
  '## 镜像用途',
  '（一句话写清框架/硬件/形态定位，如：SGLang Ascend A3 单机单框架适配版本，面向 DeepSeek-V4.1-Flash-1017-W8A8 高性能推理、长上下文压测与算子/图融合调优；注明对应任务与实验编号，以及本镜像是否自包含补丁/算子/缓存或依赖外部复现包。）',
  '',
  '## 基础环境',
  '| 配置项 | 版本及配置 |',
  '|---|---|',
  '| CPU 架构 | arm64（aarch64）/ amd64 |',
  '| 适配硬件与拓扑 | 如 Ascend 910C（A3）单机 8 卡 16 Die / 双机 PD 分离 / MetaX C600U |',
  '| 推理框架与 Commit | 如 SGLang / vLLM / DeepInfer @ <git_commit_sha> |',
  '| CANN / 驱动 / 固件 | CANN <版本> · 宿主驱动 <版本> · NPU 固件 <版本> |',
  '| Python / PyTorch / 加速库 | Python <版本> · PyTorch <版本> · torch_npu <版本> · Triton Ascend <版本> |',
  '| 权重与量化 / KV Cache | <模型全名与量化方式，如 ModelSlim W8A8> · KV Cache <BF16/INT8> |',
  '',
  '## 核心优化内容',
  '1. **<优化项 1>**：改动模块、核心机制、生效开关与解决的瓶颈。',
  '2. **<优化项 2>**：改动模块、核心机制、生效开关与解决的瓶颈。',
  '',
  '## 推荐推理配置（复现性能必填，禁止省略）',
  '| 参数 | 实测配置 |',
  '|---|---|',
  '| 物理卡 / 逻辑设备 | 如 8 卡 / 16 × 64 GiB |',
  '| TP / EP / Attention DP | 如 TP=16 / EP=16 / DP=4（PD 分离需分别写明 P/D 配比） |',
  '| Context Length / Max Total Tokens / Max Running Requests | 如 270336 / 1100000 / 16 |',
  '| Chunked Prefill Size / 每路 Prefill / Mem Fraction Static | 如 32768 / 8192 / 0.93 |',
  '| Attention / MoE / 投机解码后端 | 如 dsv4 / ascend_fuseep / DSPARK（Block=4, Draft=5） |',
  '| Random Seed / 确定性开关 | 如 Random Seed / HCCL_DETERMINISTIC=1 |',
  '',
  '## 实测性能与精度对拍',
  '- 测试日期与节点：YYYY-MM-DD · 机器型号与卡数 · 评测工具（如 AISBench）',
  '- 测试口径：并发数、输入/输出长度、预热条数、正式请求条数、统计轮数、冷/热启动及 Prefix Cache 开关',
  '- 基线说明：对比基线版本、是否同机同口径对照',
  '',
  '| 输入长度 | 输出吞吐（tok/s） | 平均 / P99 TTFT（s） | 平均 / P99 TPOT（ms） | 相对基线提升 | 精度对拍 |',
  '|---|---:|---:|---:|---:|---|',
  '| 32K | - | - | - | - | PASS / 指标 |',
  '| 64K | - | - | - | - | PASS / 指标 |',
  '| 128K | - | - | - | - | PASS / 指标 |',
  '| 256K | - | - | - | - | PASS / 指标 |',
  '',
  '- 综合结论：多档汇总吞吐、相对基线变化、多轮稳定性波动及精度验证边界。',
  '',
  '## 关联资料',
  '- 关联任务 / 实验编号 / 镜像版本与发布日期：',
  '- 完整报告 / 复现指南 / 独立复现包（含 SHA256）/ 成果库 PR 链接：',
  '',
  '## 注意事项',
  '- 硬件/架构/驱动/固件强约束、镜像是否包含模型权重、是否依赖外部复现包或预编译缓存、精度与跨机稳定性边界。',
].join('\n');

export const DEFAULT_IMAGE_USAGE_NOTES_TEMPLATE = [
  '## 1. 镜像拉取与版本校验（建议使用固定 Tag + Digest）',
  '```bash',
  'docker pull dockerhub.leafs.dpdns.org:8899/<repository>:<tag>',
  '# 建议核对 Digest：sha256:<manifest_digest>',
  '```',
  '',
  '## 2. 前置依赖与挂载目录（复现必备，缺一不可）',
  '- 模型权重（只读挂载 `:ro`）：`<宿主机权重绝对路径>`（注明模型版本/SHA）',
  '- 配套复现包 / 补丁 / 初始 Triton 缓存（若未内置于镜像则必填）：下载地址、SHA256、解压与挂载路径',
  '- 驱动与网络配置：`/usr/local/Ascend/driver:ro`、`/etc/hccn.conf:ro`、所需设备映射与共享内存要求',
  '',
  '## 3. 完整容器启动命令（可直接复制执行，勿省略关键参数）',
  '```bash',
  'docker run -d --name <container_name> \\',
  '  --privileged --net=host --ipc=host --shm-size=128g \\',
  '  -v <宿主机模型路径>:/models:ro \\',
  '  -v <宿主机复现包路径>:/opt/repro \\',
  '  -v /usr/local/Ascend/driver:/usr/local/Ascend/driver:ro \\',
  '  -v /etc/hccn.conf:/etc/hccn.conf:ro \\',
  '  dockerhub.leafs.dpdns.org:8899/<repository>:<tag> \\',
  '  sleep infinity',
  '```',
  '',
  '## 4. 必填环境变量与完整服务启动命令',
  '```bash',
  '# 列出全部影响性能/精度的环境变量（禁止写“其余默认”）',
  'export ASCEND_RT_VISIBLE_DEVICES=0,1,2,3,4,5,6,7',
  'export HCCL_DETERMINISTIC=1',
  '',
  '# 完整服务启动命令（PD 分离需分别给出 Prefill 与 Decode 完整命令）',
  '<完整 python3 / 启动脚本命令及全部参数>',
  '```',
  '',
  '## 5. 离线自检、健康检查与性能复现命令',
  '```bash',
  '# 1) 离线/补丁自检（如有）',
  'python3 -B verify.py',
  '# 2) 服务就绪探测',
  'curl -s http://127.0.0.1:<port>/health',
  '# 3) 与「实测性能」同口径的压测及精度复现命令',
  '<完整 AISBench / run.py 压测与对拍命令>',
  '```',
  '',
  '## 6. 排障与环境备注',
  '- 端口占用、HCCL 通信网卡、首次编译耗时、显存/OOM 规避及清理说明。',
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

const SAFE_PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%+=_-';
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const REPO_RE = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

export const DOCKER_LABEL_COLORS = ['purple', 'blue', 'emerald', 'amber', 'rose', 'cyan', 'indigo', 'slate'];
export const DOCKER_LABEL_CATEGORIES = ['hardware', 'framework', 'model', 'topology', 'custom'];
const DOCKER_LABEL_COLOR_SET = new Set(DOCKER_LABEL_COLORS);
const DOCKER_LABEL_CATEGORY_SET = new Set(DOCKER_LABEL_CATEGORIES);

// Shared version comparison & series grouping (identical to frontend dockerhub.tsx)
const PURE_ALIAS_TAG_RE = /^(?:latest|stable|nightly|dev|main|master|edge|beta|alpha|canary)$/i;
const PURE_VERSION_TAG_RE = /^(?:20\d{6}(?:[-_.]?(?:\d{4,6}|[vr]\d+(?:\.\d+)*|rc\d+))?|[vr]?\d+(?:\.\d+){0,3}(?:[-_.](?:rc|alpha|beta|rev|build|b|r)\d+)?|(?:rc|rev|build)\d+)$/i;

function imageReleaseTimeMs(item) {
  // T18: Rank image versions strictly by image build/push/creation timestamp — NEVER by metadata edit time (`updated_at`)!
  const regTs = Date.parse(String(item.registry_created_at || '')) || 0;
  if (regTs > 0) return regTs;
  return Date.parse(String(item.created_at || '')) || 0;
}

function imageEffectiveTimeMs(item) {
  return Math.max(
    imageReleaseTimeMs(item),
    Date.parse(String(item.updated_at || '')) || 0,
  );
}

function extractTagDateNum(tag) {
  const m = String(tag || '').match(/(?:^|[-_./])(20\d{6})(?:$|[-_./a-zA-Z])/);
  return m ? Number(m[1]) : 0;
}

function extractTagVersionTuple(tag) {
  const m = String(tag || '').match(/(?:^|[-_./])[vr](\d+)(?:\.(\d+))?(?:\.(\d+))?(?:$|[-_./])/i);
  if (!m) return [0, 0, 0];
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
}

function compareDockerImageVersions(a, b) {
  if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
  const aLatest = String(a.tag || '').toLowerCase() === 'latest';
  const bLatest = String(b.tag || '').toLowerCase() === 'latest';
  if (a.digest && a.digest === b.digest && aLatest !== bLatest) return aLatest ? -1 : 1;
  // T18: Compare semantic date/revision tag first, then registry push/build time (`registry_created_at || created_at`), NEVER metadata `updated_at`!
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

function extractTagSeriesVariant(repository, tag) {
  const repoNorm = String(repository || '').trim().toLowerCase();
  let t = String(tag || '').trim().toLowerCase();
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

function groupDockerImagesByRepo(images) {
  const byRepo = new Map();
  for (const img of images) {
    const repo = String(img.repository || '');
    const list = byRepo.get(repo);
    if (list) list.push(img);
    else byRepo.set(repo, [img]);
  }

  const bySeries = new Map();
  for (const [repository, repoItems] of byRepo.entries()) {
    const digestToVariant = new Map();
    const initialVariants = new Map();
    for (const img of repoItems) {
      const tag = String(img.tag || '');
      const variant = extractTagSeriesVariant(repository, tag);
      initialVariants.set(img, variant);
      if (!PURE_ALIAS_TAG_RE.test(tag.trim()) && img.digest) {
        const d = String(img.digest);
        let set = digestToVariant.get(d);
        if (!set) {
          set = new Set();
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

  const groups = [];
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

function hasRichImageMetadata(item) {
  return Boolean(
    String(item?.description || '').trim()
    || String(item?.description_preview || '').trim()
    || String(item?.usage_notes || '').trim(),
  );
}

function hasAnyImageMetadata(item) {
  return Boolean(
    hasRichImageMetadata(item)
    || String(item?.hardware_target || '').trim()
    || String(item?.framework_stack || '').trim()
    || String(item?.model_target || '').trim()
    || String(item?.topology || '').trim()
    || String(item?.task_ref || '').trim()
    || (Array.isArray(item?.tags) && item.tags.length > 0),
  );
}

function applyAutoInheritanceToSyncedImages(items) {
  if (!Array.isArray(items) || items.length === 0) return items;

  // Build same-repository series variant lookup (identical to groupDockerImagesByRepo, including alias-tag digest linking)
  const byRepo = new Map();
  for (const img of items) {
    const repo = String(img.repository || '');
    let list = byRepo.get(repo);
    if (!list) {
      list = [];
      byRepo.set(repo, list);
    }
    list.push(img);
  }

  const seriesKeyOf = new Map();
  for (const [repository, repoItems] of byRepo.entries()) {
    const digestToVariant = new Map();
    const initialVariants = new Map();
    for (const img of repoItems) {
      const tag = String(img.tag || '');
      const variant = extractTagSeriesVariant(repository, tag);
      initialVariants.set(img, variant);
      if (!PURE_ALIAS_TAG_RE.test(tag.trim()) && img.digest) {
        const d = String(img.digest);
        let set = digestToVariant.get(d);
        if (!set) {
          set = new Set();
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
      seriesKeyOf.set(img, variant ? `${repository}/${variant}` : repository);
    }
  }

  const sortDonors = (list) => [...list].sort((a, b) => {
    const ra = hasRichImageMetadata(a) ? 1 : 0;
    const rb = hasRichImageMetadata(b) ? 1 : 0;
    if (rb !== ra) return rb - ra;
    const cmp = compareDockerImageVersions(a, b);
    if (cmp !== 0) return cmp;
    return imageEffectiveTimeMs(b) - imageEffectiveTimeMs(a);
  });

  for (const [repository, repoItems] of byRepo.entries()) {
    // Eligible donors: real user-saved DB rows (id != null) in the same repository with non-empty metadata
    const donors = repoItems.filter(it => Boolean(it.id) && hasAnyImageMetadata(it));
    for (const img of repoItems) {
      if (img.id) {
        img.auto_inherited = false;
        img.inherited_from_tag = null;
        img.inherited_from_ref = null;
        img.inherited_from_author = null;
        continue;
      }
      const candidates = donors.filter(d => d.tag !== img.tag);
      if (candidates.length === 0) {
        img.auto_inherited = false;
        img.inherited_from_tag = null;
        img.inherited_from_ref = null;
        img.inherited_from_author = null;
        continue;
      }

      const targetSeries = seriesKeyOf.get(img) || repository;
      const sameDigest = img.digest ? candidates.filter(d => d.digest && d.digest === img.digest) : [];
      const sameSeries = candidates.filter(d => (seriesKeyOf.get(d) || repository) === targetSeries);

      let chosen = null;
      if (sameDigest.length > 0) {
        chosen = sortDonors(sameDigest)[0];
      } else if (sameSeries.length > 0) {
        chosen = sortDonors(sameSeries)[0];
      } else {
        chosen = sortDonors(candidates)[0];
      }

      if (!chosen) {
        img.auto_inherited = false;
        img.inherited_from_tag = null;
        img.inherited_from_ref = null;
        img.inherited_from_author = null;
        continue;
      }

      if ('description' in img || 'description' in chosen) {
        img.description = String(chosen.description || '');
      }
      if ('description_preview' in img || 'description_preview' in chosen) {
        img.description_preview = String(chosen.description_preview || '');
      }
      if ('usage_notes' in img || 'usage_notes' in chosen) {
        img.usage_notes = String(chosen.usage_notes || '');
      }
      img.architecture = img.architecture || chosen.architecture || '';
      img.hardware_target = chosen.hardware_target || '';
      img.framework_stack = chosen.framework_stack || '';
      img.model_target = chosen.model_target || '';
      img.topology = chosen.topology || '';
      img.task_ref = chosen.task_ref || '';
      img.tags = Array.isArray(chosen.tags) ? chosen.tags.map(t => ({ ...t })) : [];
      img.auto_inherited = true;
      img.inherited_from_tag = chosen.tag;
      img.inherited_from_ref = `${chosen.repository}:${chosen.tag}`;
      img.inherited_from_author = chosen.updated_by_name || chosen.created_by_name || null;
    }
  }

  return items;
}

// Non-inference utility / platform software repositories hidden into "查看其他" by default unless explicitly promoted
const DEFAULT_OTHER_REPO_RE = /(?:^|\/)(?:codexweb|agentmesh|team-agent-hub|hello-world|ext-test|nginx|caddy|postgres|postgresql|redis|mysql|alpine|busybox|ubuntu|debian|centos|openclaw|hermes|grafana|prometheus|minio|registry)(?:$|[-_])/i;

export function isDefaultOtherRepo(repository) {
  return DEFAULT_OTHER_REPO_RE.test(String(repository || '').trim().toLowerCase());
}

export function normalizeDockerLabels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let text = '';
    let color = 'purple';
    let category = 'custom';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object') {
      text = String(item.text || item.label || '').trim();
      const c = String(item.color || '').trim().toLowerCase();
      if (DOCKER_LABEL_COLOR_SET.has(c)) color = c;
      const cat = String(item.category || '').trim().toLowerCase();
      if (DOCKER_LABEL_CATEGORY_SET.has(cat)) category = cat;
    }
    if (!text) continue;
    if (text.length > 48) text = text.slice(0, 48).trim();
    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ text, color, category });
    if (out.length >= 24) break;
  }
  return out;
}

function extractLabelSearchTexts(tags) {
  return normalizeDockerLabels(tags).map(t => t.text);
}

const CATALOG_CACHE_TTL_MS = 15_000;
let catalogCache = { at: 0, items: null, error: null, reachable: false };

// Isolated in-memory mock state used ONLY when HUB_DOCKERHUB_MOCK=1 (dev-preview E2E tests)
const mockRegistryTags = new Map([
  ['codexweb:latest', {
    repository: 'codexweb',
    tag: 'latest',
    digest: 'sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b',
    size_bytes: 1_842_000_000,
    architecture: 'amd64',
    registry_created_at: '2026-12-16T08:00:00.000Z',
  }],
  ['codexweb:20261216-r1', {
    repository: 'codexweb',
    tag: '20261216-r1',
    digest: 'sha256:d4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35',
    size_bytes: 1_841_500_000,
    architecture: 'amd64',
    registry_created_at: '2026-12-16T07:45:00.000Z',
  }],
  ['sglang-a3:latest', {
    repository: 'sglang-a3',
    tag: 'latest',
    digest: 'sha256:4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce',
    size_bytes: 12_640_000_000,
    architecture: 'arm64',
    registry_created_at: '2026-12-17T06:20:00.000Z',
  }],
]);

function cfg() {
  const isMock = process.env.HUB_DOCKERHUB_MOCK === '1';
  return {
    isMock,
    registryHost: String(process.env.HUB_DOCKERHUB_REGISTRY_HOST || 'dockerhub.leafs.dpdns.org:8899').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    registryScheme: String(process.env.HUB_DOCKERHUB_REGISTRY_SCHEME || 'https').trim(),
    adminUser: String(process.env.HUB_DOCKERHUB_ADMIN_USER || '').trim(),
    adminPassword: String(process.env.HUB_DOCKERHUB_ADMIN_PASSWORD || '').trim(),
    sshHost: String(process.env.HUB_DOCKERHUB_SSH_HOST || '').trim(),
    sshUser: String(process.env.HUB_DOCKERHUB_SSH_USER || 'rroot').trim(),
    sshPort: String(process.env.HUB_DOCKERHUB_SSH_PORT || '22').trim(),
    sshKeyPath: String(process.env.HUB_DOCKERHUB_SSH_KEY_PATH || '').trim(),
    htpasswdPath: String(process.env.HUB_DOCKERHUB_HTPASSWD_PATH || '/data/docker-registry-auth/htpasswd').trim(),
    storageRoot: String(process.env.HUB_DOCKERHUB_STORAGE_ROOT || '/data/docker-registry').trim().replace(/\/+$/, ''),
  };
}

function credentialKey() {
  const value = process.env.HUB_RESOURCE_CREDENTIAL_KEY || '';
  ensure(/^[a-f0-9]{64}$/i.test(value), 'DOCKERHUB_CREDENTIALS_UNAVAILABLE', '凭据加密密钥 HUB_RESOURCE_CREDENTIAL_KEY 尚未配置', 503);
  return Buffer.from(value, 'hex');
}

function sealPassword(memberId, password) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', credentialKey(), nonce);
  cipher.setAAD(Buffer.from(`dockerhub:${memberId}`));
  const sealed = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return ['v1', ...[nonce, cipher.getAuthTag(), sealed].map(buf => buf.toString('base64'))].join(':');
}

function openPassword(memberId, payload) {
  try {
    const [version, nonce, tag, sealed] = String(payload || '').split(':');
    if (version !== 'v1') throw new Error('Unknown version');
    const decipher = createDecipheriv('aes-256-gcm', credentialKey(), Buffer.from(nonce, 'base64'));
    decipher.setAAD(Buffer.from(`dockerhub:${memberId}`));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new HubError('DOCKERHUB_CREDENTIALS_UNAVAILABLE', 'DockerHub 专属凭据解密失败，请联系管理员重新同步账号', 503);
  }
}

export function generateDockerHubPassword(length = 20) {
  const bytes = randomBytes(length * 2);
  const chars = [];
  for (let i = 0; i < bytes.length && chars.length < length; i++) {
    chars.push(SAFE_PW_ALPHABET[bytes[i] % SAFE_PW_ALPHABET.length]);
  }
  // Guarantee mix of upper, lower, digit, symbol without shell-unsafe quotes/$/backticks
  chars[0] = 'ABCDEFGHJKLMNPQRSTUVWXYZ'[bytes[0] % 24];
  chars[1] = 'abcdefghijkmnopqrstuvwxyz'[bytes[1] % 25];
  chars[2] = '23456789'[bytes[2] % 8];
  chars[3] = '@#%+=_-'[bytes[3] % 7];
  return chars.join('');
}

function execSsh(remoteCmd, stdinText = null, timeoutMs = 15_000) {
  const c = cfg();
  if (!c.sshHost || !c.sshKeyPath) {
    return Promise.reject(new Error('未配置 HUB_DOCKERHUB_SSH_HOST 或 HUB_DOCKERHUB_SSH_KEY_PATH'));
  }
  const args = [
    '-i', c.sshKeyPath,
    '-p', c.sshPort,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=8',
    `${c.sshUser}@${c.sshHost}`,
    remoteCmd,
  ];
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', args, { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || 'SSH 执行失败').trim().slice(0, 260);
        reject(new Error(detail));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

let schemaReadyPromise = null;
export async function ensureDockerHubSchema() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      try {
        const probe = await one(
          `SELECT to_regclass('public.dockerhub_accounts') IS NOT NULL AS has_acc,
                  to_regclass('public.dockerhub_images') IS NOT NULL AS has_img,
                  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='dockerhub_images' AND column_name='topology') AS has_topology,
                  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='dockerhub_images' AND column_name='is_other') AS has_is_other`,
        );
        if (probe?.has_acc && probe?.has_img && probe?.has_topology && probe?.has_is_other) return;
      } catch {
        // Fallback to DDL creation when running with DDL-capable DB role (e.g. dev-preview)
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS dockerhub_accounts (
          member_id text PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
          username text NOT NULL UNIQUE,
          sealed_password text NOT NULL,
          sync_state text NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('synced', 'pending', 'error', 'revoked')),
          sync_error text,
          synced_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS dockerhub_images (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          repository text NOT NULL,
          tag text NOT NULL,
          status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published')),
          description text NOT NULL DEFAULT '',
          source_image text NOT NULL DEFAULT '',
          architecture text NOT NULL DEFAULT '',
          hardware_target text NOT NULL DEFAULT '',
          framework_stack text NOT NULL DEFAULT '',
          model_target text NOT NULL DEFAULT '',
          topology text NOT NULL DEFAULT '',
          task_ref text NOT NULL DEFAULT '',
          usage_notes text NOT NULL DEFAULT '',
          tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
          is_other boolean,
          digest text,
          size_bytes bigint,
          registry_created_at timestamptz,
          created_by text REFERENCES members(id),
          updated_by text REFERENCES members(id),
          version integer NOT NULL DEFAULT 1,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE(repository, tag)
        );
        ALTER TABLE dockerhub_images
          ADD COLUMN IF NOT EXISTS topology text NOT NULL DEFAULT '',
          ADD COLUMN IF NOT EXISTS is_other boolean;
        CREATE INDEX IF NOT EXISTS idx_dockerhub_images_status_updated ON dockerhub_images(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dockerhub_images_repo ON dockerhub_images(repository, tag);
        CREATE INDEX IF NOT EXISTS idx_dockerhub_images_is_other ON dockerhub_images(is_other);
      `);
    })().catch(err => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

export async function ensureMemberDockerHubAccount(memberId, { forceRotate = false } = {}) {
  await ensureDockerHubSchema();
  const cleanId = String(memberId || '').trim();
  ensure(USERNAME_RE.test(cleanId), 'INVALID_MEMBER_ID', `成员账号名 ${cleanId} 不符合 DockerHub 用户名规范`, 400);
  const member = await one('SELECT id, name, active FROM members WHERE id=$1', [cleanId]);
  ensure(member, 'NOT_FOUND', `未找到成员账号 ${cleanId}`, 404);

  const existing = await one('SELECT * FROM dockerhub_accounts WHERE member_id=$1', [cleanId]);
  let plainPassword;
  let row;

  if (!existing || forceRotate || existing.sync_state === 'revoked') {
    plainPassword = generateDockerHubPassword(20);
    const sealed = sealPassword(cleanId, plainPassword);
    row = await one(
      `INSERT INTO dockerhub_accounts(member_id, username, sealed_password, sync_state, sync_error, updated_at)
       VALUES($1, $1, $2, 'pending', NULL, now())
       ON CONFLICT(member_id) DO UPDATE
         SET sealed_password=EXCLUDED.sealed_password,
             sync_state='pending',
             sync_error=NULL,
             updated_at=now()
       RETURNING member_id, username, sync_state, sync_error, synced_at, created_at, updated_at`,
      [cleanId, sealed],
    );
  } else {
    if (existing.sync_state === 'synced') {
      return {
        member_id: existing.member_id,
        username: existing.username,
        sync_state: existing.sync_state,
        sync_error: null,
        synced_at: existing.synced_at,
        created: false,
      };
    }
    plainPassword = openPassword(cleanId, existing.sealed_password);
    row = existing;
  }

  const c = cfg();
  if (c.isMock) {
    const synced = await one(
      `UPDATE dockerhub_accounts SET sync_state='synced', sync_error=NULL, synced_at=now(), updated_at=now()
       WHERE member_id=$1 RETURNING member_id, username, sync_state, sync_error, synced_at`,
      [cleanId],
    );
    return { ...synced, created: !existing };
  }

  try {
    // Pass password ONLY on stdin to `htpasswd -iB` (never in argv/ps!)
    await execSsh(`sudo htpasswd -iB ${c.htpasswdPath} ${cleanId}`, `${plainPassword}\n`);
    const synced = await one(
      `UPDATE dockerhub_accounts SET sync_state='synced', sync_error=NULL, synced_at=now(), updated_at=now()
       WHERE member_id=$1 RETURNING member_id, username, sync_state, sync_error, synced_at`,
      [cleanId],
    );
    return { ...synced, created: !existing };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failed = await one(
      `UPDATE dockerhub_accounts SET sync_state='error', sync_error=$2, updated_at=now()
       WHERE member_id=$1 RETURNING member_id, username, sync_state, sync_error, synced_at`,
      [cleanId, errMsg.slice(0, 300)],
    );
    return { ...failed, created: !existing };
  }
}

export async function revokeMemberDockerHubAccount(memberId) {
  await ensureDockerHubSchema();
  const cleanId = String(memberId || '').trim();
  if (!USERNAME_RE.test(cleanId)) return { ok: false, skipped: true };
  const existing = await one('SELECT member_id, sync_state FROM dockerhub_accounts WHERE member_id=$1', [cleanId]);
  if (!existing) return { ok: true, skipped: true };
  const c = cfg();
  if (!c.isMock && c.sshHost && c.sshKeyPath) {
    try {
      await execSsh(`sudo htpasswd -D ${c.htpasswdPath} ${cleanId} || true`);
    } catch (err) {
      console.warn(`[dockerhub] revoke ${cleanId} ssh warning:`, err instanceof Error ? err.message : String(err));
    }
  }
  await db.query(
    `UPDATE dockerhub_accounts SET sync_state='revoked', sync_error=NULL, updated_at=now() WHERE member_id=$1`,
    [cleanId],
  );
  return { ok: true, member_id: cleanId };
}

export async function provisionAllActiveMembersDockerHub(actor = null, { forceRotate = false } = {}) {
  if (actor) orgAdmin(actor);
  await ensureDockerHubSchema();
  const members = await many(`SELECT id, name FROM members WHERE active ORDER BY id`);
  const summary = { total: members.length, synced: 0, created: 0, errors: [] };
  for (const m of members) {
    if (!USERNAME_RE.test(String(m.id || ''))) continue;
    const res = await ensureMemberDockerHubAccount(m.id, { forceRotate });
    if (res.sync_state === 'synced') {
      summary.synced++;
      if (res.created) summary.created++;
    } else {
      summary.errors.push({ member_id: m.id, error: res.sync_error || 'sync failed' });
    }
  }
  return summary;
}

async function resolveRegistryAuthHeader(actor = null) {
  const c = cfg();
  if (c.adminUser && c.adminPassword) {
    return 'Basic ' + Buffer.from(`${c.adminUser}:${c.adminPassword}`).toString('base64');
  }
  if (actor?.id) {
    const acc = await one(`SELECT username, sealed_password, sync_state FROM dockerhub_accounts WHERE member_id=$1`, [actor.id]);
    if (acc && acc.sync_state === 'synced') {
      const pw = openPassword(actor.id, acc.sealed_password);
      return 'Basic ' + Buffer.from(`${acc.username}:${pw}`).toString('base64');
    }
  }
  const anyAcc = await one(`SELECT member_id, username, sealed_password FROM dockerhub_accounts WHERE sync_state='synced' LIMIT 1`);
  if (anyAcc) {
    const pw = openPassword(anyAcc.member_id, anyAcc.sealed_password);
    return 'Basic ' + Buffer.from(`${anyAcc.username}:${pw}`).toString('base64');
  }
  return null;
}

async function fetchRegistryJson(url, authHeader, accept = null, timeoutMs = 8000) {
  const headers = {};
  if (authHeader) headers.Authorization = authHeader;
  if (accept) headers.Accept = accept;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, headers: res.headers, json: body };
  } finally {
    clearTimeout(timer);
  }
}

async function inspectTagManifest(baseUrl, repo, tag, authHeader) {
  const accept = [
    'application/vnd.docker.distribution.manifest.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.index.v1+json',
  ].join(', ');
  const mRes = await fetchRegistryJson(`${baseUrl}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, authHeader, accept, 8000);
  if (!mRes.ok || !mRes.json) {
    return { digest: null, size_bytes: null, architecture: '', registry_created_at: null };
  }
  const digest = mRes.headers.get('docker-content-digest') || null;
  let manifest = mRes.json;
  let arch = '';

  // Handle multi-arch manifest list / OCI index by resolving the first real platform manifest
  if (Array.isArray(manifest.manifests) && manifest.manifests.length > 0) {
    const nonAttest = manifest.manifests.filter(x => x?.platform?.architecture && x.platform.architecture !== 'unknown');
    const arches = [...new Set(nonAttest.map(x => String(x.platform.architecture)))];
    arch = arches.join('/');
    const pick = nonAttest[0] || manifest.manifests[0];
    if (pick?.digest) {
      const sub = await fetchRegistryJson(`${baseUrl}/v2/${repo}/manifests/${encodeURIComponent(pick.digest)}`, authHeader, accept, 6000);
      if (sub.ok && sub.json) manifest = sub.json;
    }
  }

  let sizeBytes = 0;
  if (Array.isArray(manifest.layers)) {
    for (const l of manifest.layers) {
      if (Number.isFinite(Number(l?.size))) sizeBytes += Number(l.size);
    }
  }
  if (Number.isFinite(Number(manifest.config?.size))) {
    sizeBytes += Number(manifest.config.size);
  }

  let createdAt = null;
  if (manifest.config?.digest) {
    const cfgRes = await fetchRegistryJson(`${baseUrl}/v2/${repo}/blobs/${encodeURIComponent(manifest.config.digest)}`, authHeader, null, 6000).catch(() => null);
    if (cfgRes?.ok && cfgRes.json) {
      if (!arch && cfgRes.json.architecture) arch = String(cfgRes.json.architecture);
      if (cfgRes.json.created && !Number.isNaN(Date.parse(cfgRes.json.created))) {
        createdAt = new Date(cfgRes.json.created).toISOString();
      }
    }
  }

  return {
    digest,
    size_bytes: sizeBytes > 0 ? sizeBytes : null,
    architecture: arch,
    registry_created_at: createdAt,
  };
}

async function fetchLiveRegistryCatalog(actor, { forceRefresh = false } = {}) {
  const c = cfg();
  if (c.isMock) {
    return {
      reachable: true,
      error: null,
      items: [...mockRegistryTags.values()],
    };
  }
  const now = Date.now();
  if (!forceRefresh && catalogCache.items && (now - catalogCache.at) < CATALOG_CACHE_TTL_MS) {
    return { reachable: catalogCache.reachable, error: catalogCache.error, items: catalogCache.items };
  }
  const authHeader = await resolveRegistryAuthHeader(actor);
  if (!authHeader) {
    return { reachable: false, error: '尚未配置私有 DockerHub 访问凭据', items: [] };
  }
  const baseUrl = `${c.registryScheme}://${c.registryHost}`;
  try {
    const catRes = await fetchRegistryJson(`${baseUrl}/v2/_catalog?n=500`, authHeader, null, 8000);
    if (!catRes.ok || !catRes.json) {
      const msg = `私有 DockerHub 目录查询失败 (HTTP ${catRes.status})`;
      catalogCache = { at: now, items: [], error: msg, reachable: false };
      return { reachable: false, error: msg, items: [] };
    }
    const repos = Array.isArray(catRes.json.repositories) ? catRes.json.repositories : [];
    const items = [];
    for (const repo of repos) {
      const tagRes = await fetchRegistryJson(`${baseUrl}/v2/${repo}/tags/list`, authHeader, null, 8000).catch(() => null);
      const tags = Array.isArray(tagRes?.json?.tags) ? tagRes.json.tags : [];
      for (const tag of tags) {
        const meta = await inspectTagManifest(baseUrl, repo, tag, authHeader).catch(() => ({
          digest: null,
          size_bytes: null,
          architecture: '',
          registry_created_at: null,
        }));
        items.push({
          repository: String(repo),
          tag: String(tag),
          ...meta,
        });
      }
    }
    catalogCache = { at: now, items, error: null, reachable: true };
    return { reachable: true, error: null, items };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    catalogCache = { at: now, items: [], error: msg.slice(0, 200), reachable: false };
    return { reachable: false, error: msg.slice(0, 200), items: [] };
  }
}

export function mockPushTagForTest({ repository, tag, digest = null, size_bytes = 256_000_000, architecture = 'arm64' }) {
  if (process.env.HUB_DOCKERHUB_MOCK !== '1') return false;
  const key = `${repository}:${tag}`;
  mockRegistryTags.set(key, {
    repository,
    tag,
    digest: digest || `sha256:${randomBytes(32).toString('hex')}`,
    size_bytes,
    architecture,
    registry_created_at: new Date().toISOString(),
  });
  return true;
}

export function normalizeRepoAndTag(rawRepo, rawTag) {
  const c = cfg();
  let repo = String(rawRepo || '').trim().toLowerCase();
  // Strip registry host prefix if user pasted full image URL
  const hostPrefix = `${c.registryHost.toLowerCase()}/`;
  if (repo.startsWith(hostPrefix)) repo = repo.slice(hostPrefix.length);
  repo = repo.replace(/^\/+|\/+$/g, '');
  let tag = String(rawTag || '').trim();
  if (!tag && repo.includes(':')) {
    const idx = repo.lastIndexOf(':');
    tag = repo.slice(idx + 1).trim();
    repo = repo.slice(0, idx).trim();
  }
  ensure(repo.length >= 1 && repo.length <= 128 && REPO_RE.test(repo),
    'INVALID_REPOSITORY', '镜像名称仅支持小写字母、数字及 / . _ -（例如 deepinfer-ascend 或 team/vllm-ascend）', 400);
  ensure(tag.length >= 1 && tag.length <= 128 && TAG_RE.test(tag),
    'INVALID_TAG', 'Tag 名称仅支持字母、数字及 . _ -（例如 20261218-r1 或 latest）', 400);
  return { repository: repo, tag };
}

function buildShellLoginAndPull(registryHost, username, password, repository, tag) {
  const imageRef = `${registryHost}/${repository}:${tag}`;
  const command = `echo '${password}' | docker login ${registryHost} -u ${username} --password-stdin && docker pull ${imageRef}`;
  return { imageRef, command };
}

function buildShellLoginAndPush(registryHost, username, password, repository, tag, sourceImage = '') {
  const imageRef = `${registryHost}/${repository}:${tag}`;
  const src = String(sourceImage || '').trim();
  const safeSrc = src && !/['"`$;&|<>\\\n\r]/.test(src) ? src : '<本地源镜像名:本地Tag>';
  const command = `echo '${password}' | docker login ${registryHost} -u ${username} --password-stdin && docker tag ${safeSrc} ${imageRef} && docker push ${imageRef}`;
  return { imageRef, command, sourcePlaceholder: !src };
}

async function resolveMyCredsForCommand(actor) {
  ensure(actor?.id, 'UNAUTHENTICATED', '请先登录 AgentMesh', 401);
  let acc = await one(`SELECT * FROM dockerhub_accounts WHERE member_id=$1`, [actor.id]);
  if (!acc || acc.sync_state !== 'synced') {
    await ensureMemberDockerHubAccount(actor.id);
    acc = await one(`SELECT * FROM dockerhub_accounts WHERE member_id=$1`, [actor.id]);
  }
  ensure(acc && acc.sync_state === 'synced', 'DOCKERHUB_ACCOUNT_NOT_READY',
    `您的私有 DockerHub 账号尚未同步完成（${acc?.sync_error || '请稍后重试或联系管理员同步'}）`, 503);
  const password = openPassword(actor.id, acc.sealed_password);
  return { username: acc.username, password };
}

export async function listDockerHubBoard(actor, { query = '', status = '', refresh = false } = {}) {
  await ensureDockerHubSchema();
  const c = cfg();

  // Auto-ensure caller has a personal DockerHub account on first visit (never blocks if registry SSH fails)
  let myAcc = await one(
    `SELECT member_id, username, sync_state, sync_error, synced_at FROM dockerhub_accounts WHERE member_id=$1`,
    [actor.id],
  );
  if (!myAcc && USERNAME_RE.test(String(actor.id || ''))) {
    myAcc = await ensureMemberDockerHubAccount(actor.id).catch(() => null);
  }

  const live = await fetchLiveRegistryCatalog(actor, { forceRefresh: Boolean(refresh) });
  const liveMap = new Map(live.items.map(it => [`${it.repository}:${it.tag}`, it]));

  // Reconcile DB rows with live registry: promote pending -> published as soon as tag appears!
  const dbRows = await many(
    `SELECT i.*, cm.name AS created_by_name, um.name AS updated_by_name
     FROM dockerhub_images i
     LEFT JOIN members cm ON cm.id = i.created_by
     LEFT JOIN members um ON um.id = i.updated_by
     ORDER BY i.updated_at DESC`,
  );

  const promotedUpdates = [];
  for (const r of dbRows) {
    const key = `${r.repository}:${r.tag}`;
    const hit = liveMap.get(key);
    if (hit) {
      const needsUpdate = r.status !== 'published'
        || (hit.digest && r.digest !== hit.digest)
        || (hit.size_bytes && Number(r.size_bytes || 0) !== Number(hit.size_bytes))
        || (!r.architecture && hit.architecture)
        || (hit.registry_created_at && !r.registry_created_at);
      if (needsUpdate) {
        promotedUpdates.push({
          id: r.id,
          digest: hit.digest || r.digest,
          size_bytes: hit.size_bytes ?? r.size_bytes,
          architecture: r.architecture || hit.architecture || '',
          registry_created_at: hit.registry_created_at || r.registry_created_at,
        });
        r.status = 'published';
        r.digest = hit.digest || r.digest;
        r.size_bytes = hit.size_bytes ?? r.size_bytes;
        if (!r.architecture && hit.architecture) r.architecture = hit.architecture;
        if (hit.registry_created_at && !r.registry_created_at) r.registry_created_at = hit.registry_created_at;
      }
    }
  }
  if (promotedUpdates.length > 0) {
    await transaction(async cx => {
      for (const u of promotedUpdates) {
        await cx.query(
          `UPDATE dockerhub_images
           SET status='published', digest=$2, size_bytes=$3, architecture=$4,
               registry_created_at=COALESCE($5::timestamptz, registry_created_at), updated_at=now()
           WHERE id=$1`,
          [u.id, u.digest, u.size_bytes, u.architecture, u.registry_created_at],
        );
      }
    }).catch(() => {});
  }

  const dbByKey = new Map(dbRows.map(r => [`${r.repository}:${r.tag}`, r]));
  // Track repo-level explicit visibility preference when all explicit rows of a repo agree
  const repoExplicitSet = new Map();
  for (const r of dbRows) {
    if (typeof r.is_other !== 'boolean') continue;
    let s = repoExplicitSet.get(r.repository);
    if (!s) {
      s = new Set();
      repoExplicitSet.set(r.repository, s);
    }
    s.add(r.is_other);
  }
  const resolveRowIsOther = (repo, explicitFlag) => {
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    const repoSet = repoExplicitSet.get(repo);
    if (repoSet && repoSet.size === 1) return [...repoSet][0];
    return isDefaultOtherRepo(repo);
  };

  const combined = [];

  for (const r of dbRows) {
    const key = `${r.repository}:${r.tag}`;
    const inRegistry = liveMap.has(key);
    const normalizedTags = normalizeDockerLabels(r.tags_json);
    const isOther = resolveRowIsOther(r.repository, r.is_other);
    combined.push({
      id: r.id,
      repository: r.repository,
      tag: r.tag,
      image_ref: `${c.registryHost}/${r.repository}:${r.tag}`,
      status: inRegistry ? 'published' : r.status,
      in_registry: inRegistry,
      description: r.description || '',
      source_image: r.source_image || '',
      architecture: r.architecture || '',
      hardware_target: r.hardware_target || '',
      framework_stack: r.framework_stack || '',
      model_target: r.model_target || '',
      topology: r.topology || '',
      task_ref: r.task_ref || '',
      usage_notes: r.usage_notes || '',
      tags: normalizedTags,
      is_other: isOther,
      is_other_override: typeof r.is_other === 'boolean' ? r.is_other : null,
      digest: r.digest || null,
      size_bytes: r.size_bytes != null ? Number(r.size_bytes) : null,
      registry_created_at: r.registry_created_at || null,
      created_by: r.created_by || null,
      created_by_name: r.created_by_name || r.created_by || null,
      updated_by: r.updated_by || null,
      updated_by_name: r.updated_by_name || r.updated_by || null,
      version: Number(r.version || 1),
      created_at: r.created_at,
      updated_at: r.updated_at,
    });
  }

  // Append live registry tags that haven't been manually configured in AgentMesh yet
  for (const [key, hit] of liveMap.entries()) {
    if (dbByKey.has(key)) continue;
    const isOther = resolveRowIsOther(hit.repository, null);
    combined.push({
      id: null,
      repository: hit.repository,
      tag: hit.tag,
      image_ref: `${c.registryHost}/${hit.repository}:${hit.tag}`,
      status: 'published',
      in_registry: true,
      description: '',
      source_image: '',
      architecture: hit.architecture || '',
      hardware_target: '',
      framework_stack: '',
      model_target: '',
      topology: '',
      task_ref: '',
      usage_notes: '',
      tags: [],
      is_other: isOther,
      is_other_override: null,
      digest: hit.digest || null,
      size_bytes: hit.size_bytes != null ? Number(hit.size_bytes) : null,
      registry_created_at: hit.registry_created_at || null,
      created_by: null,
      created_by_name: null,
      updated_by: null,
      updated_by_name: null,
      version: 0,
      created_at: hit.registry_created_at || null,
      updated_at: hit.registry_created_at || null,
    });
  }

  // Auto-inherit description, usage notes, env config & tags from the latest configured previous version
  // for images pushed directly to the private registry without filling out Web submit metadata!
  applyAutoInheritanceToSyncedImages(combined);

  // Sort: pending submissions first, then most recent commit/update/build time & version descending
  combined.sort((a, b) => {
    const cmp = compareDockerImageVersions(a, b);
    if (cmp !== 0) return cmp;
    return `${a.repository}:${a.tag}`.localeCompare(`${b.repository}:${b.tag}`);
  });

  const q = String(query || '').trim().toLowerCase();
  const stFilter = String(status || '').trim().toLowerCase();
  const filtered = combined.filter(item => {
    if (stFilter && stFilter !== 'all' && item.status !== stFilter) return false;
    if (!q) return true;
    const hay = [
      item.repository,
      item.tag,
      item.description,
      item.architecture,
      item.hardware_target,
      item.framework_stack,
      item.model_target,
      item.topology,
      item.task_ref,
      item.usage_notes,
      item.created_by_name,
      ...extractLabelSearchTexts(item.tags),
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });

  const accountSummary = ['owner', 'admin'].includes(actor.role)
    ? await one(`SELECT count(*)::int AS total, count(*) FILTER (WHERE sync_state='synced')::int AS synced, count(*) FILTER (WHERE sync_state IN ('pending','error'))::int AS unsynced FROM dockerhub_accounts`)
    : null;

  return {
    registry_host: c.registryHost,
    registry_reachable: live.reachable,
    registry_error: live.error,
    my_account: myAcc ? {
      username: myAcc.username,
      sync_state: myAcc.sync_state,
      sync_error: myAcc.sync_error || null,
      synced_at: myAcc.synced_at || null,
    } : null,
    account_summary: accountSummary,
    default_description_template: DEFAULT_IMAGE_DESCRIPTION_TEMPLATE,
    default_usage_notes_template: DEFAULT_IMAGE_USAGE_NOTES_TEMPLATE,
    stats: {
      total: combined.length,
      primary_count: combined.filter(x => !x.is_other).length,
      other_count: combined.filter(x => x.is_other).length,
      published: combined.filter(x => x.status === 'published').length,
      pending: combined.filter(x => x.status === 'pending').length,
      repositories_count: new Set(combined.map(x => x.repository)).size,
    },
    images: filtered,
  };
}

// Fast DB-backed summary for /overview (zero blocking external registry calls; shows ONLY latest version per image series, identical to DockerHub board)
export async function overviewDockerHubSummary(cx = db, { limit = 16 } = {}) {
  await ensureDockerHubSchema();
  const c = cfg();
  const dbRows = await many(
    `SELECT i.id, i.repository, i.tag, i.status, i.architecture, i.hardware_target,
            i.framework_stack, i.model_target, i.topology, i.task_ref, i.tags_json,
            i.is_other, i.digest, i.size_bytes, i.registry_created_at, i.created_at, i.updated_at,
            left(regexp_replace(coalesce(i.description, ''), E'[\\r\\n]+', ' ', 'g'), 240) AS description_preview,
            m.name AS created_by_name, u.name AS updated_by_name
     FROM dockerhub_images i
     LEFT JOIN members m ON m.id = i.created_by
     LEFT JOIN members u ON u.id = i.updated_by
     ORDER BY COALESCE(i.updated_at, i.registry_created_at, i.created_at) DESC`,
    [],
    cx,
  );

  const repoExplicitSet = new Map();
  for (const r of dbRows) {
    if (typeof r.is_other !== 'boolean') continue;
    let s = repoExplicitSet.get(r.repository);
    if (!s) {
      s = new Set();
      repoExplicitSet.set(r.repository, s);
    }
    s.add(r.is_other);
  }
  const resolveIsOther = (repo, explicitFlag) => {
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    const repoSet = repoExplicitSet.get(repo);
    if (repoSet && repoSet.size === 1) return [...repoSet][0];
    return isDefaultOtherRepo(repo);
  };

  const seen = new Set();
  const primary = [];
  let otherCount = 0;

  for (const r of dbRows) {
    const key = `${r.repository}:${r.tag}`;
    seen.add(key);
    if (resolveIsOther(r.repository, r.is_other)) {
      otherCount += 1;
      continue;
    }
    primary.push({
      id: r.id,
      repository: r.repository,
      tag: r.tag,
      image_ref: `${c.registryHost}/${r.repository}:${r.tag}`,
      status: r.status || 'published',
      architecture: r.architecture || '',
      hardware_target: r.hardware_target || '',
      framework_stack: r.framework_stack || '',
      model_target: r.model_target || '',
      topology: r.topology || '',
      task_ref: r.task_ref || '',
      tags: normalizeDockerLabels(r.tags_json),
      description_preview: String(r.description_preview || '').replace(/^#+\s*/g, '').replace(/\s+/g, ' ').trim(),
      digest: r.digest || null,
      size_bytes: r.size_bytes != null ? Number(r.size_bytes) : null,
      registry_created_at: r.registry_created_at || null,
      created_by_name: r.created_by_name || null,
      updated_by_name: r.updated_by_name || r.created_by_name || null,
      created_at: r.created_at || null,
      updated_at: r.updated_at || r.registry_created_at || r.created_at || null,
    });
  }

  const cachedLive = c.isMock ? [...mockRegistryTags.values()] : (Array.isArray(catalogCache.items) ? catalogCache.items : []);
  for (const hit of cachedLive) {
    const key = `${hit.repository}:${hit.tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (resolveIsOther(hit.repository, null)) {
      otherCount += 1;
      continue;
    }
    primary.push({
      id: null,
      repository: hit.repository,
      tag: hit.tag,
      image_ref: `${c.registryHost}/${hit.repository}:${hit.tag}`,
      status: 'published',
      architecture: hit.architecture || '',
      hardware_target: '',
      framework_stack: '',
      model_target: '',
      topology: '',
      task_ref: '',
      tags: [],
      description_preview: '',
      digest: hit.digest || null,
      size_bytes: hit.size_bytes != null ? Number(hit.size_bytes) : null,
      registry_created_at: hit.registry_created_at || null,
      created_by_name: null,
      updated_by_name: null,
      created_at: hit.registry_created_at || null,
      updated_at: hit.registry_created_at || null,
    });
  }

  applyAutoInheritanceToSyncedImages(primary);

  const groups = groupDockerImagesByRepo(primary);
  const latestItems = groups.slice(0, Math.max(1, limit)).map(g => ({
    ...g.latest,
    series_key: g.key,
    version_count: g.all.length,
    history_count: g.history.length,
  }));

  return {
    registry_host: c.registryHost,
    total_repos: groups.length,
    total_versions: primary.length,
    other_count: otherCount,
    items: latestItems,
  };
}

export async function submitDockerHubImage(actor, input) {
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员无权登记 Docker 镜像提交', 403);
  await ensureDockerHubSchema();
  const c = cfg();
  const { repository, tag } = normalizeRepoAndTag(input.repository, input.tag);

  // Check whether this repo:tag already exists in live registry
  const live = await fetchLiveRegistryCatalog(actor, { forceRefresh: false });
  const liveHit = live.items.find(x => x.repository === repository && x.tag === tag) || null;
  const initialStatus = liveHit ? 'published' : 'pending';

  const submitTags = normalizeDockerLabels(input.tags);
  const submitIsOther = typeof input.is_other === 'boolean' ? input.is_other : null;
  const row = await one(
    `INSERT INTO dockerhub_images(
       repository, tag, status, description, source_image, architecture,
       hardware_target, framework_stack, model_target, topology, task_ref, usage_notes,
       tags_json, is_other, digest, size_bytes, registry_created_at, created_by, updated_by
     ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18, $18)
     ON CONFLICT(repository, tag) DO UPDATE SET
       status = CASE WHEN dockerhub_images.status = 'published' OR EXCLUDED.status = 'published' THEN 'published' ELSE 'pending' END,
       description = EXCLUDED.description,
       source_image = EXCLUDED.source_image,
       architecture = CASE WHEN EXCLUDED.architecture <> '' THEN EXCLUDED.architecture ELSE dockerhub_images.architecture END,
       hardware_target = EXCLUDED.hardware_target,
       framework_stack = EXCLUDED.framework_stack,
       model_target = EXCLUDED.model_target,
       topology = EXCLUDED.topology,
       task_ref = EXCLUDED.task_ref,
       usage_notes = EXCLUDED.usage_notes,
       tags_json = EXCLUDED.tags_json,
       is_other = COALESCE(EXCLUDED.is_other, dockerhub_images.is_other),
       digest = COALESCE(EXCLUDED.digest, dockerhub_images.digest),
       size_bytes = COALESCE(EXCLUDED.size_bytes, dockerhub_images.size_bytes),
       registry_created_at = COALESCE(EXCLUDED.registry_created_at, dockerhub_images.registry_created_at),
       updated_by = $18,
       version = dockerhub_images.version + 1,
       updated_at = now()
     RETURNING *`,
    [
      repository,
      tag,
      initialStatus,
      String(input.description || '').trim(),
      String(input.source_image || '').trim(),
      String(input.architecture || liveHit?.architecture || '').trim(),
      String(input.hardware_target || '').trim(),
      String(input.framework_stack || '').trim(),
      String(input.model_target || '').trim(),
      String(input.topology || '').trim(),
      String(input.task_ref || '').trim(),
      String(input.usage_notes || '').trim(),
      json(submitTags),
      submitIsOther,
      liveHit?.digest || null,
      liveHit?.size_bytes ?? null,
      liveHit?.registry_created_at || null,
      actor.id,
    ],
  );

  const creds = await resolveMyCredsForCommand(actor);
  const { imageRef, command, sourcePlaceholder } = buildShellLoginAndPush(
    c.registryHost,
    creds.username,
    creds.password,
    repository,
    tag,
    row.source_image,
  );

  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, 'dockerhub_image_submit', $2, 'committed')`,
    [actor.id, `${repository}:${tag}`],
  ).catch(() => {});

  return {
    image: {
      ...row,
      image_ref: imageRef,
      tags: normalizeDockerLabels(row.tags_json),
      is_other: typeof row.is_other === 'boolean' ? row.is_other : isDefaultOtherRepo(repository),
      is_other_override: typeof row.is_other === 'boolean' ? row.is_other : null,
      auto_inherited: false,
      inherited_from_tag: null,
      inherited_from_ref: null,
      inherited_from_author: null,
    },
    username: creds.username,
    registry_host: c.registryHost,
    image_ref: imageRef,
    push_command: command,
    source_placeholder: sourcePlaceholder,
  };
}

const MANIFEST_ACCEPT_HEADER = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
].join(', ');

async function fetchRegistryRaw(url, { method = 'GET', authHeader = null, headers = {}, body = undefined, timeoutMs = 15_000 } = {}) {
  const reqHeaders = { ...headers };
  if (authHeader) reqHeaders.Authorization = authHeader;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers: reqHeaders, body, signal: controller.signal });
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: res.ok, status: res.status, headers: res.headers, buf };
  } finally {
    clearTimeout(timer);
  }
}

async function mountBlobCrossRepo(baseUrl, authHeader, fromRepo, toRepo, digest) {
  if (!digest || fromRepo === toRepo) return;
  const headRes = await fetchRegistryRaw(`${baseUrl}/v2/${toRepo}/blobs/${encodeURIComponent(digest)}`, {
    method: 'HEAD',
    authHeader,
    timeoutMs: 8000,
  });
  if (headRes.ok) return;
  const mountRes = await fetchRegistryRaw(
    `${baseUrl}/v2/${toRepo}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(fromRepo)}`,
    { method: 'POST', authHeader, timeoutMs: 15_000 },
  );
  if (mountRes.status === 201) return;
  // Some registries return 202 if mount fell back to empty upload session; verify HEAD
  const recheck = await fetchRegistryRaw(`${baseUrl}/v2/${toRepo}/blobs/${encodeURIComponent(digest)}`, {
    method: 'HEAD',
    authHeader,
    timeoutMs: 8000,
  });
  if (!recheck.ok) {
    throw new HubError('REGISTRY_RENAME_FAILED', `跨仓库零拷贝挂载层 ${digest.slice(0, 19)} 失败 (HTTP ${mountRes.status})`, 502);
  }
}

async function mountManifestTreeCrossRepo(baseUrl, authHeader, fromRepo, toRepo, manifestBuf) {
  if (fromRepo === toRepo) return;
  let parsed = null;
  try {
    parsed = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new HubError('REGISTRY_RENAME_FAILED', '源镜像 Manifest 解析失败，无法跨仓库迁移', 502);
  }
  // If multi-arch manifest list / OCI index, mount and PUT each child manifest first
  if (Array.isArray(parsed.manifests) && parsed.manifests.length > 0) {
    for (const child of parsed.manifests) {
      if (!child?.digest) continue;
      const childRes = await fetchRegistryRaw(`${baseUrl}/v2/${fromRepo}/manifests/${encodeURIComponent(child.digest)}`, {
        method: 'GET',
        authHeader,
        headers: { Accept: MANIFEST_ACCEPT_HEADER },
        timeoutMs: 15_000,
      });
      if (!childRes.ok) {
        throw new HubError('REGISTRY_RENAME_FAILED', `读取多架构子 Manifest ${child.digest.slice(0, 19)} 失败 (HTTP ${childRes.status})`, 502);
      }
      await mountManifestTreeCrossRepo(baseUrl, authHeader, fromRepo, toRepo, childRes.buf);
      const childCt = childRes.headers.get('content-type') || child.mediaType || 'application/vnd.docker.distribution.manifest.v2+json';
      const putChild = await fetchRegistryRaw(`${baseUrl}/v2/${toRepo}/manifests/${encodeURIComponent(child.digest)}`, {
        method: 'PUT',
        authHeader,
        headers: { 'Content-Type': childCt },
        body: childRes.buf,
        timeoutMs: 20_000,
      });
      if (!putChild.ok) {
        throw new HubError('REGISTRY_RENAME_FAILED', `写入多架构子 Manifest 失败 (HTTP ${putChild.status})`, 502);
      }
    }
    return;
  }
  const digests = [...new Set([
    parsed.config?.digest,
    ...(Array.isArray(parsed.layers) ? parsed.layers.map(l => l?.digest) : []),
  ].filter(Boolean))];
  for (const d of digests) {
    await mountBlobCrossRepo(baseUrl, authHeader, fromRepo, toRepo, String(d));
  }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

async function removeRegistryTagPointerOnly(oldRepo, oldTag) {
  const c = cfg();
  ensure(REPO_RE.test(oldRepo) && !oldRepo.includes('..'), 'INVALID_REPOSITORY', '非法的源镜像仓库名', 400);
  ensure(TAG_RE.test(oldTag) && !oldTag.includes('..'), 'INVALID_TAG', '非法的源 Tag 名', 400);
  const reposRoot = `${c.storageRoot}/docker/registry/v2/repositories`;
  const repoDir = `${reposRoot}/${oldRepo}`;
  const tagsRoot = `${repoDir}/_manifests/tags`;
  const tagDir = `${tagsRoot}/${oldTag}`;
  // Strictly remove ONLY the old tag directory (never touches blobs or sibling tags sharing the same digest like `latest`!).
  // Clean empty parent repo directory ONLY when no tags and no nested child repos remain.
  const cmd = `set -e; sudo rm -rf -- ${shellSingleQuote(tagDir)}; if [ -d ${shellSingleQuote(tagsRoot)} ] && [ -z "$(sudo ls -A ${shellSingleQuote(tagsRoot)} 2>/dev/null)" ]; then CHILD_REPOS=$(sudo find ${shellSingleQuote(repoDir)} -mindepth 1 -maxdepth 1 ! -name '_*' 2>/dev/null | wc -l | tr -d ' '); if [ "$CHILD_REPOS" = "0" ]; then sudo rm -rf -- ${shellSingleQuote(repoDir)}; fi; fi`;
  await execSsh(cmd, null, 15_000);
}

async function renameRegistryImageTag(actor, oldRepo, oldTag, newRepo, newTag) {
  const c = cfg();
  if (c.isMock) {
    const oldKey = `${oldRepo}:${oldTag}`;
    const newKey = `${newRepo}:${newTag}`;
    if (!mockRegistryTags.has(oldKey)) return { renamed: false, liveHit: null };
    ensure(!mockRegistryTags.has(newKey), 'IMAGE_TAG_EXISTS', `私有仓库中已存在 ${newRepo}:${newTag}，请更换未占用的名称或 Tag`, 409);
    const prev = mockRegistryTags.get(oldKey);
    const next = { ...prev, repository: newRepo, tag: newTag };
    mockRegistryTags.set(newKey, next);
    mockRegistryTags.delete(oldKey);
    catalogCache = { at: 0, items: null, error: null, reachable: false };
    return { renamed: true, liveHit: next };
  }

  const authHeader = await resolveRegistryAuthHeader(actor);
  const baseUrl = `${c.registryScheme}://${c.registryHost}`;

  // 1. Check destination does not already exist on live registry
  const dstHead = await fetchRegistryRaw(`${baseUrl}/v2/${newRepo}/manifests/${encodeURIComponent(newTag)}`, {
    method: 'HEAD',
    authHeader,
    headers: { Accept: MANIFEST_ACCEPT_HEADER },
    timeoutMs: 8000,
  });
  ensure(!dstHead.ok, 'IMAGE_TAG_EXISTS', `私有仓库中已存在 ${newRepo}:${newTag}，请更换未占用的名称或 Tag`, 409);

  // 2. Fetch exact raw manifest bytes + Content-Type from oldRepo:oldTag
  const srcGet = await fetchRegistryRaw(`${baseUrl}/v2/${oldRepo}/manifests/${encodeURIComponent(oldTag)}`, {
    method: 'GET',
    authHeader,
    headers: { Accept: MANIFEST_ACCEPT_HEADER },
    timeoutMs: 15_000,
  });
  if (srcGet.status === 404) {
    return { renamed: false, liveHit: null };
  }
  ensure(srcGet.ok && srcGet.buf.length > 0, 'REGISTRY_RENAME_FAILED', `读取原镜像 ${oldRepo}:${oldTag} Manifest 失败 (HTTP ${srcGet.status})`, 502);
  const contentType = srcGet.headers.get('content-type') || 'application/vnd.docker.distribution.manifest.v2+json';
  const sourceDigest = srcGet.headers.get('docker-content-digest') || null;

  // 3. Cross-repository zero-copy blob mounting if repository changed
  if (oldRepo !== newRepo) {
    await mountManifestTreeCrossRepo(baseUrl, authHeader, oldRepo, newRepo, srcGet.buf);
  }

  // 4. Write new tag manifest via standard Registry v2 PUT
  const dstPut = await fetchRegistryRaw(`${baseUrl}/v2/${newRepo}/manifests/${encodeURIComponent(newTag)}`, {
    method: 'PUT',
    authHeader,
    headers: { 'Content-Type': contentType },
    body: srcGet.buf,
    timeoutMs: 20_000,
  });
  ensure(dstPut.ok, 'REGISTRY_RENAME_FAILED', `向私有仓库写入新 Tag ${newRepo}:${newTag} 失败 (HTTP ${dstPut.status})`, 502);

  // 5. Verify new tag is live & readable BEFORE removing old tag pointer!
  const verifyHead = await fetchRegistryRaw(`${baseUrl}/v2/${newRepo}/manifests/${encodeURIComponent(newTag)}`, {
    method: 'HEAD',
    authHeader,
    headers: { Accept: MANIFEST_ACCEPT_HEADER },
    timeoutMs: 8000,
  });
  ensure(verifyHead.ok, 'REGISTRY_RENAME_FAILED', `新 Tag ${newRepo}:${newTag} 写入后校验未通过 (HTTP ${verifyHead.status})，已保留原 Tag`, 502);
  const newDigest = verifyHead.headers.get('docker-content-digest') || sourceDigest;

  // 6. Safely delete ONLY the old tag directory (never touches blobs or sibling tags sharing the same digest!)
  try {
    await removeRegistryTagPointerOnly(oldRepo, oldTag);
  } catch (sshErr) {
    throw new HubError(
      'REGISTRY_OLD_TAG_CLEANUP_FAILED',
      `新 Tag ${newRepo}:${newTag} 已创建成功，但清理旧 Tag ${oldRepo}:${oldTag} 失败：${sshErr instanceof Error ? sshErr.message : String(sshErr)}`,
      502,
    );
  }

  catalogCache = { at: 0, items: null, error: null, reachable: false };
  const inspected = await inspectTagManifest(baseUrl, newRepo, newTag, authHeader).catch(() => ({
    digest: newDigest,
    size_bytes: null,
    architecture: '',
    registry_created_at: null,
  }));
  return {
    renamed: true,
    liveHit: {
      repository: newRepo,
      tag: newTag,
      digest: inspected.digest || newDigest,
      size_bytes: inspected.size_bytes,
      architecture: inspected.architecture,
      registry_created_at: inspected.registry_created_at,
    },
  };
}

export async function saveDockerHubImageConfig(actor, input) {
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员无权编辑镜像配置', 403);
  await ensureDockerHubSchema();
  const c = cfg();
  const { repository, tag } = normalizeRepoAndTag(input.repository, input.tag);
  const hasOrig = Boolean(String(input.original_repository || '').trim() && String(input.original_tag || '').trim());
  const orig = hasOrig ? normalizeRepoAndTag(input.original_repository, input.original_tag) : { repository, tag };
  const isRename = orig.repository !== repository || orig.tag !== tag;

  const origRow = await one(`SELECT * FROM dockerhub_images WHERE repository=$1 AND tag=$2`, [orig.repository, orig.tag]);
  if (origRow && input.expected_version != null) {
    ensure(Number(origRow.version) === Number(input.expected_version),
      'VERSION_CONFLICT', '该镜像配置已被其他成员更新，请刷新后重新编辑', 409);
  }

  if (isRename) {
    const conflictRow = await one(`SELECT id FROM dockerhub_images WHERE repository=$1 AND tag=$2`, [repository, tag]);
    ensure(!conflictRow, 'IMAGE_TAG_EXISTS', `目标镜像 ${repository}:${tag} 已存在，请更换未占用的名称或 Tag`, 409);
  }

  let registryRenamed = false;
  let liveHit = null;
  if (isRename) {
    const liveBefore = await fetchLiveRegistryCatalog(actor, { forceRefresh: true });
    if (!liveBefore.reachable && (!origRow || origRow.status === 'published' || origRow.digest)) {
      throw new HubError(
        'REGISTRY_UNREACHABLE',
        `私有 DockerHub 暂时不可达，无法联动修改真实 Tag（${liveBefore.error || '请稍后重试'}）`,
        502,
      );
    }
    const oldInRegistry = liveBefore.items.find(x => x.repository === orig.repository && x.tag === orig.tag) || null;
    const dstInRegistry = liveBefore.items.find(x => x.repository === repository && x.tag === tag) || null;
    ensure(!dstInRegistry, 'IMAGE_TAG_EXISTS', `私有仓库中已存在 ${repository}:${tag}，请更换未占用的名称或 Tag`, 409);
    if (oldInRegistry) {
      const renameRes = await renameRegistryImageTag(actor, orig.repository, orig.tag, repository, tag);
      registryRenamed = renameRes.renamed;
      liveHit = renameRes.liveHit || { ...oldInRegistry, repository, tag };
    }
  } else {
    const live = await fetchLiveRegistryCatalog(actor, { forceRefresh: false });
    liveHit = live.items.find(x => x.repository === repository && x.tag === tag) || null;
  }

  const existing = origRow;
  const nextStatus = liveHit ? 'published' : (existing?.status || 'pending');
  const nextDesc = String(input.description ?? existing?.description ?? '').trim();
  const nextSrc = String(input.source_image ?? existing?.source_image ?? '').trim();
  const nextArch = String(input.architecture ?? existing?.architecture ?? liveHit?.architecture ?? '').trim();
  const nextHw = String(input.hardware_target ?? existing?.hardware_target ?? '').trim();
  const nextFw = String(input.framework_stack ?? existing?.framework_stack ?? '').trim();
  const nextModel = String(input.model_target ?? existing?.model_target ?? '').trim();
  const nextTopology = String(input.topology ?? existing?.topology ?? '').trim();
  const nextTask = String(input.task_ref ?? existing?.task_ref ?? '').trim();
  const nextNotes = String(input.usage_notes ?? existing?.usage_notes ?? '').trim();
  const nextTags = json(Array.isArray(input.tags) ? normalizeDockerLabels(input.tags) : normalizeDockerLabels(existing?.tags_json));
  const nextIsOther = typeof input.is_other === 'boolean'
    ? input.is_other
    : input.is_other === null
      ? null
      : (typeof existing?.is_other === 'boolean' ? existing.is_other : null);
  const nextDigest = liveHit?.digest || existing?.digest || null;
  const nextSize = liveHit?.size_bytes ?? existing?.size_bytes ?? null;
  const nextRegAt = liveHit?.registry_created_at || existing?.registry_created_at || null;

  let row;
  if (isRename && existing?.id) {
    row = await one(
      `UPDATE dockerhub_images
       SET repository=$2,
           tag=$3,
           status=$4,
           description=$5,
           source_image=$6,
           architecture=$7,
           hardware_target=$8,
           framework_stack=$9,
           model_target=$10,
           topology=$11,
           task_ref=$12,
           usage_notes=$13,
           tags_json=$14::jsonb,
           is_other=$15,
           digest=COALESCE($16, digest),
           size_bytes=COALESCE($17, size_bytes),
           registry_created_at=COALESCE($18::timestamptz, registry_created_at),
           updated_by=$19,
           version=version + 1,
           updated_at=now()
       WHERE id=$1
       RETURNING *`,
      [
        existing.id,
        repository,
        tag,
        nextStatus,
        nextDesc,
        nextSrc,
        nextArch,
        nextHw,
        nextFw,
        nextModel,
        nextTopology,
        nextTask,
        nextNotes,
        nextTags,
        nextIsOther,
        nextDigest,
        nextSize,
        nextRegAt,
        actor.id,
      ],
    );
  } else {
    row = await one(
      `INSERT INTO dockerhub_images(
         repository, tag, status, description, source_image, architecture,
         hardware_target, framework_stack, model_target, topology, task_ref, usage_notes,
         tags_json, is_other, digest, size_bytes, registry_created_at, created_by, updated_by
       ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18, $18)
       ON CONFLICT(repository, tag) DO UPDATE SET
         status = $3,
         description = EXCLUDED.description,
         source_image = EXCLUDED.source_image,
         architecture = EXCLUDED.architecture,
         hardware_target = EXCLUDED.hardware_target,
         framework_stack = EXCLUDED.framework_stack,
         model_target = EXCLUDED.model_target,
         topology = EXCLUDED.topology,
         task_ref = EXCLUDED.task_ref,
         usage_notes = EXCLUDED.usage_notes,
         tags_json = EXCLUDED.tags_json,
         is_other = EXCLUDED.is_other,
         digest = COALESCE(EXCLUDED.digest, dockerhub_images.digest),
         size_bytes = COALESCE(EXCLUDED.size_bytes, dockerhub_images.size_bytes),
         registry_created_at = COALESCE(EXCLUDED.registry_created_at, dockerhub_images.registry_created_at),
         updated_by = $18,
         version = dockerhub_images.version + 1,
         updated_at = now()
       RETURNING *`,
      [
        repository,
        tag,
        nextStatus,
        nextDesc,
        nextSrc,
        nextArch,
        nextHw,
        nextFw,
        nextModel,
        nextTopology,
        nextTask,
        nextNotes,
        nextTags,
        nextIsOther,
        nextDigest,
        nextSize,
        nextRegAt,
        actor.id,
      ],
    );
  }

  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, $2, $3, 'committed')`,
    [actor.id, isRename ? 'dockerhub_image_rename' : 'dockerhub_image_edit', isRename ? `${orig.repository}:${orig.tag} -> ${repository}:${tag}` : `${repository}:${tag}`],
  ).catch(() => {});

  return {
    image: {
      ...row,
      image_ref: `${c.registryHost}/${repository}:${tag}`,
      tags: normalizeDockerLabels(row.tags_json),
      is_other: typeof row.is_other === 'boolean' ? row.is_other : isDefaultOtherRepo(repository),
      is_other_override: typeof row.is_other === 'boolean' ? row.is_other : null,
      auto_inherited: false,
      inherited_from_tag: null,
      inherited_from_ref: null,
      inherited_from_author: null,
    },
    renamed: isRename,
    registry_renamed: registryRenamed,
    old_ref: isRename ? `${orig.repository}:${orig.tag}` : null,
  };
}

export async function setDockerHubImageVisibility(actor, input) {
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员无权修改镜像分类', 403);
  await ensureDockerHubSchema();
  const { repository, tag } = normalizeRepoAndTag(input.repository, input.tag);
  const isOther = Boolean(input.is_other);
  const applyRepo = Boolean(input.apply_repo);

  const live = await fetchLiveRegistryCatalog(actor, { forceRefresh: false });
  const liveHit = live.items.find(x => x.repository === repository && x.tag === tag) || null;

  await transaction(async cx => {
    if (applyRepo) {
      await cx.query(
        `UPDATE dockerhub_images SET is_other=$2, updated_by=$3, version=version+1, updated_at=now() WHERE repository=$1`,
        [repository, isOther, actor.id],
      );
    }
    await cx.query(
      `INSERT INTO dockerhub_images(
         repository, tag, status, architecture, is_other, digest, size_bytes, registry_created_at, created_by, updated_by
       ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
       ON CONFLICT(repository, tag) DO UPDATE SET
         is_other = EXCLUDED.is_other,
         updated_by = $9,
         version = dockerhub_images.version + 1,
         updated_at = now()`,
      [
        repository,
        tag,
        liveHit ? 'published' : 'pending',
        liveHit?.architecture || '',
        isOther,
        liveHit?.digest || null,
        liveHit?.size_bytes ?? null,
        liveHit?.registry_created_at || null,
        actor.id,
      ],
    );
  });

  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, 'dockerhub_image_visibility', $2, 'committed')`,
    [actor.id, `${repository}:${tag} is_other=${isOther}${applyRepo ? ' (repo)' : ''}`],
  ).catch(() => {});

  return { ok: true, repository, tag, is_other: isOther, apply_repo: applyRepo };
}

export async function deletePendingDockerHubImage(actor, imageId) {
  await ensureDockerHubSchema();
  const row = await one(`SELECT * FROM dockerhub_images WHERE id=$1`, [imageId]);
  ensure(row, 'NOT_FOUND', '未找到该镜像登记记录', 404);
  const canDelete = ['owner', 'admin'].includes(actor.role) || row.created_by === actor.id;
  if (!canDelete) throw forbid();
  ensure(row.status === 'pending', 'INVALID_STATE', '仅允许移除尚未推送的「待提交」镜像登记行', 409);
  await db.query(`DELETE FROM dockerhub_images WHERE id=$1`, [imageId]);
  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, 'dockerhub_pending_delete', $2, 'committed')`,
    [actor.id, `${row.repository}:${row.tag}`],
  ).catch(() => {});
  return { ok: true, id: imageId };
}

export async function renameDockerHubTagGlobally(actor, input) {
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员无权修改标签', 403);
  await ensureDockerHubSchema();
  const oldText = String(input.old_text || '').trim().slice(0, 48);
  const newText = String(input.new_text || '').trim().slice(0, 48);
  ensure(oldText.length >= 1, 'INVALID_INPUT', '请提供原标签名称', 400);
  ensure(newText.length >= 1, 'INVALID_INPUT', '请输入修改后的标签文字', 400);
  const nextColor = input.color && DOCKER_LABEL_COLOR_SET.has(String(input.color).trim().toLowerCase())
    ? String(input.color).trim().toLowerCase()
    : null;
  const nextCategory = input.category && DOCKER_LABEL_CATEGORY_SET.has(String(input.category).trim().toLowerCase())
    ? String(input.category).trim().toLowerCase()
    : null;
  const oldLower = oldText.toLowerCase();

  let updatedCount = 0;
  const updatedImages = [];
  await transaction(async cx => {
    const rows = await many(
      `SELECT id, repository, tag, tags_json FROM dockerhub_images WHERE jsonb_array_length(COALESCE(tags_json, '[]'::jsonb)) > 0 FOR UPDATE`,
      [],
      cx,
    );
    for (const row of rows) {
      const current = normalizeDockerLabels(row.tags_json);
      let touched = false;
      const mapped = current.map(lbl => {
        if (lbl.text.toLowerCase() !== oldLower) return lbl;
        touched = true;
        return {
          text: newText,
          color: nextColor || lbl.color,
          category: nextCategory || lbl.category,
        };
      });
      if (!touched) continue;
      const deduped = normalizeDockerLabels(mapped);
      const upd = await one(
        `UPDATE dockerhub_images
         SET tags_json = $2::jsonb, updated_by = $3, version = version + 1, updated_at = now()
         WHERE id = $1 RETURNING id, repository, tag, version`,
        [row.id, json(deduped), actor.id],
        cx,
      );
      if (upd) {
        updatedImages.push({
          id: upd.id,
          repository: upd.repository,
          tag: upd.tag,
          version: Number(upd.version),
          tags: deduped,
        });
      }
      updatedCount += 1;
    }
  });

  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, 'dockerhub_tag_rename', $2, 'committed')`,
    [actor.id, `${oldText} -> ${newText} (${updatedCount} images)`],
  ).catch(() => {});

  return {
    ok: true,
    old_text: oldText,
    new_text: newText,
    color: nextColor,
    category: nextCategory,
    updated_count: updatedCount,
    updated_images: updatedImages,
  };
}

export async function deleteDockerHubTagGlobally(actor, input) {
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员无权删除标签', 403);
  await ensureDockerHubSchema();
  const targetText = String(input.text || '').trim().slice(0, 48);
  ensure(targetText.length >= 1, 'INVALID_INPUT', '请提供要删除的标签名称', 400);
  const targetLower = targetText.toLowerCase();

  let updatedCount = 0;
  const updatedImages = [];
  await transaction(async cx => {
    const rows = await many(
      `SELECT id, repository, tag, tags_json FROM dockerhub_images WHERE jsonb_array_length(COALESCE(tags_json, '[]'::jsonb)) > 0 FOR UPDATE`,
      [],
      cx,
    );
    for (const row of rows) {
      const current = normalizeDockerLabels(row.tags_json);
      const filtered = current.filter(lbl => lbl.text.toLowerCase() !== targetLower);
      if (filtered.length === current.length) continue;
      const upd = await one(
        `UPDATE dockerhub_images
         SET tags_json = $2::jsonb, updated_by = $3, version = version + 1, updated_at = now()
         WHERE id = $1 RETURNING id, repository, tag, version`,
        [row.id, json(filtered), actor.id],
        cx,
      );
      if (upd) {
        updatedImages.push({
          id: upd.id,
          repository: upd.repository,
          tag: upd.tag,
          version: Number(upd.version),
          tags: filtered,
        });
      }
      updatedCount += 1;
    }
  });

  await db.query(
    `INSERT INTO audit(actor, action, target, result) VALUES($1, 'dockerhub_tag_delete', $2, 'committed')`,
    [actor.id, `${targetText} (${updatedCount} images)`],
  ).catch(() => {});

  return { ok: true, text: targetText, updated_count: updatedCount, updated_images: updatedImages };
}

export async function issueDockerHubPullCommand(actor, { repository, tag }) {
  await ensureDockerHubSchema();
  const c = cfg();
  const norm = normalizeRepoAndTag(repository, tag);
  const creds = await resolveMyCredsForCommand(actor);
  const { imageRef, command } = buildShellLoginAndPull(c.registryHost, creds.username, creds.password, norm.repository, norm.tag);
  return {
    registry_host: c.registryHost,
    username: creds.username,
    image_ref: imageRef,
    command,
  };
}

export async function issueDockerHubPushCommand(actor, { repository, tag, source_image = '' }) {
  await ensureDockerHubSchema();
  const c = cfg();
  const norm = normalizeRepoAndTag(repository, tag);
  const existing = await one(`SELECT source_image FROM dockerhub_images WHERE repository=$1 AND tag=$2`, [norm.repository, norm.tag]);
  const creds = await resolveMyCredsForCommand(actor);
  const { imageRef, command, sourcePlaceholder } = buildShellLoginAndPush(
    c.registryHost,
    creds.username,
    creds.password,
    norm.repository,
    norm.tag,
    source_image || existing?.source_image || '',
  );
  return {
    registry_host: c.registryHost,
    username: creds.username,
    image_ref: imageRef,
    command,
    source_placeholder: sourcePlaceholder,
  };
}
