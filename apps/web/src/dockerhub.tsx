import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Empty, ErrorMessage, Field, Icon, Loading, Panel,
  api, bytes, chineseDate, useData, type Identity, type Row,
} from './core';
import { MarkdownDocument } from './markdown-document';

function imageEffectiveTimeMs(item: Row): number {
  return Math.max(
    Date.parse(String(item.updated_at || '')) || 0,
    Date.parse(String(item.created_at || '')) || 0,
    Date.parse(String(item.registry_created_at || '')) || 0,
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
  const ta = imageEffectiveTimeMs(a);
  const tb = imageEffectiveTimeMs(b);
  if (Math.abs(tb - ta) > 1000) return tb - ta;
  const aLatest = String(a.tag || '').toLowerCase() === 'latest';
  const bLatest = String(b.tag || '').toLowerCase() === 'latest';
  if (a.digest && a.digest === b.digest && aLatest !== bLatest) return aLatest ? -1 : 1;
  const da = extractTagDateNum(a.tag);
  const db = extractTagDateNum(b.tag);
  if (db !== da) return db - da;
  const va = extractTagVersionTuple(a.tag);
  const vb = extractTagVersionTuple(b.tag);
  for (let i = 0; i < 3; i++) {
    if (vb[i] !== va[i]) return vb[i] - va[i];
  }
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

  // 1. Optional trailing commit/build/test suffix after a version/date (e.g. -v1.0-7647, -git87bcf5b)
  t = t.replace(/[-_.](?:git|sha)[0-9a-f]{6,12}$/i, '');
  t = t.replace(/([-_.](?:20\d{6}|[vr]\d+(?:\.\d+)*))[-_.]\d{2,8}$/i, '$1');

  // 2. Optional trailing revision / prerelease / semver token (e.g. -r1, -rc2, -v1.0, -v1.2.3)
  t = t.replace(/[-_.](?:rc|alpha|beta|rev|build|b|r)\d+$/i, '');
  t = t.replace(/[-_.]v\d+(?:\.\d+){0,3}$/i, '');

  // 3. Optional trailing date / datetime token (e.g. -20261218, -2026-12-18, -202612181203)
  t = t.replace(/[-_.]20\d{2}[-_.]\d{2}[-_.]\d{2}$/i, '');
  t = t.replace(/[-_.]20\d{6,12}$/i, '');

  // 4. Handle version-before-date case (e.g. repo:v1.0-20261218 -> remaining is pure v1.0)
  t = t.replace(/[-_.]v\d+(?:\.\d+){0,3}$/i, '');

  // Normalize if empty, pure version/alias, or repeats repository name itself (e.g. sglang-a3:sglang-a3-20261216-v1.0)
  const repoBase = repoNorm.includes('/') ? repoNorm.slice(repoNorm.lastIndexOf('/') + 1) : repoNorm;
  if (!t || PURE_ALIAS_TAG_RE.test(t) || PURE_VERSION_TAG_RE.test(t) || t === repoNorm || t === repoBase) {
    return '';
  }
  return t;
}

function groupDockerImagesByRepo(images: Row[]): RepoVersionGroup[] {
  // First pass: bucket by repository to resolve digest affinity for pure alias tags (e.g. `latest`)
  const byRepo = new Map<string, Row[]>();
  for (const img of images) {
    const repo = String(img.repository || '');
    const list = byRepo.get(repo);
    if (list) list.push(img);
    else byRepo.set(repo, [img]);
  }

  const bySeries = new Map<string, { repository: string; variant: string; items: Row[] }>();
  for (const [repository, repoItems] of byRepo.entries()) {
    // Map non-alias tags' digests to their resolved variant series within this repository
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
      // If this is a pure alias tag like `latest` and its digest uniquely matches a variant in this repo, attach it there!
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
  // Pure date-rev tags like `20261216-r01`, `20261216-r1`, `20261216` have empty model prefix
  if (/^20\d{6}(?:[-_.]?(?:r|v|rc|rev)\d+(?:\.\d+)*)?$/i.test(t)) return '';
  // Strip trailing revision (`-r02`, `-r1`, `-v1.0`, `-rc1`)
  t = t.replace(/[-_.](?:r|rc|rev|build)\d+$/i, '');
  // Strip trailing date (`-20261218` or `-2026-12-18`)
  t = t.replace(/[-_.]20\d{2}[-_.]\d{2}[-_.]\d{2}$/i, '');
  t = t.replace(/[-_.]20\d{6}$/i, '');
  // Strip leftover trailing revision before date if any
  t = t.replace(/[-_.](?:r|rc|rev)\d+$/i, '');
  t = t.replace(/[-_.]+$/g, '');
  if (!t || PURE_ALIAS_TAG_RE.test(t)) return '';
  return t;
}

/**
 * Generate the next standardized Tag (`<prefix>-<YYYYMMDD>-r<NN>` or `<YYYYMMDD>-r<NN>`)
 * from an inherited tag, automatically advancing today's revision (`r01`, `r02`, `r03`, ...)
 * without colliding with any existing tag in the target repository.
 */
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

export function DockerHubBoard({ me }: { me: Identity }) {
  const cache = useQueryClient();
  const isAdmin = ['owner', 'admin'].includes(me.member.role);
  const canWrite = me.member.role !== 'viewer';

  const [queryInput, setQueryInput] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'published' | 'pending'>('all');
  const [refreshTick, setRefreshTick] = useState(0);
  const [banner, setBanner] = useState<BannerNotice | null>(null);
  const [showRawCmd, setShowRawCmd] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [actionErr, setActionErr] = useState<unknown>(null);

  const [submitOpen, setSubmitOpen] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  const [expandedKey, setExpandedKey] = useState<string>('');
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});

  const qs = new URLSearchParams();
  if (search) qs.set('query', search);
  if (statusFilter !== 'all') qs.set('status', statusFilter);
  if (refreshTick > 0) qs.set('refresh', '1');
  const url = '/dockerhub/images' + (qs.toString() ? `?${qs.toString()}` : '');
  const board = useData<Row>(url, true, 30000);
  const isFiltered = Boolean(search) || statusFilter !== 'all';
  const allBoard = useData<Row>('/dockerhub/images', submitOpen && isFiltered);

  const data = board.data || {};
  const images: Row[] = Array.isArray(data.images) ? data.images : [];
  const inheritPoolImages: Row[] = isFiltered && Array.isArray(allBoard.data?.images)
    ? allBoard.data.images
    : images;
  const repoGroups = useMemo(() => groupDockerImagesByRepo(images), [images]);
  const multiVersionRepos = useMemo(
    () => repoGroups.filter(g => g.history.length > 0).map(g => g.key),
    [repoGroups],
  );
  const allHistoryExpanded = multiVersionRepos.length > 0 && multiVersionRepos.every(r => Boolean(expandedRepos[r]));
  const stats: Row = data.stats || { total: 0, published: 0, pending: 0, repositories_count: 0 };
  const myAcc: Row | null = data.my_account || null;
  const registryHost = String(data.registry_host || 'dockerhub.leafs.dpdns.org:8899');
  const defaultTemplate = String(data.default_description_template || '');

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
      await cache.invalidateQueries({ queryKey: ['hub'], predicate: ({ queryKey }) => String(queryKey[1]).startsWith('/dockerhub/') });
    } else {
      await cache.invalidateQueries({ queryKey: ['hub'], predicate: ({ queryKey }) => String(queryKey[1]).startsWith('/dockerhub/') });
    }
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
      {/* Top Toolbar: Search + Status Filter + Account Badge + Docker Submit CTA */}
      <div className="dh-toolbar">
        <form
          className="filters"
          onSubmit={e => {
            e.preventDefault();
            setSearch(queryInput.trim());
          }}
        >
          <label className="search">
            <Icon name="search" />
            <input
              aria-label="搜索镜像"
              placeholder="搜索镜像名、Tag、描述、卡型、模型或提交人"
              value={queryInput}
              onChange={e => setQueryInput(e.target.value)}
              maxLength={160}
            />
          </label>
          <select
            aria-label="镜像状态"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as 'all' | 'published' | 'pending')}
          >
            <option value="all">全部状态 ({stats.total ?? 0})</option>
            <option value="published">已入库 ({stats.published ?? 0})</option>
            <option value="pending">待提交 ({stats.pending ?? 0})</option>
          </select>
          <button className="button" type="submit">搜索</button>
          {multiVersionRepos.length > 0 && (
            <button
              type="button"
              className="button small"
              data-testid="dh-toggle-all-history"
              onClick={toggleAllHistory}
              title={`当前共 ${repoGroups.length} 个镜像组、${images.length} 个版本；默认折叠历史版本`}
            >
              {allHistoryExpanded ? '收起全部历史' : `展开历史 (${images.length - repoGroups.length})`}
            </button>
          )}
        </form>

        <div className="row-actions dh-toolbar-actions">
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
              title="暂无私有 DockerHub 镜像"
              description="点击右上角「Docker 提交」登记镜像并一键复制登录推送命令，推送后刷新即自动入库。"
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
                    const isHistoryOpen = Boolean(expandedRepos[group.key]) || (Boolean(search) && group.history.length > 0);
                    const renderImageRow = (img: Row, isHistory: boolean) => {
                      const rowKey = `${img.repository}:${img.tag}`;
                      const isPending = img.status === 'pending';
                      const isExpanded = expandedKey === rowKey;
                      const canDelete = isPending && Boolean(img.id) && (isAdmin || img.created_by === me.member.id);
                      const descText = String(img.description || '').trim();
                      const usageText = String(img.usage_notes || '').trim();
                      const descLines = descText
                        ? descText.split('\n').map(s => s.trim()).filter(Boolean)
                        : [];
                      const firstBodyLine = descLines.find(l => !l.startsWith('#')) || descLines[0] || usageText.split('\n')[0] || '';
                      const previewLine = firstBodyLine.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
                      const hasRichMarkdown = /(?:^|\n)(?:#+\s|[-*+]\s|\d+\.\s|```|\|.+\|)|`[^`]+`|\*\*[^*]+\*\*/.test(descText);
                      const isTruncated = previewLine.length > 90 || descLines.length > 1;
                      const needsExpand = Boolean(usageText) || isTruncated || hasRichMarkdown;
                      const metaFacts = [
                        img.size_bytes != null ? bytes(Number(img.size_bytes)) : null,
                        img.digest ? String(img.digest).replace(/^sha256:/, '').slice(0, 12) : null,
                        img.registry_created_at ? chineseDate(img.registry_created_at, true) : null,
                      ].filter(Boolean).join(' · ') || (isPending ? '等待终端或 Agent 执行推送命令' : '已同步自私有仓库');
                      const hasAtomicChips = Boolean(img.architecture || img.hardware_target || img.task_ref);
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
                                {img.hardware_target && <span className="dh-chip is-accent">{img.hardware_target}</span>}
                                {img.task_ref && <span className="dh-chip is-info">{img.task_ref}</span>}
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
                            {descText || usageText ? (
                              <div>
                                {!isExpanded || !needsExpand ? (
                                  <div className="dh-desc-preview">
                                    <span className="dh-desc-text">
                                      {previewLine.slice(0, 90)}{isTruncated ? '…' : ''}
                                    </span>
                                    {needsExpand && (
                                      <button
                                        type="button"
                                        className="dh-expand-link"
                                        onClick={() => setExpandedKey(rowKey)}
                                      >
                                        展开说明 ▾
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  <div className="dh-desc-expanded" data-testid={`dh-desc-expanded-${img.repository}-${img.tag}`}>
                                    <div className="dh-desc-expanded-head">
                                      <span>详细说明</span>
                                      <button
                                        type="button"
                                        className="dh-expand-link is-collapse"
                                        data-testid={`dh-collapse-${img.repository}-${img.tag}`}
                                        onClick={() => setExpandedKey('')}
                                      >
                                        收起 ▴
                                      </button>
                                    </div>
                                    <div className="dh-desc-expanded-body">
                                      {descText && (
                                        <div className="tuning-md">
                                          <MarkdownDocument source={descText} />
                                        </div>
                                      )}
                                      {usageText && (
                                        <div className="tuning-md" style={descText ? { marginTop: 6, paddingTop: 6, borderTop: '1px dashed #e2dced' } : undefined}>
                                          <div className="wb-qa-role-tag"><b>使用/启动备注：</b></div>
                                          <MarkdownDocument source={usageText} />
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="muted" style={{ fontSize: '.78rem' }}>暂无镜像描述，点击「编辑」可补充规范说明</span>
                            )}
                          </td>

                          <td className="dh-cell-meta">
                            {img.created_by_name ? (
                              <>
                                <div className="dh-meta-author">{img.created_by_name}</div>
                                {img.updated_at && <div className="dh-meta-time">{chineseDate(img.updated_at, true)}</div>}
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
        </Panel>
      </div>

      {/* Modal 1: Docker Submit Modal */}
      {submitOpen && (
        <DockerImageModal
          mode="submit"
          existingImages={inheritPoolImages}
          registryHost={registryHost}
          defaultTemplate={defaultTemplate}
          onClose={() => setSubmitOpen(false)}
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

      {/* Modal 2: Edit Image Configuration Modal */}
      {editing && (
        <DockerImageModal
          mode="edit"
          initial={editing}
          registryHost={registryHost}
          defaultTemplate={defaultTemplate}
          onClose={() => setEditing(null)}
          onSaved={async res => {
            const updated = res.image || res;
            setEditing(null);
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
                  : '镜像描述与硬件/框架适配配置已更新并向团队成员可见。',
            });
            await refreshBoard(Boolean(res.renamed));
          }}
        />
      )}
    </div>
  );
}

function DockerImageModal({
  mode,
  initial,
  existingImages = [],
  registryHost,
  defaultTemplate,
  onClose,
  onSubmitted,
  onSaved,
}: {
  mode: 'submit' | 'edit';
  initial?: Row;
  existingImages?: Row[];
  registryHost: string;
  defaultTemplate: string;
  onClose: () => void;
  onSubmitted?: (res: Row) => Promise<void>;
  onSaved?: (img: Row) => Promise<void>;
}) {
  const isEdit = mode === 'edit';
  const origRepo = String(initial?.repository || '');
  const origTag = String(initial?.tag || '');
  const [repository, setRepository] = useState(origRepo);
  const [tag, setTag] = useState(origTag);
  const isRenaming = isEdit && (repository.trim().toLowerCase() !== origRepo.toLowerCase() || tag.trim() !== origTag);
  const [sourceImage, setSourceImage] = useState(String(initial?.source_image || ''));
  const [architecture, setArchitecture] = useState(String(initial?.architecture || 'arm64'));
  const [hardwareTarget, setHardwareTarget] = useState(String(initial?.hardware_target || 'Ascend 910C'));
  const [frameworkStack, setFrameworkStack] = useState(String(initial?.framework_stack || ''));
  const [modelTarget, setModelTarget] = useState(String(initial?.model_target || ''));
  const [taskRef, setTaskRef] = useState(String(initial?.task_ref || ''));
  const [description, setDescription] = useState(
    String(initial?.description || '').trim() || (isEdit ? '' : defaultTemplate),
  );
  const [usageNotes, setUsageNotes] = useState(String(initial?.usage_notes || ''));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const [inheritMenu, setInheritMenu] = useState<null | 'repo' | 'tag'>(null);
  const [tagMenuShowAll, setTagMenuShowAll] = useState(false);
  const [inheritedFrom, setInheritedFrom] = useState<null | { ref: string; nextTag: string }>(null);
  const repoPickerRef = useRef<HTMLDivElement | null>(null);
  const tagPickerRef = useRef<HTMLDivElement | null>(null);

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

  // Unique repositories sorted by most recent version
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
      // Prefer latest non-alias tag with rich metadata as inheritance base
      const bestBase = sorted.find(x => !PURE_ALIAS_TAG_RE.test(String(x.tag || '').trim())) || sorted[0];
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
    const inheritedDesc = String(srcImg.description || '').trim();
    if (inheritedDesc) {
      setDescription(inheritedDesc);
    }
    setUsageNotes(String(srcImg.usage_notes || ''));
    setInheritedFrom({ ref: `${nextRepo}:${srcTag}`, nextTag });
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
    setDescription(defaultTemplate);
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
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose, inheritMenu]);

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
      const payload = {
        repository: repository.trim(),
        tag: tag.trim(),
        source_image: sourceImage.trim(),
        architecture: architecture.trim(),
        hardware_target: hardwareTarget.trim(),
        framework_stack: frameworkStack.trim(),
        model_target: modelTarget.trim(),
        task_ref: taskRef.trim(),
        description: description.trim(),
        usage_notes: usageNotes.trim(),
        ...(isEdit ? { original_repository: origRepo, original_tag: origTag } : {}),
        ...(isEdit && initial?.version ? { expected_version: Number(initial.version) } : {}),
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
    <div className="am-modal-backdrop">
      <div
        className="am-compact-modal wide"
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
            <div className="tuning-form-grid">
              <Field label="镜像名称（Repository · 规范：<软件/推理框架-环境>）">
                <div className="dh-input-with-inherit" ref={repoPickerRef}>
                  <input
                    name="repository"
                    required
                    disabled={busy}
                    value={repository}
                    onChange={e => setRepository(e.target.value)}
                    placeholder="规范：<框架-环境>，如 sglang-a3、sglang-fusion-a3、codexweb"
                    className={!isEdit ? 'has-inherit-btn' : undefined}
                  />
                  {!isEdit && (
                    <button
                      type="button"
                      className={`dh-inherit-btn${inheritMenu === 'repo' ? ' active' : ''}`}
                      data-testid="dh-inherit-repo-btn"
                      disabled={busy || repoInheritOptions.length === 0}
                      title={repoInheritOptions.length > 0 ? '从已有仓库继承名称、今日自动递增 Tag 及上一版全部配置与描述' : '当前仓库暂无可继承的已有镜像'}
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
                      title={sortedExistingImages.length > 0 ? '套用已有版本并自动生成今日日期与下一个修订号，同时继承全部描述与配置' : '当前仓库暂无可继承的已有版本'}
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
                  🧬 已继承自 <code className="mono">{inheritedFrom.ref}</code>：已自动生成今日修订 <b className="mono">{inheritedFrom.nextTag}</b>，并带入上一版本的全部配置与描述说明，可直接修改后提交。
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

            <div className="tuning-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' }}>
              <Field label="CPU 架构">
                <select name="architecture" disabled={busy} value={architecture} onChange={e => setArchitecture(e.target.value)}>
                  <option value="arm64">arm64 (aarch64)</option>
                  <option value="amd64">amd64 (x86_64)</option>
                  <option value="arm64/amd64">multi-arch (arm64/amd64)</option>
                  <option value="">其他 / 自动识别</option>
                </select>
              </Field>
              <Field label="适配硬件 / 卡型">
                <input
                  name="hardware_target"
                  disabled={busy}
                  value={hardwareTarget}
                  onChange={e => setHardwareTarget(e.target.value)}
                  placeholder="例如 Ascend 910C / 910B1 / GPU / CPU"
                />
              </Field>
              <Field label="推理框架 / 依赖栈">
                <input
                  name="framework_stack"
                  disabled={busy}
                  value={frameworkStack}
                  onChange={e => setFrameworkStack(e.target.value)}
                  placeholder="例如 DeepInfer · CANN 9.2.1"
                />
              </Field>
              <Field label="适用模型（选填）">
                <input
                  name="model_target"
                  disabled={busy}
                  value={modelTarget}
                  onChange={e => setModelTarget(e.target.value)}
                  placeholder="例如 DeepSeek-V4.1-Flash-W8A8"
                />
              </Field>
            </div>

            <Field label="镜像描述（支持 Markdown，已内置规范填写模板，便于团队复现与检索）">
              <textarea
                name="description"
                rows={10}
                disabled={busy}
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder="填写镜像用途、核心补丁、基础环境与启动复现方式…"
                style={{ fontFamily: 'var(--mono, monospace)', fontSize: '.79rem', lineHeight: 1.5 }}
              />
            </Field>

            <Field label="启动命令 / 挂载与使用备注（选填）">
              <textarea
                name="usage_notes"
                rows={2}
                disabled={busy}
                value={usageNotes}
                onChange={e => setUsageNotes(e.target.value)}
                placeholder="例如：启动需挂载 /public-flash/models 与 /usr/local/Ascend/driver"
              />
            </Field>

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
