import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { many, one, transaction } from '../database/index.js';
import { sha } from '../auth/index.js';
import { agentOrigin, managedEnabled, nonce, unseal } from './agents.js';
import { ensure } from './errors.js';

const execFileAsync = promisify(execFile);
const DEFAULT_MANAGED_ID = 'managed-default';
export const hasBuiltinDevCodexWeb = Boolean(process.env.HUB_CODEXWEB_INTERNAL_URL);
const BUNDLED_INFERENCE_SKILLS_DIR = path.resolve(import.meta.dirname, '../../integrations/inference-skills');
const MAX_SKILL_UPLOAD_FILES = 120;
const MAX_SKILL_UPLOAD_BYTES = 14 * 1024 * 1024;
const MAX_TEMPLATE_IMPORT_SKILLS = 20;

export function getTemplateSkillsRoot() {
  return path.resolve(process.env.HUB_OBJECT_DIR || '/state/am-objects', 'template-skills');
}

export function sanitizeAmTemplateProjectName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]+/g, ' ')
    .replace(/\.\.+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.\s]+|[-.\s]+$/g, '');
  ensure(cleaned.length >= 1, 'INVALID_TEMPLATE_NAME', '模板名称不能为空且不可包含路径非法字符', 400);
  const body = cleaned.startsWith('AM-') ? cleaned.slice(3).replace(/^[-.\s]+/, '') : cleaned;
  ensure(body.length >= 1, 'INVALID_TEMPLATE_NAME', '模板名称在 AM- 前缀后须包含至少 1 个有效字符', 400);
  const capped = Array.from(body).slice(0, 48).join('').replace(/[-.\s]+$/g, '');
  const amProjectName = `AM-${capped}`;
  return {
    amProjectName,
    projectPath: `projects/${amProjectName}`,
  };
}

// Unified AgentMesh-managed CodexWeb top-level category Projects (ONLY 3 reusable AM- categories!)
// Every task creates a child subdirectory `TASK-<num>-<title>` under its category Project so sessions
// are isolated per task while reusing category Skills via CodexWeb's native 2-level inheritance.
export const AM_PROJECT_CATEGORIES = {
  inference: {
    key: 'inference',
    name: 'AM-推理框架调优',
    path: 'projects/AM-推理框架调优',
    skills: [
      'agent-led-inference-tuner',
      'inference-request-trace',
      'inference-reproduction',
      'inference-kb',
      'megakernel-integration',
    ],
    defaultAgentsTitle: 'AM-推理框架调优（AgentMesh 托管大类项目）',
    defaultAgentsBody: [
      '# AM-推理框架调优（AgentMesh 托管大类项目）',
      '',
      '- 本目录由 AgentMesh 自动创建与维护，与用户自建 Project 通过 `AM-` 前缀明确隔离。',
      '- 适用范围：推理调优主控协调（`lead`）与推理框架调优（`fw-*`）子任务，统一复用本目录下的推理框架调优 Skills。',
      '- 每个调优任务自动在本目录下建立 `TASK-<编号>-<任务名>` 独立子目录存放各自会话、交接胶囊与实验记录。',
      '- 遵循目标导向执行、同口径实测对照与先主控裁决原则；默认 overlay-only，不改写用户自有基线项目文件。',
    ].join('\n'),
  },
  operator: {
    key: 'operator',
    name: 'AM-算子调优',
    path: 'projects/AM-算子调优',
    // Operator-specific skills are NOT pre-bundled; users import them once via the preset template wizard.
    skills: [],
    defaultAgentsTitle: 'AM-算子调优（AgentMesh 托管大类项目）',
    defaultAgentsBody: [
      '# AM-算子调优（AgentMesh 托管大类项目）',
      '',
      '- 本目录由 AgentMesh 自动创建与维护，与用户自建 Project 通过 `AM-` 前缀明确隔离。',
      '- 适用范围：算子快速探索（Track-Fast）、算子融合正式集成（Track-Formal / Mega Kernel）与独立算子开发（Standalone），统一复用算子调优 Skills。',
      '- 每个调优任务自动在本目录下建立 `TASK-<编号>-<任务名>` 独立子目录存放各自会话与实验产物。',
      '- 严格执行动态 Shape 泛化、精度优先、硬件性能下界分析与正式入线前 `DESIGN_READY` 门禁。',
    ].join('\n'),
  },
  oversight: {
    key: 'oversight',
    name: 'AM-独立监管审计',
    path: 'projects/AM-独立监管审计',
    skills: [
      'agent-led-inference-tuner',
      'inference-reproduction',
      'inference-request-trace',
      'inference-kb',
    ],
    defaultAgentsTitle: 'AM-独立监管审计（AgentMesh 托管大类项目）',
    defaultAgentsBody: [
      '# AM-独立监管审计（AgentMesh 托管大类项目）',
      '',
      '- 本目录由 AgentMesh 自动创建与维护，专用于独立同事监管 Agent 开展目标批判、效率纠偏与对抗审计。',
      '- 每个被监管任务自动在本目录下建立 `TASK-<编号>-<任务名>` 独立子目录存放审计会话，与执行方工作目录物理隔离。',
      '- 所有阻断级质疑与方向纠偏遵循「先主控裁决」路由原则，防止与主控决策互踩。',
    ].join('\n'),
  },
};

export function resolveAmCategoryProject({ role = '', track = '', kind = '', skills = [] } = {}) {
  const k = String(kind || '').toLowerCase();
  const r = String(role || '').toLowerCase();
  const t = String(track || '').toLowerCase();
  if (k === 'oversight' || r === 'overseer' || r === 'auditor') {
    return AM_PROJECT_CATEGORIES.oversight;
  }
  const opSkills = new Set([
    'kernel-optimization', 'kernel-engineering', 'ascend-programming', 'megakernel-optimization',
    'megakernel-taskbook', 'kernel-acceptance', 'operator-optimize', 'flaggems-code', 'operator-experiments',
  ]);
  const hasOpSkill = Array.isArray(skills) && skills.some(s => opSkills.has(String(s || '')));
  if (r === 'operator' || ['track_fast', 'track_formal', 'standalone_op'].includes(t) && r !== 'framework' && r !== 'master') {
    return AM_PROJECT_CATEGORIES.operator;
  }
  if (r !== 'master' && r !== 'framework' && hasOpSkill) {
    return AM_PROJECT_CATEGORIES.operator;
  }
  return AM_PROJECT_CATEGORIES.inference;
}

export function isAmCategoryPath(rawPath) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return false;
  const parts = cleaned.split('/').filter(Boolean);
  return (parts[0] === 'projects' && Boolean(parts[1] && parts[1].startsWith('AM-')))
    || Boolean(parts[0] && parts[0].startsWith('AM-'));
}

export function sanitizeTaskSubdirName(taskNumber, workflowTitle = '') {
  const numPart = taskNumber != null && Number.isFinite(Number(taskNumber)) ? `TASK-${Number(taskNumber)}` : 'TASK';
  const cleanedTitle = String(workflowTitle || '')
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.\s]+|[-.\s]+$/g, '');
  // Cap title slug to keep directory paths concise & readable across Linux/macOS/UI
  const slug = Array.from(cleanedTitle).slice(0, 36).join('').replace(/[-.\s]+$/g, '');
  return slug ? `${numPart}-${slug}` : numPart;
}

export function resolveAmTaskWorkspace({
  baseProjectPath = '',
  role = '',
  track = '',
  kind = '',
  skills = [],
  taskNumber = null,
  workflowTitle = '',
  forceAm = false,
} = {}) {
  const cat = resolveAmCategoryProject({ role, track, kind, skills });
  const raw = String(baseProjectPath || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const useAm = forceAm || !raw || isAmCategoryPath(raw);
  if (!useAm) {
    const safeCustom = normalizeSafeProjectPath(raw, cat.path);
    return {
      is_am_managed: false,
      category_key: cat.key,
      category_name: path.basename(safeCustom) || cat.name,
      project_path: safeCustom,
      task_subdir: null,
      session_project_path: safeCustom,
    };
  }
  let parentPath = cat.path;
  if (raw && isAmCategoryPath(raw)) {
    const parts = raw.split('/').filter(Boolean);
    if (parts[0] === 'projects' && parts[1]?.startsWith('AM-')) {
      parentPath = `projects/${parts[1]}`;
    } else if (parts[0]?.startsWith('AM-')) {
      parentPath = `projects/${parts[0]}`;
    }
  }
  const safeParent = normalizeSafeProjectPath(parentPath, cat.path);
  const parentName = path.basename(safeParent);
  const taskSubdir = taskNumber != null ? sanitizeTaskSubdirName(taskNumber, workflowTitle) : null;
  const sessionPath = taskSubdir ? `${safeParent}/${taskSubdir}` : safeParent;
  return {
    is_am_managed: true,
    category_key: cat.key,
    category_name: parentName,
    project_path: safeParent,
    task_subdir: taskSubdir,
    session_project_path: sessionPath,
  };
}

export function normalizeSafeProjectPath(rawPath, fallback = AM_PROJECT_CATEGORIES.inference.path) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return fallback;
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || /[\x00-\x1f\x7f]/.test(p))) {
    ensure(false, 'INVALID_PROJECT_PATH', `非法的 Project 路径：${rawPath}`, 400);
  }
  return parts.join('/');
}

function httpRawRequest(targetUrl, { method = 'POST', headers = {}, rawBody = null, timeoutMs = 15000, _redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const buf = rawBody == null ? null : (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody));
    const reqHeaders = {
      ...headers,
      ...(buf !== null ? { 'content-length': buf.length } : {}),
    };
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode || 0;
          const loc = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && _redirects < 3) {
            try {
              const nextUrl = new URL(String(loc), u);
              const sameHost = nextUrl.hostname === u.hostname;
              if (sameHost || nextUrl.protocol === 'https:') {
                const nextHeaders = { ...headers };
                if (nextHeaders.origin && nextHeaders.origin === u.origin) nextHeaders.origin = nextUrl.origin;
                if (nextHeaders.host && nextHeaders.host === u.host) nextHeaders.host = nextUrl.host;
                const keepMethod = status === 307 || status === 308 || (sameHost && u.protocol === 'http:' && nextUrl.protocol === 'https:');
                const nextMethod = keepMethod ? method : 'GET';
                const nextBody = keepMethod ? rawBody : null;
                httpRawRequest(nextUrl.toString(), {
                  method: nextMethod,
                  headers: nextHeaders,
                  rawBody: nextBody,
                  timeoutMs,
                  _redirects: _redirects + 1,
                }).then(resolve, reject);
                return;
              }
            } catch { /* fall through */ }
          }
          const raw = Buffer.concat(chunks);
          const text = raw.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = { raw: text }; }
          const setCookies = Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie']
            : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
          resolve({
            status,
            ok: status >= 200 && status < 300,
            finalUrl: u.toString(),
            headers: res.headers,
            setCookies,
            json,
            text,
            buffer: raw,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout contacting CodexWeb ${u.origin}${u.pathname}`));
    });
    req.on('error', reject);
    if (buf !== null) req.write(buf);
    req.end();
  });
}

function httpJsonRequest(targetUrl, { method = 'GET', headers = {}, body, timeoutMs = 8000, _redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = {
      ...headers,
      ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    };
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode || 0;
          const loc = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && _redirects < 3) {
            try {
              const nextUrl = new URL(String(loc), u);
              const sameHost = nextUrl.hostname === u.hostname;
              if (sameHost || nextUrl.protocol === 'https:') {
                const nextHeaders = { ...headers };
                if (nextHeaders.origin && nextHeaders.origin === u.origin) nextHeaders.origin = nextUrl.origin;
                if (nextHeaders.host && nextHeaders.host === u.host) nextHeaders.host = nextUrl.host;
                const keepMethod = status === 307 || status === 308 || (sameHost && u.protocol === 'http:' && nextUrl.protocol === 'https:');
                const nextMethod = keepMethod ? method : 'GET';
                const nextBody = keepMethod ? body : undefined;
                httpJsonRequest(nextUrl.toString(), {
                  method: nextMethod,
                  headers: nextHeaders,
                  body: nextBody,
                  timeoutMs,
                  _redirects: _redirects + 1,
                }).then(resolve, reject);
                return;
              }
            } catch { /* fall through */ }
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = { raw: text }; }
          const setCookies = Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie']
            : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
          resolve({
            status,
            ok: status >= 200 && status < 300,
            finalUrl: u.toString(),
            headers: res.headers,
            setCookies,
            json,
            text,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout contacting CodexWeb ${u.origin}${u.pathname}`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function resolveDefaultDevKey() {
  if (process.env.HUB_CODEXWEB_DEV_KEY) return process.env.HUB_CODEXWEB_DEV_KEY.trim();
  for (const p of ['/state/codexweb-key/dev-console-key.txt', '/state/am-config/codexweb-dev-key.txt']) {
    try {
      const k = (await fs.readFile(p, 'utf8')).trim();
      if (k) return k;
    } catch { /* ignore */ }
  }
  return '';
}

export async function listCodexWebInstances(actor) {
  const managedPublic = (process.env.HUB_CODEXWEB_URL || '').replace(/\/$/, '');
  const managedInternal = (process.env.HUB_CODEXWEB_INTERNAL_URL || '').replace(/\/$/, '');
  const rows = await many(
    `SELECT id, name, kind, state, external_url, upstream_port, created_at
     FROM agents
     WHERE owner_id=$1
     ORDER BY CASE WHEN kind='managed' THEN 0 ELSE 1 END, created_at DESC`,
    [actor.id],
  );
  const builtinItems = hasBuiltinDevCodexWeb ? [{
    id: DEFAULT_MANAGED_ID,
    name: '内置托管 CodexWeb（开发预览）',
    kind: 'managed',
    state: 'ready',
    owner_id: actor.id,
    url: managedPublic || 'https://172.16.111.100:18788',
    internal_url: managedInternal,
    sync_modes: ['direct_api', 'outbound_runner'],
  }] : [];
  const items = [
    ...builtinItems,
    ...rows.map(r => {
      const pubUrl = r.kind === 'managed' && managedEnabled && !r.external_url
        ? agentOrigin(r.id).replace(/\/$/, '')
        : (r.external_url || managedPublic || '').replace(/\/$/, '');
      const intUrl = r.kind === 'managed' && r.upstream_port
        ? `http://127.0.0.1:${r.upstream_port}`
        : (r.external_url || managedInternal || pubUrl).replace(/\/$/, '');
      return {
        id: r.id,
        name: r.name,
        kind: r.kind,
        state: r.state,
        owner_id: actor.id,
        url: pubUrl,
        internal_url: intUrl,
        sync_modes: ['direct_api', 'outbound_runner'],
        created_at: r.created_at,
      };
    }),
  ];
  return { instances: items };
}

export async function resolveCodexWebTarget(actor, agentId, { allowOwnerId = null } = {}) {
  const managedPublic = (process.env.HUB_CODEXWEB_URL || '').replace(/\/$/, '');
  const managedInternal = (process.env.HUB_CODEXWEB_INTERNAL_URL || '').replace(/\/$/, '');
  const ownerId = allowOwnerId || actor.id;
  if (!agentId || agentId === DEFAULT_MANAGED_ID) {
    if (hasBuiltinDevCodexWeb) {
      const accessKey = await resolveDefaultDevKey();
      const intOrigin = new URL(managedInternal).origin;
      return {
        id: DEFAULT_MANAGED_ID,
        name: '内置托管 CodexWeb（开发预览）',
        kind: 'managed',
        ownerId,
        publicUrl: managedPublic || 'https://172.16.111.100:18788',
        apiBaseUrl: managedInternal,
        hostHeader: new URL(managedInternal).host,
        originHeader: intOrigin,
        forwardedProto: '',
        accessKey,
        managedPassword: '',
        upstreamPort: null,
        isDefaultManaged: true,
        runnerSecret: process.env.HUB_TUNING_RUNNER_SECRET || '',
      };
    }
    // Production mode: auto-resolve the member's own first ready CodexWeb instance (prefer managed over external)
    const fallbackRow = await one(
      `SELECT id FROM agents WHERE owner_id=$1 AND state='ready'
       ORDER BY CASE WHEN kind='managed' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
      [ownerId],
    );
    ensure(fallbackRow, 'NO_CODEXWEB_INSTANCE', '尚未配置可用的 CodexWeb 实例，请先在「智能体」页创建托管智能体或添加外部 CodexWeb', 404);
    agentId = fallbackRow.id;
  }
  const row = await one(
    `SELECT id, owner_id, name, kind, state, external_url, login_secret, upstream_port
     FROM agents WHERE id=$1 AND owner_id=$2`,
    [agentId, ownerId],
  );
  ensure(row, 'NOT_FOUND', '未找到指定的 CodexWeb 实例', 404);
  let accessKey = '';
  let managedPassword = '';
  try {
    const secret = unseal(row.id, 'login', row.login_secret);
    // Managed containers store `{ key, password }`; external entries store `{ access_key }`
    accessKey = String(secret?.access_key || secret?.key || '').trim();
    managedPassword = String(secret?.password || '').trim();
  } catch { /* ignore */ }
  const pub = row.kind === 'managed' && managedEnabled && !row.external_url
    ? agentOrigin(row.id).replace(/\/$/, '')
    : (row.external_url || managedPublic || '').replace(/\/$/, '');
  let apiBase = pub;
  let hostHeader = '';
  let originHeader = '';
  let forwardedProto = '';
  if (row.kind === 'managed' && row.upstream_port) {
    apiBase = `http://127.0.0.1:${row.upstream_port}`;
    try {
      const pu = new URL(pub);
      hostHeader = pu.host;
      originHeader = pu.origin;
      forwardedProto = pu.protocol.slice(0, -1);
    } catch {
      hostHeader = `127.0.0.1:${row.upstream_port}`;
      originHeader = apiBase;
    }
  } else {
    if (hasBuiltinDevCodexWeb && managedPublic && managedInternal) {
      try {
        const pu = new URL(pub);
        const mp = new URL(managedPublic);
        if (pu.hostname === mp.hostname && pu.port === mp.port) {
          apiBase = managedInternal;
        }
      } catch { /* ignore */ }
    }
    const au = new URL(apiBase);
    hostHeader = au.host;
    originHeader = au.origin;
  }
  const isDefaultManaged = Boolean(hasBuiltinDevCodexWeb && managedInternal && apiBase === managedInternal);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    ownerId: row.owner_id,
    state: row.state,
    publicUrl: pub,
    apiBaseUrl: apiBase,
    hostHeader,
    originHeader,
    forwardedProto,
    accessKey,
    managedPassword,
    upstreamPort: row.upstream_port || null,
    isDefaultManaged,
    // A14: NEVER expose platform HUB_TUNING_RUNNER_SECRET to external CodexWeb hosts!
    runnerSecret: isDefaultManaged ? (process.env.HUB_TUNING_RUNNER_SECRET || '') : '',
  };
}

/**
 * Server-side ONLY resolver for an active colleague CodexWeb grant (tuning_codexweb_grants).
 * NEVER exposes raw credentials outside this adapter.
 */
export async function resolveAuthorizedCodexWebTarget(grantRow) {
  ensure(grantRow && grantRow.status === 'active', 'CODEXWEB_GRANT_REVOKED', '同事的 CodexWeb 访问授权已撤销或失效', 403);
  return resolveCodexWebTarget({ id: grantRow.grantor_member_id }, grantRow.agent_id, {
    allowOwnerId: grantRow.grantor_member_id,
  });
}

const cwSessionCookieCache = new Map();
const CW_SESSION_CACHE_TTL_MS = 4 * 60 * 1000;

function cwSessionCacheKey(target) {
  const secret = String(target.accessKey || target.managedPassword || '');
  const secretHash = secret ? crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16) : 'none';
  return `${target.apiBaseUrl}|${target.hostHeader || ''}|${secretHash}`;
}

async function authenticateCodexWebFresh(target, baseHeaders) {
  if (target.accessKey) {
    const login = await httpJsonRequest(`${target.apiBaseUrl}/api/auth/key`, {
      method: 'POST',
      headers: baseHeaders,
      body: { key: target.accessKey },
    }).catch(() => ({ ok: false, setCookies: [] }));
    if (login.ok) {
      let effBase = target.apiBaseUrl;
      let effHeaders = baseHeaders;
      if (login.finalUrl && !target.upstreamPort) {
        try {
          const fu = new URL(login.finalUrl);
          if (fu.origin !== new URL(target.apiBaseUrl).origin) {
            effBase = fu.origin;
            effHeaders = { ...baseHeaders, host: fu.host, origin: fu.origin };
          }
        } catch { /* ignore */ }
      }
      let cookie = mergeCookieHeader('', login.setCookies || []);
      // Production managed containers also carry an admin password so project/skill/DSH/AGY routes succeed seamlessly
      if (target.managedPassword) {
        const adm = await httpJsonRequest(`${effBase}/api/auth/admin`, {
          method: 'POST',
          headers: { ...effHeaders, ...(cookie ? { cookie } : {}) },
          body: { password: target.managedPassword },
        }).catch(() => ({ ok: false, setCookies: [] }));
        if (adm.ok && adm.setCookies?.length) {
          cookie = mergeCookieHeader(cookie, adm.setCookies);
        }
      }
      return {
        authenticated: true,
        authMode: target.managedPassword ? 'managed_key_admin' : 'access_key',
        cookie,
        effBase,
        effHeaders,
      };
    }
  }
  if (target.managedPassword) {
    const login = await httpJsonRequest(`${target.apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: baseHeaders,
      body: { password: target.managedPassword },
    }).catch(() => ({ ok: false, setCookies: [] }));
    if (login.ok) {
      const cookie = login.setCookies.map(c => c.split(';', 1)[0]).join('; ');
      return {
        authenticated: true,
        authMode: 'managed_sso',
        cookie,
        effBase: target.apiBaseUrl,
        effHeaders: baseHeaders,
      };
    }
  }
  return null;
}

export async function openCodexWebSession(target, { bypassCache = false } = {}) {
  const origin = target.originHeader || new URL(target.apiBaseUrl).origin;
  const baseHeaders = {
    host: target.hostHeader,
    origin,
    ...(target.forwardedProto ? { 'x-forwarded-proto': target.forwardedProto } : {}),
    'x-codex-console': '1',
  };
  const cacheKey = cwSessionCacheKey(target);
  const now = Date.now();
  let auth = null;
  if (!bypassCache) {
    const hit = cwSessionCookieCache.get(cacheKey);
    if (hit && now - hit.cachedAt < CW_SESSION_CACHE_TTL_MS && hit.cookie) {
      auth = hit;
    }
  }
  if (!auth) {
    auth = await authenticateCodexWebFresh(target, baseHeaders);
    if (auth && auth.cookie) {
      if (cwSessionCookieCache.size > 64) {
        const oldestKey = cwSessionCookieCache.keys().next().value;
        if (oldestKey) cwSessionCookieCache.delete(oldestKey);
      }
      cwSessionCookieCache.set(cacheKey, { ...auth, cachedAt: Date.now() });
    }
  }
  if (auth) {
    let curAuth = auth;
    const execWithRetry = async (fn, p, opts = {}) => {
      const res = await fn(`${curAuth.effBase}${p}`, {
        ...opts,
        headers: {
          ...curAuth.effHeaders,
          ...(curAuth.cookie ? { cookie: curAuth.cookie } : {}),
          ...(opts.headers || {}),
        },
      });
      if ((res.status === 401 || res.status === 403) && curAuth.cookie) {
        cwSessionCookieCache.delete(cacheKey);
        const refreshed = await authenticateCodexWebFresh(target, baseHeaders);
        if (refreshed && refreshed.cookie) {
          curAuth = { ...refreshed, cachedAt: Date.now() };
          cwSessionCookieCache.set(cacheKey, curAuth);
          return fn(`${curAuth.effBase}${p}`, {
            ...opts,
            headers: {
              ...curAuth.effHeaders,
              cookie: curAuth.cookie,
              ...(opts.headers || {}),
            },
          });
        }
      }
      return res;
    };
    return {
      authenticated: true,
      authMode: curAuth.authMode,
      cookie: curAuth.cookie,
      req: (p, opts = {}) => execWithRetry(httpJsonRequest, p, opts),
      rawReq: (p, opts = {}) => execWithRetry(httpRawRequest, p, opts),
    };
  }
  // A14: Platform runner_secret header is ONLY allowed when contacting the internal default managed container!
  const allowRunnerSecret = Boolean(target.isDefaultManaged && target.runnerSecret);
  return {
    authenticated: false,
    authMode: allowRunnerSecret ? 'runner_secret' : 'unauthenticated',
    cookie: '',
    req: (p, opts = {}) =>
      httpJsonRequest(`${target.apiBaseUrl}${p}`, {
        ...opts,
        headers: {
          ...baseHeaders,
          ...(allowRunnerSecret ? { 'x-mesh-runner-secret': target.runnerSecret } : {}),
          ...(opts.headers || {}),
        },
      }),
    rawReq: (p, opts = {}) =>
      httpRawRequest(`${target.apiBaseUrl}${p}`, {
        ...opts,
        headers: {
          ...baseHeaders,
          ...(allowRunnerSecret ? { 'x-mesh-runner-secret': target.runnerSecret } : {}),
          ...(opts.headers || {}),
        },
      }),
  };
}

/** Verify live credential reachability for a granted colleague CodexWeb (never leaks secrets). */
export async function verifyAuthorizedCodexWebAuth(grantRow) {
  try {
    const target = await resolveAuthorizedCodexWebTarget(grantRow);
    const client = await openCodexWebSession(target);
    return {
      ok: Boolean(client.authenticated),
      auth_mode: target.kind === 'managed' ? 'managed_sso_proxy' : 'external_api_key',
      session_auth_mode: client.authMode,
      agent_id: target.id,
      agent_name: target.name,
      agent_kind: target.kind,
      public_url: target.publicUrl,
      is_default_managed: Boolean(target.isDefaultManaged),
    };
  } catch (err) {
    return {
      ok: false,
      auth_mode: grantRow?.auth_mode || 'external_api_key',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Push a delegated A2A or oversight dispatch to an authorized colleague CodexWeb using their active grant.
 * For dev-preview loopback DSH turns (`isDefaultManaged && harness === 'dsh'`), leaves execution to the
 * streaming outbound runner so full live DSH streaming + cancellation + token accounting works seamlessly.
 */
export async function pushAuthorizedCodexWebDispatch(grantRow, dispatchPayload) {
  const target = await resolveAuthorizedCodexWebTarget(grantRow);
  const harness = dispatchPayload.harness || 'dsh';
  const requiresModelTurn = dispatchPayload.action === 'dsh_turn'
    || (dispatchPayload.action === 'handoff_resume' && dispatchPayload.extra?.auto_resume !== false);
  if (target.isDefaultManaged && harness === 'dsh') {
    return { pushed: false, mode: 'outbound_runner_dsh', lifecycle_stage: 'queued_for_runner', target_public_url: target.publicUrl };
  }
  try {
    const client = await openCodexWebSession(target);
    if (!client.authenticated) {
      return { pushed: false, mode: 'outbound_runner', lifecycle_stage: 'queued_for_runner', reason: 'auth_unavailable' };
    }
    // T03 & A14: Only call bind-only /api/mesh/dispatch on default managed instance when NO real model turn is required!
    // When requiresModelTurn=true for codex/agy on managed-default, fall through to stock API / native worker so the turn actually executes!
    if (target.isDefaultManaged && target.runnerSecret && !requiresModelTurn) {
      const meshRes = await client.req('/api/mesh/dispatch', {
        method: 'POST',
        headers: { 'x-mesh-runner-secret': target.runnerSecret },
        body: dispatchPayload,
      }).catch(() => ({ ok: false, json: null }));
      if (meshRes.ok && meshRes.json?.sessionId) {
        const sid = String(meshRes.json.sessionId);
        const isPendingPlaceholder = sid.includes('_pending_');
        return {
          pushed: true,
          mode: 'delegated_direct_mesh_api',
          session_id: sid,
          session_url: meshRes.json.sessionUrl || target.publicUrl,
          session_bound: !isPendingPlaceholder,
          turn_started: false,
          requires_model_receipt: requiresModelTurn || isPendingPlaceholder,
          lifecycle_stage: isPendingPlaceholder ? 'pending_session_placeholder' : 'session_bound',
        };
      }
    }
    // Stock unmodified external/managed CodexWeb API for Codex harness (member's own access_key cookie ONLY — zero platform secrets!)
    if (harness === 'codex') {
      const tagPrefix = dispatchPayload.extra?.oversight_mode ? 'AM·监管' : `AM·TASK-${dispatchPayload.task_number ?? '?'}`;
      const title = `[${tagPrefix}] ${dispatchPayload.branch_title || dispatchPayload.branch_key}`;
      const targetFolder = dispatchPayload.session_project_path || dispatchPayload.project_path || '';
      let sid = (typeof dispatchPayload.session_id === 'string' && dispatchPayload.session_id.startsWith('ses_'))
        ? dispatchPayload.session_id
        : null;
      let preTurnUserCount = 0;
      if (!sid) {
        const createRes = await client.req('/api/sessions', {
          method: 'POST',
          body: { title, ...(targetFolder ? { folder: targetFolder } : {}) },
        });
        if (createRes.ok && createRes.json?.session?.id) {
          sid = String(createRes.json.session.id);
        }
      } else {
        const histPre = await client.req(`/api/sessions/${encodeURIComponent(sid)}/history?limit=120`, { method: 'GET', timeoutMs: 4000 }).catch(() => ({ ok: false, json: null }));
        if (histPre.ok && Array.isArray(histPre.json?.entries)) {
          preTurnUserCount = histPre.json.entries.filter(e => String(e?.kind || e?.data?.role || '').toLowerCase() === 'usermessage' || String(e?.data?.role || '').toLowerCase() === 'user').length;
        }
      }
      if (sid) {
        const emoji = dispatchPayload.extra?.oversight_mode ? '🛡️' : dispatchPayload.role === 'master' ? '🎯' : '🤝';
        const attnText = (dispatchPayload.extra?.oversight_mode
          ? `AM·监管·T${dispatchPayload.task_number ?? '?'}`
          : `AM·T${dispatchPayload.task_number ?? '?'}·${dispatchPayload.branch_key}`
        ).slice(0, 24);
        const patchRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          body: {
            attentionLabel: { emoji, text: attnText },
            ...(dispatchPayload.llm_model ? { model: String(dispatchPayload.llm_model) } : {}),
            ...(dispatchPayload.reasoning_effort ? { effort: String(dispatchPayload.reasoning_effort) } : {}),
          },
        }).catch(err => ({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }));
        let modelFallbackNote = null;
        if (!patchRes.ok && (dispatchPayload.llm_model || dispatchPayload.reasoning_effort)) {
          const errDetail = patchRes.json?.error?.message || patchRes.json?.error?.code || patchRes.error || `HTTP ${patchRes.status}`;
          modelFallbackNote = `目标 Codex 实例未能应用指定模型/思考强度 (${dispatchPayload.llm_model || '默认'}${dispatchPayload.reasoning_effort ? ` / ${dispatchPayload.reasoning_effort}` : ''})，已按目标实例默认配置继续执行：${String(errDetail).slice(0, 140)}`;
        }
        const baseTurnText = String(dispatchPayload.extra?.dsh_prompt || dispatchPayload.extra?.prompt || dispatchPayload.brief || '').trim();
        const warnLines = (!dispatchPayload.extra?.oversight_mode && Array.isArray(dispatchPayload.extra?.open_warnings))
          ? dispatchPayload.extra.open_warnings.slice(0, 6).map(w => w && w.title ? `- [finding_id=${w.id || 'warn'} | 范围=${w.target_scope || 'workflow'}] ${w.title}${w.recommended_action ? `｜建议：${String(w.recommended_action).slice(0, 160)}` : ''}` : '').filter(Boolean)
          : [];
        const syncLines = (!dispatchPayload.extra?.oversight_mode && dispatchPayload.role === 'master' && Array.isArray(dispatchPayload.extra?.lead_sync_notes))
          ? dispatchPayload.extra.lead_sync_notes.slice(-4).map(n => n ? `- [${n.branch_key || 'branch'}] ${String(n.summary || '').slice(0, 160)}` : '').filter(Boolean)
          : [];
        const turnPrefix = [
          warnLines.length ? `【独立监管非阻断纠偏提醒（异步随本轮送达 · 共 ${warnLines.length} 条）】\n${warnLines.join('\n')}` : '',
          syncLines.length ? `【子任务整改/三方同步简报（自动同步至主控）】\n${syncLines.join('\n')}` : '',
        ].filter(Boolean).join('\n\n');
        const dispatchMarker = dispatchPayload.dispatch_id ? `[AM-DISPATCH:${dispatchPayload.dispatch_id}]\n` : '';
        const turnText = turnPrefix && baseTurnText ? `${dispatchMarker}${turnPrefix}\n\n${baseTurnText}` : (baseTurnText ? `${dispatchMarker}${baseTurnText}` : '');
        const goalAct = String(dispatchPayload.extra?.goal_action || '').trim().toLowerCase();
        const goalObj = String(dispatchPayload.extra?.goal_objective || '').trim();
        if (goalAct === 'clear') {
          await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'DELETE', timeoutMs: 6000 }).catch(() => {});
        } else if (goalAct === 'set' && goalObj) {
          await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'POST', body: { objective: goalObj }, timeoutMs: 8000 }).catch(() => {});
        } else if (goalAct === 'update' && goalObj) {
          const gUpd = await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'PATCH', body: { objective: goalObj }, timeoutMs: 8000 }).catch(() => ({ ok: false }));
          if (!gUpd.ok) {
            await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'POST', body: { objective: goalObj }, timeoutMs: 8000 }).catch(() => {});
          }
        }
        if (turnText) {
          let turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
            method: 'POST',
            body: { text: turnText },
          }).catch(err => ({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }));
          if (!turnRes.ok && turnRes.status === 409 && dispatchPayload.extra?.steer_now === true) {
            const steerRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/steer`, {
              method: 'POST',
              body: { text: turnText },
            }).catch(err => ({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }));
            if (steerRes.ok) turnRes = steerRes;
          }
          // A07: NEVER swallow turn-start HTTP 503/5xx as success!
          if (!turnRes.ok) {
            return {
              pushed: false,
              mode: 'delegated_stock_codex_api',
              session_id: sid,
              session_url: `${target.publicUrl}/s/${encodeURIComponent(sid)}`,
              session_bound: true,
              turn_started: false,
              requires_model_receipt: true,
              lifecycle_stage: 'turn_start_failed',
              ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
              error: turnRes.json?.error?.message || turnRes.error || `POST /turns failed (HTTP ${turnRes.status || 0})`,
            };
          }
          return {
            pushed: true,
            mode: 'delegated_stock_codex_api',
            session_id: sid,
            session_url: `${target.publicUrl}/s/${encodeURIComponent(sid)}`,
            session_bound: true,
            turn_started: true,
            target_user_ordinal: preTurnUserCount,
            ...(modelFallbackNote ? { model_fallback_note: modelFallbackNote } : {}),
            requires_model_receipt: requiresModelTurn,
            lifecycle_stage: 'turn_dispatched',
          };
        }
        return {
          pushed: true,
          mode: 'delegated_stock_codex_api',
          session_id: sid,
          session_url: `${target.publicUrl}/s/${encodeURIComponent(sid)}`,
          session_bound: true,
          turn_started: false,
          requires_model_receipt: requiresModelTurn,
          lifecycle_stage: 'session_bound',
        };
      }
    }
    return { pushed: false, mode: 'outbound_runner', lifecycle_stage: 'queued_for_runner' };
  } catch (err) {
    return { pushed: false, mode: 'outbound_runner', lifecycle_stage: 'push_error', error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Issue a scoped passwordless launch URL for a colleague-authorized CodexWeb inside a workflow.
 * - For real managed AgentMesh container agents (when managedEnabled): issues a real one-time agent_access SSO ticket.
 * - For external or dev-preview managed CodexWeb: verifies active credential grant server-side and returns the session URL.
 * NEVER returns raw access_key or password!
 */
export async function issueDelegatedCodexWebLaunch(actor, grantRow, sessionUrl = '') {
  // Defense-in-depth privacy guard: NEVER mint a managed SSO ticket or return a session launch URL to anyone except the CodexWeb owner!
  ensure(
    actor && grantRow && String(actor.id) === String(grantRow.grantor_member_id),
    'CODEXWEB_OWNER_ONLY_LAUNCH',
    `隐私保护：禁止跨账号交互式打开同事 @${grantRow?.grantor_member_id || 'owner'} 的 CodexWeb（仅本人可直达访问）`,
    403,
  );
  const target = await resolveAuthorizedCodexWebTarget(grantRow);
  if (target.kind === 'managed' && target.id !== DEFAULT_MANAGED_ID && managedEnabled && actor.session) {
    const ticketUrl = await transaction(async cx => {
      const ticket = nonce();
      const session = sha(actor.session);
      await cx.query('DELETE FROM agent_access WHERE session_hash=$1 AND lease_hash IS NULL AND ticket_expires<=now()', [session]);
      const saved = await one(
        `INSERT INTO agent_access(ticket_hash,agent_id,session_hash)
         SELECT $1,$2,hash FROM web_sessions WHERE hash=$3 AND member_id=$4 AND expires_at>now() RETURNING agent_id`,
        [sha(ticket), target.id, session, actor.id],
        cx,
      );
      return saved ? `${agentOrigin(target.id)}/.agentmesh/launch#${ticket}` : null;
    });
    if (ticketUrl) {
      return {
        url: ticketUrl,
        sso_mode: 'managed_container_ticket',
        auth_verified: true,
        agent_id: target.id,
        agent_name: target.name,
        agent_kind: target.kind,
        grantor_member_id: grantRow.grantor_member_id,
      };
    }
  }
  const verified = await verifyAuthorizedCodexWebAuth(grantRow);
  return {
    url: sessionUrl || target.publicUrl,
    sso_mode: target.kind === 'managed' ? 'managed_preview_sso_proxy' : 'delegated_external_api_proxy',
    auth_verified: Boolean(verified.ok),
    agent_id: target.id,
    agent_name: target.name,
    agent_kind: target.kind,
    grantor_member_id: grantRow.grantor_member_id,
  };
}

export function mergeCookieHeader(baseCookie = '', setCookies = []) {
  const jar = new Map();
  for (const part of String(baseCookie || '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  for (const sc of (Array.isArray(setCookies) ? setCookies : [])) {
    const pair = String(sc || '').split(';', 1)[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function normalizeEffortList(rawEfforts = [], rawEffortOptions = []) {
  const map = new Map();
  if (Array.isArray(rawEffortOptions)) {
    for (const opt of rawEffortOptions) {
      const id = String(opt?.effort || opt?.id || opt?.value || '').trim();
      if (!id) continue;
      map.set(id, {
        id,
        label: String(opt?.name || opt?.label || id),
        description: String(opt?.description || ''),
      });
    }
  }
  if (Array.isArray(rawEfforts)) {
    for (const item of rawEfforts) {
      if (typeof item === 'string') {
        const id = item.trim();
        if (id && !map.has(id)) map.set(id, { id, label: id, description: '' });
      } else if (item && typeof item === 'object') {
        const id = String(item.id || item.effort || item.value || '').trim();
        if (id && !map.has(id)) {
          map.set(id, {
            id,
            label: String(item.name || item.label || id),
            description: String(item.description || ''),
          });
        }
      }
    }
  }
  return [...map.values()];
}

async function fetchLiveModelsByHarness(client, harnessStatus) {
  const result = { dsh: [], codex: [], agy: [] };
  if (!client?.authenticated) return result;

  const codexTask = (async () => {
    try {
      const res = await client.req('/api/codex/models', { timeoutMs: 4000 });
      const raw = Array.isArray(res.json?.models) ? res.json.models : [];
      result.codex = raw
        .map(m => {
          const id = String(m?.id || m?.model || '').trim();
          if (!id) return null;
          const efforts = normalizeEffortList(m?.efforts, m?.effortOptions);
          return {
            id,
            name: String(m?.displayName || m?.name || id),
            description: String(m?.description || '').slice(0, 220),
            provider: 'codex',
            provider_name: 'Codex',
            is_default: Boolean(m?.isDefault),
            default_effort: String(m?.defaultEffort || ''),
            efforts,
          };
        })
        .filter(Boolean);
    } catch { /* best-effort */ }
  })();

  const dshTask = (async () => {
    if (!harnessStatus?.dsh?.ready) return;
    try {
      const initRes = await client.rawReq('/integrations/dsh/', { method: 'GET', timeoutMs: 4000 });
      const mergedCookie = mergeCookieHeader(client.cookie || '', initRes.setCookies || []);
      const rpcRes = await client.req('/integrations/dsh/api/session/modelCatalog', {
        method: 'POST',
        headers: mergedCookie ? { cookie: mergedCookie } : {},
        body: {
          type: 'client-request',
          rpcId: `am-cat-${Date.now()}`,
          method: 'session/modelCatalog',
          payload: { args: {} },
        },
        timeoutMs: 5000,
      });
      const val = rpcRes.json?.result?.value;
      if (!val || !Array.isArray(val.groups)) return;
      const defProvider = String(val.default?.provider || '');
      const defModel = String(val.default?.model || '');
      const defEffort = String(val.default?.reasoningEffort || '');
      const models = [];
      for (const g of val.groups) {
        const providerId = String(g?.id || '');
        const providerName = String(g?.name || providerId || 'DSH');
        for (const m of (Array.isArray(g?.models) ? g.models : [])) {
          const id = String(m?.id || '').trim();
          if (!id) continue;
          const isDefault = Boolean(defModel && id === defModel && (!defProvider || providerId === defProvider));
          const efforts = normalizeEffortList(m?.reasoning?.efforts || m?.efforts || [], []);
          models.push({
            id,
            name: String(m?.name || id),
            description: String(m?.description || '').slice(0, 220),
            provider: providerId,
            provider_name: providerName,
            is_default: isDefault,
            default_effort: String(m?.reasoning?.defaultEffort || (isDefault ? defEffort : '') || (efforts[0]?.id || '')),
            efforts,
          });
        }
      }
      result.dsh = models;
    } catch { /* best-effort */ }
  })();

  const agyTask = (async () => {
    if (!harnessStatus?.agy?.ready) return;
    try {
      const listRes = await client.req('/integrations/agy/api/sessions', {
        method: 'GET',
        timeoutMs: 4000,
      });
      if (!listRes.ok) return;
      const sessions = Array.isArray(listRes.json?.sessions)
        ? listRes.json.sessions
        : (Array.isArray(listRes.json) ? listRes.json : []);
      // Prioritize active/running sessions because they are already hydrated in memory with configOptions
      const ordered = [...sessions].sort((a, b) => Number(Boolean(b?.running)) - Number(Boolean(a?.running)));

      const flattenAgyOptValues = (vals) => {
        const flat = [];
        for (const v of (Array.isArray(vals) ? vals : [])) {
          if (Array.isArray(v?.options)) {
            for (const sub of v.options) flat.push(sub);
          } else if (v && typeof v === 'object') {
            flat.push(v);
          }
        }
        return flat;
      };

      const extractConfigOptions = (cfg) => {
        const modelOptions = [];
        const effortOptions = [];
        let defaultEffort = '';
        for (const opt of (Array.isArray(cfg) ? cfg : [])) {
          const cat = String(opt?.category || opt?.id || '').toLowerCase();
          const vals = flattenAgyOptValues(opt?.options);
          if (cat === 'model' && !modelOptions.length) {
            for (const v of vals) {
              const id = String(v?.value || v?.id || '').trim();
              if (id) {
                modelOptions.push({
                  id,
                  name: String(v?.name || v?.label || id),
                  description: String(v?.description || ''),
                  is_default: Boolean(opt?.currentValue === id),
                });
              }
            }
          } else if ((cat.includes('thought') || cat.includes('think') || cat.includes('effort') || cat.includes('reason')) && !effortOptions.length) {
            defaultEffort = String(opt?.currentValue || '').trim();
            for (const v of vals) {
              const id = String(v?.value || v?.id || '').trim();
              if (id) {
                effortOptions.push({
                  id,
                  label: String(v?.name || v?.label || id),
                  description: String(v?.description || ''),
                });
              }
            }
          }
        }
        return { modelOptions, effortOptions, defaultEffort };
      };

      let found = { modelOptions: [], effortOptions: [], defaultEffort: '' };
      // 1. Check inline configOptions or read-only GET /sessions/:id?slim=1 across top 8 sessions (zero side-effects)
      for (const sess of ordered.slice(0, 8)) {
        const inlineCfg = Array.isArray(sess?.configOptions)
          ? sess.configOptions
          : (Array.isArray(sess?.snapshot?.configOptions) ? sess.snapshot.configOptions : []);
        if (inlineCfg.length) {
          found = extractConfigOptions(inlineCfg);
          if (found.modelOptions.length) break;
        }
        const sid = String(sess?.sessionId || sess?.id || '').trim();
        if (!sid) continue;
        const viewRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(sid)}?slim=1`, {
          method: 'GET',
          timeoutMs: 3000,
        }).catch(() => ({ ok: false, json: null }));
        if (viewRes.ok && Array.isArray(viewRes.json?.configOptions) && viewRes.json.configOptions.length) {
          found = extractConfigOptions(viewRes.json.configOptions);
          if (found.modelOptions.length) break;
        }
      }
      // 2. If no session was hydrated in memory yet, softly hydrate the most recent session via POST /open?slim=1 (zero token spend)
      if (!found.modelOptions.length && ordered.length) {
        const firstSid = String(ordered[0]?.sessionId || ordered[0]?.id || '').trim();
        if (firstSid) {
          const openRes = await client.req(`/integrations/agy/api/sessions/${encodeURIComponent(firstSid)}/open`, {
            method: 'POST',
            headers: { 'x-codexweb-agy': '1' },
            body: { slim: true },
            timeoutMs: 5000,
          }).catch(() => ({ ok: false, json: null }));
          if (openRes.ok && Array.isArray(openRes.json?.configOptions) && openRes.json.configOptions.length) {
            found = extractConfigOptions(openRes.json.configOptions);
          }
        }
      }

      result.agy = found.modelOptions.map(m => ({
        id: m.id,
        name: m.name,
        description: m.description || '',
        provider: 'agy',
        provider_name: 'AGY',
        is_default: m.is_default,
        default_effort: found.defaultEffort || found.effortOptions[0]?.id || '',
        efforts: found.effortOptions,
      }));
    } catch { /* best-effort */ }
  })();

  await Promise.all([codexTask, dshTask, agyTask]);
  return result;
}

export async function fetchCodexWebCatalog(actor, agentId, opts = {}) {
  const modelsOnly = Boolean(opts?.modelsOnly);
  const workflowId = String(opts?.workflowId || '').trim();
  const branchKey = String(opts?.branchKey || '').trim();
  const overseerId = String(opts?.overseerId || '').trim();
  const grantId = String(opts?.grantId || '').trim();
  let target;
  let delegatedCapabilityOnly = false;
  let fallbackToWorkflowInstance = false;
  let delegatedOwnerId = null;

  try {
    target = await resolveCodexWebTarget(actor, agentId);
  } catch (resolveErr) {
    // Privacy-safe capability read for delegated colleague branches, quota fallback grants, or independent overseers (models & efforts ONLY; zero private URLs/projects/skills!)
    if (modelsOnly && workflowId && grantId) {
      const gRow = await one(
        `SELECT g.id AS g_id, g.status AS g_status, g.grantor_member_id, g.agent_id AS g_agent_id,
                g.agent_name, g.agent_kind, g.auth_mode, w.created_by AS wf_created_by
         FROM tuning_codexweb_grants g
         JOIN tuning_workflows w ON w.id = g.workflow_id
         WHERE g.workflow_id = $1 AND g.id = $2 AND g.status = 'active'`,
        [workflowId, grantId],
      ).catch(() => null);
      const canReadGrantCaps = Boolean(
        gRow && (
          ['owner', 'admin'].includes(String(actor?.role || ''))
          || String(gRow.wf_created_by || '') === String(actor?.id || '')
          || String(gRow.grantor_member_id || '') === String(actor?.id || '')
        ),
      );
      if (canReadGrantCaps && gRow.g_id && (!agentId || String(gRow.g_agent_id) === String(agentId))) {
        target = await resolveAuthorizedCodexWebTarget({
          id: gRow.g_id,
          status: 'active',
          grantor_member_id: gRow.grantor_member_id,
          agent_id: gRow.g_agent_id,
          agent_name: gRow.agent_name,
          agent_kind: gRow.agent_kind,
          auth_mode: gRow.auth_mode,
        });
        delegatedCapabilityOnly = true;
        delegatedOwnerId = gRow.grantor_member_id || null;
      } else {
        throw resolveErr;
      }
    } else if (modelsOnly && workflowId && overseerId) {
      const ovRow = await one(
        `SELECT o.id, o.overseer_member_id, o.codexweb_grant_id, o.agent_id,
                w.created_by AS wf_created_by,
                g.id AS g_id, g.status AS g_status, g.grantor_member_id, g.agent_id AS g_agent_id,
                g.agent_name, g.agent_kind, g.auth_mode
         FROM tuning_overseers o
         JOIN tuning_workflows w ON w.id = o.workflow_id
         LEFT JOIN tuning_codexweb_grants g ON g.id = o.codexweb_grant_id AND g.status = 'active'
         WHERE o.workflow_id = $1 AND o.id = $2`,
        [workflowId, overseerId],
      ).catch(() => null);
      const canReadOvCaps = Boolean(
        ovRow && (
          ['owner', 'admin'].includes(String(actor?.role || ''))
          || String(ovRow.wf_created_by || '') === String(actor?.id || '')
          || String(ovRow.overseer_member_id || '') === String(actor?.id || '')
        ),
      );
      if (canReadOvCaps && ovRow.g_id && (!agentId || String(ovRow.g_agent_id) === String(agentId))) {
        target = await resolveAuthorizedCodexWebTarget({
          id: ovRow.g_id,
          status: 'active',
          grantor_member_id: ovRow.grantor_member_id,
          agent_id: ovRow.g_agent_id,
          agent_name: ovRow.agent_name,
          agent_kind: ovRow.agent_kind,
          auth_mode: ovRow.auth_mode,
        });
        delegatedCapabilityOnly = true;
        delegatedOwnerId = ovRow.grantor_member_id || ovRow.overseer_member_id || null;
      } else {
        throw resolveErr;
      }
    } else if (modelsOnly && workflowId && branchKey) {
      const row = await one(
        `SELECT b.codexweb_grant_id, b.target_agent_id, b.assignee_member_id, w.target_agent_id AS wf_agent_id,
                w.created_by AS wf_created_by,
                g.id AS g_id, g.status AS g_status, g.grantor_member_id, g.agent_id AS g_agent_id,
                g.agent_name, g.agent_kind, g.auth_mode
         FROM tuning_branches b
         JOIN tuning_workflows w ON w.id = b.workflow_id
         LEFT JOIN tuning_codexweb_grants g ON g.id = b.codexweb_grant_id AND g.status = 'active'
         WHERE b.workflow_id = $1 AND b.branch_key = $2`,
        [workflowId, branchKey],
      ).catch(() => null);
      const canReadBranchCaps = Boolean(
        row && (
          ['owner', 'admin'].includes(String(actor?.role || ''))
          || String(row.wf_created_by || '') === String(actor?.id || '')
          || String(row.assignee_member_id || '') === String(actor?.id || '')
        ),
      );
      if (canReadBranchCaps && row.g_id && String(row.g_agent_id) === String(agentId)) {
        target = await resolveAuthorizedCodexWebTarget({
          id: row.g_id,
          status: 'active',
          grantor_member_id: row.grantor_member_id,
          agent_id: row.g_agent_id,
          agent_name: row.agent_name,
          agent_kind: row.agent_kind,
          auth_mode: row.auth_mode,
        });
        delegatedCapabilityOnly = true;
        delegatedOwnerId = row.grantor_member_id || row.assignee_member_id || null;
      } else if (row) {
        target = await resolveCodexWebTarget(actor, row.wf_agent_id || DEFAULT_MANAGED_ID);
        fallbackToWorkflowInstance = true;
      } else {
        throw resolveErr;
      }
    } else {
      throw resolveErr;
    }
  }

  try {
    const client = await openCodexWebSession(target);
    // Fast-path: models-only capability query (also enforces strict privacy redaction for delegated colleague instances)
    if (modelsOnly || delegatedCapabilityOnly) {
      const [dshRes, agyRes, authRes] = await Promise.all([
        client.req('/api/integrations/dsh/status').catch(() => ({ ok: false, json: { state: 'unknown' } })),
        client.req('/api/integrations/agy/status').catch(() => ({ ok: false, json: { state: 'unknown' } })),
        client.req('/api/auth/state').catch(() => ({ ok: false, json: {} })),
      ]);
      const harnesses = {
        dsh: { state: dshRes.json?.state || 'unavailable', ready: dshRes.json?.state === 'ready' },
        codex: { state: authRes.json?.loggedIn ? 'ready' : 'configured_on_host', ready: Boolean(authRes.json?.loggedIn) },
        agy: { state: agyRes.json?.state || 'unavailable', ready: agyRes.json?.state === 'ready' },
      };
      const modelsByHarness = await fetchLiveModelsByHarness(client, harnesses);
      return {
        reachable: Boolean(client.authenticated || dshRes.ok || authRes.ok),
        instance: {
          id: delegatedCapabilityOnly ? 'delegated-redacted' : target.id,
          name: target.name,
          kind: target.kind,
          url: delegatedCapabilityOnly ? '' : target.publicUrl,
        },
        auth_mode: delegatedCapabilityOnly ? 'delegated_capability_only' : client.authMode,
        redacted_for_privacy: delegatedCapabilityOnly,
        delegated_capability_only: delegatedCapabilityOnly,
        ...(delegatedOwnerId ? { delegated_owner_id: delegatedOwnerId } : {}),
        ...(fallbackToWorkflowInstance ? { fallback_to_workflow_instance: true } : {}),
        workspace_root: '',
        harnesses,
        models_by_harness: modelsByHarness,
        projects: [],
        skills: [],
      };
    }

    // Fallback to /api/mesh/catalog ONLY on internal default managed container (A14: never leak runnerSecret externally!)
    if (!client.authenticated && target.isDefaultManaged && target.runnerSecret) {
      const cat = await client.req('/api/mesh/catalog');
      if (cat.ok && cat.json) {
        return {
          reachable: true,
          instance: { id: target.id, name: target.name, kind: target.kind, url: target.publicUrl },
          auth_mode: 'runner_secret',
          models_by_harness: { dsh: [], codex: [], agy: [] },
          ...cat.json,
        };
      }
    }

    const [projRes, dshRes, agyRes, authRes] = await Promise.all([
      client.req('/api/projects').catch(() => ({ ok: false, json: {} })),
      client.req('/api/integrations/dsh/status').catch(() => ({ ok: false, json: { state: 'unknown' } })),
      client.req('/api/integrations/agy/status').catch(() => ({ ok: false, json: { state: 'unknown' } })),
      client.req('/api/auth/state').catch(() => ({ ok: false, json: {} })),
    ]);

    const rawProjects = Array.isArray(projRes.json?.projects) ? projRes.json.projects : [];
    const detailedProjects = [];
    const skillMap = new Map();

    const normSkill = (s, inheritedFrom = null) => (
      typeof s === 'string'
        ? { name: s, description: '', inheritedFrom }
        : { name: String(s?.name || s?.id || ''), description: String(s?.description || ''), inheritedFrom: s?.inheritedFrom || inheritedFrom }
    );

    // Discover workspace-root shared skills strictly from the TARGET CodexWeb instance:
    // - For default managed preview: read mounted /workspace/.agents/skills directly.
    // - For external/colleague CodexWeb: probe THAT instance's own /api/files?path=.agents/skills (never leak host local skills!).
    const sharedRootSkills = [];
    if (target.isDefaultManaged) {
      try {
        const wsRoot = path.resolve(process.env.HUB_WORKSPACE_ROOT || '/workspace');
        const sharedDir = path.join(wsRoot, '.agents', 'skills');
        const entries = await fs.readdir(sharedDir, { withFileTypes: true });
        for (const ent of entries) {
          if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.')) continue;
          const mdPath = path.join(sharedDir, ent.name, 'SKILL.md');
          try {
            const md = await fs.readFile(mdPath, 'utf8');
            const dm = /^description\s*:\s*(.*)$/m.exec(md);
            const desc = dm ? dm[1].replace(/^['"]|['"]$/g, '').trim().slice(0, 200) : '';
            sharedRootSkills.push({ name: ent.name, description: desc, inheritedFrom: '工作区共享 (.agents/skills)' });
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    } else {
      try {
        const rootDirRes = await client.req('/api/files?path=.agents/skills', { timeoutMs: 3000 }).catch(() => ({ ok: false, json: {} }));
        const entries = Array.isArray(rootDirRes.json?.entries)
          ? rootDirRes.json.entries
          : (Array.isArray(rootDirRes.json?.items) ? rootDirRes.json.items : []);
        for (const ent of entries) {
          const isDir = ent?.type === 'directory' || ent?.kind === 'directory' || ent?.isDirectory === true;
          const nm = String(ent?.name || '').trim();
          if (!isDir || !nm || nm.startsWith('.')) continue;
          const mdRes = await client.req(`/api/files/view?path=${encodeURIComponent(`.agents/skills/${nm}/SKILL.md`)}`, { timeoutMs: 2500 }).catch(() => ({ ok: false }));
          if (mdRes.ok && typeof mdRes.text === 'string' && mdRes.text.length > 0) {
            const dm = /^description\s*:\s*(.*)$/m.exec(mdRes.text);
            const desc = dm ? dm[1].replace(/^['"]|['"]$/g, '').trim().slice(0, 200) : '';
            sharedRootSkills.push({ name: nm, description: desc, inheritedFrom: '远端工作区共享 (.agents/skills)' });
          }
        }
      } catch { /* ignore */ }
    }

    for (const p of rawProjects) {
      const setRes = await client.req(`/api/projects/${encodeURIComponent(p.id)}/settings`).catch(() => ({ ok: false, json: {} }));
      const ownSkills = (Array.isArray(setRes.json?.skills) ? setRes.json.skills : []).map(s => normSkill(s)).filter(s => s.name);
      const inheritedBlocks = Array.isArray(setRes.json?.inherited) ? setRes.json.inherited : [];
      const inheritedSkills = inheritedBlocks.flatMap(b =>
        (Array.isArray(b.skills) ? b.skills.map(s => normSkill(s, b.project?.name || b.project?.path || null)) : []),
      ).filter(s => s.name);
      const existingNames = new Set([...ownSkills, ...inheritedSkills].map(s => s.name));
      for (const sh of sharedRootSkills) {
        if (!existingNames.has(sh.name)) {
          inheritedSkills.push(sh);
          existingNames.add(sh.name);
        }
      }
      const allProjectSkills = [...ownSkills, ...inheritedSkills];
      for (const s of allProjectSkills) {
        const key = s.name;
        if (key && !skillMap.has(key)) {
          skillMap.set(key, {
            name: key,
            description: s.description || '',
            project_path: p.path,
            project_name: p.name,
            inherited_from: s.inheritedFrom || null,
          });
        }
      }
      detailedProjects.push({
        id: p.id,
        name: p.name,
        path: p.path,
        parent_id: p.parentId || null,
        agents_md: typeof setRes.json?.agents === 'string' ? setRes.json.agents : '',
        agents_revision: setRes.json?.revision || 'missing',
        skills: ownSkills.map(s => ({ name: s.name, description: s.description || '' })),
        inherited_skills: inheritedSkills.map(s => ({ name: s.name, description: s.description || '', from: s.inheritedFrom })),
      });
    }
    for (const sh of sharedRootSkills) {
      if (!skillMap.has(sh.name)) {
        skillMap.set(sh.name, {
          name: sh.name,
          description: sh.description || '',
          project_path: '',
          project_name: '工作区共享',
          inherited_from: sh.inheritedFrom,
        });
      }
    }

    const harnesses = {
      dsh: { state: dshRes.json?.state || 'unavailable', ready: dshRes.json?.state === 'ready' },
      codex: { state: authRes.json?.loggedIn ? 'ready' : 'configured_on_host', ready: Boolean(authRes.json?.loggedIn) },
      agy: { state: agyRes.json?.state || 'unavailable', ready: agyRes.json?.state === 'ready' },
    };
    const modelsByHarness = await fetchLiveModelsByHarness(client, harnesses);

    return {
      reachable: projRes.ok,
      instance: { id: target.id, name: target.name, kind: target.kind, url: target.publicUrl },
      auth_mode: client.authMode,
      workspace_root: projRes.json?.workspaceRoot || '',
      harnesses,
      models_by_harness: modelsByHarness,
      projects: detailedProjects,
      skills: [...skillMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      instance: {
        id: delegatedCapabilityOnly ? 'delegated-redacted' : target.id,
        name: target.name,
        kind: target.kind,
        url: delegatedCapabilityOnly ? '' : target.publicUrl,
      },
      redacted_for_privacy: delegatedCapabilityOnly,
      harnesses: {
        dsh: { state: 'unreachable', ready: false },
        codex: { state: 'unreachable', ready: false },
        agy: { state: 'unreachable', ready: false },
      },
      models_by_harness: { dsh: [], codex: [], agy: [] },
      projects: [],
      skills: [],
    };
  }
}

export async function saveCodexWebAgentsPreset(actor, { agent_id, project_id, text, revision }) {
  const target = await resolveCodexWebTarget(actor, agent_id);
  const client = await openCodexWebSession(target);
  ensure(client.authenticated, 'CODEXWEB_AUTH_FAILED', '无法认证到目标 CodexWeb 以写入项目 AGENTS.md，请检查该实例的 Access Key', 502);
  const res = await client.req(`/api/projects/${encodeURIComponent(project_id)}/agents`, {
    method: 'PUT',
    body: { text, revision },
  });
  ensure(res.ok, 'CODEXWEB_WRITE_FAILED', res.json?.error?.message || `写入目标 CodexWeb AGENTS.md 失败 (HTTP ${res.status})`, res.status || 502);
  return {
    ok: true,
    instance_id: target.id,
    project_id,
    revision: res.json?.revision || null,
    agents_md: res.json?.agents ?? text,
  };
}

/**
 * Direct push dispatch for external CodexWeb instances reachable via HTTP/HTTPS.
 * - For `codex` harness on a stock external CodexWeb: creates session via `POST /api/sessions` + sends overlay turn via `POST /api/sessions/:id/turns`!
 * - For AgentMesh-aware CodexWeb (with `/api/mesh/dispatch`): uses native harness-routed dispatch (`dsh` / `codex` / `agy`).
 * If external CodexWeb is behind NAT (not directly reachable), returns `{ queued_for_runner: true }` so its outbound polling runner picks it up.
 */
export async function pushExternalCodexWebDispatch(actor, targetAgentId, dispatchPayload) {
  const target = await resolveCodexWebTarget(actor, targetAgentId);
  if (target.id === DEFAULT_MANAGED_ID) return { pushed: false, mode: 'outbound_runner' };
  try {
    const client = await openCodexWebSession(target);
    if (!client.authenticated) return { pushed: false, mode: 'outbound_runner', reason: 'auth_unavailable' };
    // A14: Only call internal /api/mesh/dispatch with platform runnerSecret on default managed instance!
    if (target.isDefaultManaged && target.runnerSecret) {
      const meshRes = await client.req('/api/mesh/dispatch', {
        method: 'POST',
        headers: { 'x-mesh-runner-secret': target.runnerSecret },
        body: dispatchPayload,
      });
      if (meshRes.ok && meshRes.json?.sessionId) {
        const sid = String(meshRes.json.sessionId);
        return {
          pushed: true,
          mode: 'direct_mesh_api',
          session_id: sid,
          session_url: meshRes.json.sessionUrl || `${target.publicUrl}`,
          requires_model_receipt: sid.includes('_pending_') || dispatchPayload.action === 'dsh_turn',
        };
      }
    }
    // Fallback for stock unmodified external CodexWeb when harness === 'codex': standard POST /api/sessions!
    if (dispatchPayload.harness === 'codex') {
      const title = `[AM·TASK-${dispatchPayload.task_number ?? '?'}] ${dispatchPayload.branch_title}`;
      const createRes = await client.req('/api/sessions', {
        method: 'POST',
        body: { title, cwd: dispatchPayload.session_project_path || dispatchPayload.project_path },
      });
      if (createRes.ok && createRes.json?.session?.id) {
        const sid = createRes.json.session.id;
        // Tag using CodexWeb's native "..." -> 重点关注 + 备注 (attentionLabel) API — zero custom UI patches needed!
        const emoji = dispatchPayload.role === 'master' ? '🎯' : dispatchPayload.track === 'track_fast' ? '⚡' : '🧪';
        const attnText = (dispatchPayload.task_number ? `AM·T${dispatchPayload.task_number}·${dispatchPayload.branch_key}` : `AM·${dispatchPayload.branch_key}`).slice(0, 24);
        await client.req(`/api/sessions/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          body: {
            attentionLabel: { emoji, text: attnText },
            ...(dispatchPayload.llm_model ? { model: String(dispatchPayload.llm_model) } : {}),
            ...(dispatchPayload.reasoning_effort ? { effort: String(dispatchPayload.reasoning_effort) } : {}),
          },
        }).catch(() => {});
        const extGoalAct = String(dispatchPayload.extra?.goal_action || '').trim().toLowerCase();
        const extGoalObj = String(dispatchPayload.extra?.goal_objective || '').trim();
        if (extGoalAct === 'set' && extGoalObj) {
          await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'POST', body: { objective: extGoalObj }, timeoutMs: 8000 }).catch(() => {});
        } else if (extGoalAct === 'update' && extGoalObj) {
          const gUpd = await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'PATCH', body: { objective: extGoalObj }, timeoutMs: 8000 }).catch(() => ({ ok: false }));
          if (!gUpd.ok) {
            await client.req(`/api/sessions/${encodeURIComponent(sid)}/goal`, { method: 'POST', body: { objective: extGoalObj }, timeoutMs: 8000 }).catch(() => {});
          }
        }
        const extTurnText = String(dispatchPayload.extra?.dsh_prompt || dispatchPayload.extra?.prompt || dispatchPayload.brief || '').trim();
        if (extTurnText) {
          let turnRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
            method: 'POST',
            body: { text: extTurnText },
          }).catch(err => ({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }));
          if (!turnRes.ok && turnRes.status === 409 && dispatchPayload.extra?.steer_now === true) {
            const steerRes = await client.req(`/api/sessions/${encodeURIComponent(sid)}/steer`, {
              method: 'POST',
              body: { text: extTurnText },
            }).catch(err => ({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }));
            if (steerRes.ok) turnRes = steerRes;
          }
          if (!turnRes.ok) {
            return {
              pushed: false,
              mode: 'direct_stock_codex_api',
              session_id: sid,
              session_url: `${target.publicUrl}/s/${encodeURIComponent(sid)}`,
              turn_started: false,
              error: turnRes.json?.error?.message || turnRes.error || `POST /turns failed (HTTP ${turnRes.status || 0})`,
            };
          }
        }
        return {
          pushed: true,
          mode: 'direct_stock_codex_api',
          session_id: sid,
          session_url: `${target.publicUrl}/s/${encodeURIComponent(sid)}`,
          turn_started: Boolean(dispatchPayload.brief),
          requires_model_receipt: dispatchPayload.action === 'dsh_turn',
        };
      }
    }
    return { pushed: false, mode: 'outbound_runner' };
  } catch (err) {
    return { pushed: false, mode: 'outbound_runner', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Read a workspace file (such as SKILL.md) from a managed or external CodexWeb via native /api/files/view. */
export async function readCodexWebFile(actor, agentId, relPath) {
  const target = await resolveCodexWebTarget(actor, agentId || DEFAULT_MANAGED_ID);
  const client = await openCodexWebSession(target);
  const res = await client.req(`/api/files/view?path=${encodeURIComponent(String(relPath || '').replace(/^\/+/, ''))}`, { timeoutMs: 4000 });
  if (!res.ok) return null;
  return typeof res.text === 'string' ? res.text : null;
}

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function sanitizeSkillName(raw) {
  const s = String(raw || '').trim();
  if (!s || s.includes('/') || s.includes('\\') || s.startsWith('.') || /[\x00-\x1f\x7f]/.test(s) || s.length > 120) {
    return '';
  }
  return s;
}

async function collectCanonicalSkillFiles(rootDir) {
  const out = [];
  let totalBytes = 0;
  let totalFileCount = 0;
  let limitError = null;
  const walk = async (relPrefix) => {
    const abs = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
    const entries = await fs.readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === '__pycache__' || ent.name === 'node_modules') continue;
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(rootDir, rel);
      if (ent.isDirectory()) {
        await walk(rel);
      } else if (ent.isFile()) {
        totalFileCount += 1;
        // A08: NEVER silently truncate files when exceeding CodexWeb upload limits!
        if (totalFileCount > MAX_SKILL_UPLOAD_FILES) {
          limitError = `SKILL_FILE_LIMIT_EXCEEDED: skill contains ${totalFileCount} files (max ${MAX_SKILL_UPLOAD_FILES})`;
          continue;
        }
        const buf = await fs.readFile(full);
        if (totalBytes + buf.length > MAX_SKILL_UPLOAD_BYTES) {
          limitError = `SKILL_SIZE_LIMIT_EXCEEDED: skill exceeds ${MAX_SKILL_UPLOAD_BYTES} bytes`;
          continue;
        }
        totalBytes += buf.length;
        out.push({ rel, buf, size: buf.length, sha256: sha256Hex(buf) });
      }
    }
  };
  await walk('');
  // Ensure SKILL.md is always first for clean deterministic manifest ordering
  out.sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)));
  return { files: out, totalBytes, totalFileCount, limitExceeded: Boolean(limitError), limitError };
}

/**
 * Resolve a canonical skill directory from AgentMesh's mounted skill library (/workspace).
 * Returns { name, sourceDir, skillMdSha256, bundleSha256, files: [{ rel, buf, size, sha256 }], totalBytes } or limitExceeded descriptor or null.
 */
export async function resolveCanonicalSkillBundle(rawSkillName, preferredProjectPath = '') {
  const name = sanitizeSkillName(rawSkillName);
  if (!name) return null;
  const tplRoot = getTemplateSkillsRoot();
  const hasWsRoot = Boolean(process.env.HUB_WORKSPACE_ROOT);
  const wsRoot = hasWsRoot ? path.resolve(process.env.HUB_WORKSPACE_ROOT) : '';
  const pref = String(preferredProjectPath || '').trim().replace(/^\/+|\/+$/g, '');
  const candidates = [
    // 1. User-imported custom & preset template skills (persisted under HUB_OBJECT_DIR/template-skills/)
    { dir: path.join(tplRoot, name), root: tplRoot },
    // 2. Explicit mounted workspace root (dev-preview sandbox ONLY; allows live skill hot-reload tests)
    ...(hasWsRoot ? [
      ...(pref && isAmCategoryPath(pref) ? [{ dir: path.join(wsRoot, pref, '.agents', 'skills', name), root: wsRoot }] : []),
      { dir: path.join(wsRoot, 'projects', '推理框架优化', '.agents', 'skills', name), root: wsRoot },
      { dir: path.join(wsRoot, '.agents', 'skills', name), root: wsRoot },
      ...(pref ? [{ dir: path.join(wsRoot, pref, '.agents', 'skills', name), root: wsRoot }] : []),
    ] : []),
    // 3. Authorized bundled Inference-Toolbox skills (zero unauthorized operator skills)
    { dir: path.join(BUNDLED_INFERENCE_SKILLS_DIR, name), root: BUNDLED_INFERENCE_SKILLS_DIR },
  ];
  const seen = new Set();
  for (const { dir, root } of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved) || !(resolved === root || resolved.startsWith(root + path.sep))) continue;
    seen.add(resolved);
    const mdPath = path.join(resolved, 'SKILL.md');
    const st = await fs.stat(mdPath).catch(() => null);
    if (!st || !st.isFile()) continue;
    const { files, totalBytes, totalFileCount, limitExceeded, limitError } = await collectCanonicalSkillFiles(resolved);
    if (limitExceeded) {
      return {
        name,
        sourceDir: path.relative(root, resolved),
        limitExceeded: true,
        error: limitError,
        totalFileCount,
        totalBytes,
        files: [],
        skillMdSha256: null,
        bundleSha256: null,
      };
    }
    const skillMdEntry = files.find(f => f.rel === 'SKILL.md');
    if (!skillMdEntry) continue;
    const digestHash = crypto.createHash('sha256');
    for (const f of files) {
      digestHash.update(f.rel);
      digestHash.update('\0');
      digestHash.update(String(f.size));
      digestHash.update('\0');
      digestHash.update(f.buf);
      digestHash.update('\0');
    }
    return {
      name,
      sourceDir: path.relative(root, resolved),
      limitExceeded: false,
      skillMdSha256: skillMdEntry.sha256,
      bundleSha256: digestHash.digest('hex'),
      files,
      totalBytes,
    };
  }
  return null;
}

function buildSkillMultipartPayload(skillName, files) {
  const boundary = `----AMSkillSync${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  const manifest = JSON.stringify({ name: skillName, files: files.map(f => f.rel) });
  chunks.push(Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="manifest"\r\n\r\n`
    + `${manifest}\r\n`,
    'utf8',
  ));
  for (const f of files) {
    const safeFilename = path.basename(f.rel).replace(/["\r\n]/g, '_');
    chunks.push(Buffer.from(
      `--${boundary}\r\n`
      + `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n`
      + `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8',
    ));
    chunks.push(f.buf);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

async function readRemoteFileBytes(client, relPath) {
  const res = await client.rawReq(`/api/files/view?path=${encodeURIComponent(relPath.replace(/^\/+/, ''))}`, {
    method: 'GET',
    timeoutMs: 4000,
  }).catch(() => ({ ok: false, status: 0, buffer: Buffer.alloc(0) }));
  if (!res.ok || !res.buffer) return null;
  // Distinguish non-empty / empty regular files cleanly via HTTP 200
  return {
    buf: res.buffer,
    sha256: sha256Hex(res.buffer),
    bytes: res.buffer.length,
    path: relPath,
  };
}

async function readLocalWorkspaceFileBytes(relPath) {
  const wsRoot = path.resolve(process.env.HUB_WORKSPACE_ROOT || '/workspace');
  const cleaned = String(relPath || '').replace(/^\/+/, '');
  if (!cleaned) return null;
  const full = path.resolve(wsRoot, cleaned);
  if (full !== wsRoot && !full.startsWith(wsRoot + path.sep)) return null;
  const buf = await fs.readFile(full).catch(() => null);
  if (!buf) return null;
  return { buf, bytes: buf.length, sha256: sha256Hex(buf) };
}

/**
 * A08: Verify EVERY file in a canonical skill bundle (SKILL.md + scripts + references + templates)
 * against the remote CodexWeb directory by relative path, byte length, and SHA256 digest!
 * When targeting the co-located managed CodexWeb (`useLocalWorkspace=true`), reads directly from
 * the shared read-only `/workspace` mount (0 HTTP calls, identical full-directory SHA256 fidelity!).
 * Also snapshots existing remote files (when captureBackup=true) so failed overwrites can roll back safely.
 */
async function verifyRemoteSkillBundle(client, skillBaseRel, bundle, { captureBackup = false, useLocalWorkspace = false } = {}) {
  const readBytes = (relP) => useLocalWorkspace
    ? readLocalWorkspaceFileBytes(relP)
    : readRemoteFileBytes(client, relP);
  const skillMdPath = `${skillBaseRel}/SKILL.md`;
  const remoteMd = await readBytes(skillMdPath);
  if (!remoteMd) {
    return { exists: false, upToDate: false, remoteSkillMdSha256: null, driftFiles: [{ rel: 'SKILL.md', reason: 'missing' }], backupFiles: [] };
  }
  const driftFiles = [];
  const backupFiles = captureBackup ? [{ rel: 'SKILL.md', buf: remoteMd.buf }] : [];
  if (remoteMd.sha256 !== bundle.skillMdSha256) {
    driftFiles.push({
      rel: 'SKILL.md',
      reason: 'sha_mismatch',
      expected_sha256: bundle.skillMdSha256.slice(0, 12),
      actual_sha256: remoteMd.sha256.slice(0, 12),
    });
  }
  // Check ALL auxiliary files in parallel batches of 8 for speed + full-directory fidelity
  const auxFiles = bundle.files.filter(f => f.rel !== 'SKILL.md');
  for (let i = 0; i < auxFiles.length; i += 8) {
    const batch = auxFiles.slice(i, i + 8);
    const checks = await Promise.all(batch.map(async f => {
      const rem = await readBytes(`${skillBaseRel}/${f.rel}`);
      return { f, rem };
    }));
    for (const { f, rem } of checks) {
      if (!rem) {
        driftFiles.push({ rel: f.rel, reason: 'missing', expected_sha256: f.sha256.slice(0, 12) });
      } else {
        if (captureBackup) backupFiles.push({ rel: f.rel, buf: rem.buf });
        if (rem.bytes !== f.size || rem.sha256 !== f.sha256) {
          driftFiles.push({
            rel: f.rel,
            reason: 'sha_mismatch',
            expected_sha256: f.sha256.slice(0, 12),
            actual_sha256: rem.sha256.slice(0, 12),
          });
        }
      }
    }
  }
  return {
    exists: true,
    upToDate: driftFiles.length === 0,
    remoteSkillMdSha256: remoteMd.sha256,
    driftFiles,
    backupFiles,
  };
}

function buildAgentBootstrapPrompt({ projectPath, taskSubdir = '', projectActionNeeded, skillsToInstall = [], skillsToOverwrite = [], skillsBlocked = [], reason = '' }) {
  const safeTaskSub = String(taskSubdir || '').trim().replace(/^\/+|\/+$/g, '');
  const taskFullPath = safeTaskSub ? `${projectPath}/${safeTaskSub}` : '';
  const lines = [
    '【A2A 环境自举前置指令（直连 API 自动同步降级兜底；本指令仅表示要求自举，不代表远端已完成）】',
    reason ? `降级原因：${reason}` : '',
    `目标 CodexWeb 大类 Project 路径：${projectPath}${taskFullPath ? `｜任务会话子目录：${taskFullPath}` : ''}`,
    projectActionNeeded ? `1. 若工作区尚无 \`${projectPath}\` 目录或未注册同名 Project，请先创建并注册；${taskFullPath ? `同时在其下新建任务子目录 \`${taskFullPath}\` 存放本次任务会话与中间产物。` : ''}` : (taskFullPath ? `1. 请在已有大类 Project \`${projectPath}\` 下复用或新建任务子目录 \`${taskFullPath}\` 存放本次任务会话。` : ''),
    skillsToInstall.length ? `2. 缺失以下必装 Skill，请完整安装目录到 \`${projectPath}/.agents/skills/<name>/\`：${skillsToInstall.map(s => `${s.name}(预期整包摘要=${(s.canonical_bundle_sha256 || s.canonical_sha256 || '').slice(0, 12)})`).join('、')}` : '',
    skillsToOverwrite.length ? `3. 以下 Skill 存在主文件或辅助脚本版本漂移，请用完整最新版覆盖升级：${skillsToOverwrite.map(s => `${s.name}(预期整包摘要=${(s.canonical_bundle_sha256 || s.canonical_sha256 || '').slice(0, 12)})`).join('、')}` : '',
    skillsBlocked.length ? `4. 以下 Skill 在中心源不可用或超限，请人工或从源仓库核查安装：${skillsBlocked.map(s => `${s.name}(${s.error})`).join('、')}` : '',
    '5. 推理框架调优标准 Skill 源仓库参考：https://github.com/wio1997/Inference-Toolbox/tree/main/skills ；完成环境自举与整包核验后，再按交接任务目标推进并回报进展。',
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * Live readiness preflight check for colleague acceptance UI (and pre-bootstrap audit):
 * Probes the colleague's selected CodexWeb for registered projects, optional AM-* task subdir,
 * and WHOLE-DIRECTORY SHA256 freshness of required skills.
 */
export async function inspectCodexWebReadiness(actor, { agentId = DEFAULT_MANAGED_ID, projectPath = '', taskSubdir = '', requiredSkills = [], allowOwnerId = null } = {}) {
  const target = await resolveCodexWebTarget(actor, agentId || DEFAULT_MANAGED_ID, { allowOwnerId });
  const reqSkills = [...new Set((Array.isArray(requiredSkills) ? requiredSkills : []).map(sanitizeSkillName).filter(Boolean))];
  const recommendedPath = normalizeSafeProjectPath(projectPath || AM_PROJECT_CATEGORIES.inference.path, AM_PROJECT_CATEGORIES.inference.path);
  const safeTaskSub = String(taskSubdir || '').trim().replace(/[\\/]+/g, '-').replace(/^[-.\s]+|[-.\s]+$/g, '');
  const taskSubdirPath = safeTaskSub && isAmCategoryPath(recommendedPath) ? `${recommendedPath}/${safeTaskSub}` : null;
  try {
    const client = await openCodexWebSession(target);
    const projRes = await client.req('/api/projects', { timeoutMs: 5000 }).catch(() => ({ ok: false, json: {} }));
    const rawProjects = Array.isArray(projRes.json?.projects) ? projRes.json.projects : [];
    const matchedProject = rawProjects.find(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === recommendedPath) || null;
    const matchedTaskSubdir = taskSubdirPath
      ? (rawProjects.find(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === taskSubdirPath) || null)
      : null;
    const details = [];
    for (const skName of reqSkills) {
      const canonical = await resolveCanonicalSkillBundle(skName, recommendedPath);
      if (!canonical) {
        details.push({ name: skName, status: 'canonical_unavailable', canonical_sha256: null, canonical_bundle_sha256: null, remote_sha256: null, location: null, drift_files: [] });
        continue;
      }
      if (canonical.limitExceeded) {
        details.push({ name: skName, status: 'bundle_limit_exceeded', error: canonical.error, canonical_sha256: null, canonical_bundle_sha256: null, remote_sha256: null, location: null, drift_files: [] });
        continue;
      }
      const localBase = `${recommendedPath}/.agents/skills/${skName}`;
      const localCheck = await verifyRemoteSkillBundle(client, localBase, canonical, { useLocalWorkspace: target.isDefaultManaged === true });
      if (localCheck.exists) {
        details.push({
          name: skName,
          status: localCheck.upToDate ? 'up_to_date' : 'outdated',
          canonical_sha256: canonical.skillMdSha256,
          canonical_bundle_sha256: canonical.bundleSha256,
          remote_sha256: localCheck.remoteSkillMdSha256,
          location: `${localBase}/SKILL.md`,
          files_count: canonical.files.length,
          drift_files: localCheck.driftFiles,
        });
        continue;
      }
      const sharedBase = `.agents/skills/${skName}`;
      const sharedCheck = await verifyRemoteSkillBundle(client, sharedBase, canonical, { useLocalWorkspace: target.isDefaultManaged === true });
      if (sharedCheck.exists && sharedCheck.upToDate) {
        details.push({
          name: skName,
          status: 'up_to_date_shared',
          canonical_sha256: canonical.skillMdSha256,
          canonical_bundle_sha256: canonical.bundleSha256,
          remote_sha256: sharedCheck.remoteSkillMdSha256,
          location: `${sharedBase}/SKILL.md`,
          files_count: canonical.files.length,
          drift_files: [],
        });
        continue;
      }
      details.push({
        name: skName,
        status: sharedCheck.exists ? 'outdated' : 'missing',
        canonical_sha256: canonical.skillMdSha256,
        canonical_bundle_sha256: canonical.bundleSha256,
        remote_sha256: sharedCheck.exists ? sharedCheck.remoteSkillMdSha256 : null,
        location: sharedCheck.exists ? `${sharedBase}/SKILL.md` : null,
        files_count: canonical.files.length,
        drift_files: sharedCheck.driftFiles,
      });
    }
    const missingSkills = details.filter(d => d.status === 'missing').map(d => d.name);
    const outdatedSkills = details.filter(d => d.status === 'outdated').map(d => d.name);
    const unavailableSkills = details.filter(d => ['canonical_unavailable', 'bundle_limit_exceeded'].includes(d.status)).map(d => d.name);
    const readyCount = details.filter(d => d.status === 'up_to_date' || d.status === 'up_to_date_shared').length;
    return {
      reachable: Boolean(projRes.ok),
      authenticated: Boolean(client.authenticated),
      auth_mode: client.authMode,
      instance: { id: target.id, name: target.name, kind: target.kind, url: target.publicUrl },
      projects: rawProjects.map(p => ({ id: p.id, name: p.name, path: p.path, parent_id: p.parentId || null })),
      target_project_path: recommendedPath,
      recommended_project_path: recommendedPath,
      am_managed: isAmCategoryPath(recommendedPath),
      task_subdir: safeTaskSub || null,
      task_subdir_path: taskSubdirPath,
      task_subdir_exists: Boolean(matchedTaskSubdir),
      project_exists: Boolean(matchedProject),
      matched_project: matchedProject ? { id: matchedProject.id, name: matchedProject.name, path: matchedProject.path } : null,
      required_skills: reqSkills,
      ready_count: readyCount,
      missing_skills: missingSkills,
      outdated_skills: outdatedSkills,
      unavailable_skills: unavailableSkills,
      // A08: Missing canonical source, bundle limit overflow, or missing AM task subdir MUST set needs_bootstrap=true!
      needs_bootstrap: !matchedProject || Boolean(taskSubdirPath && !matchedTaskSubdir) || missingSkills.length > 0 || outdatedSkills.length > 0 || unavailableSkills.length > 0,
      details,
    };
  } catch (err) {
    return {
      reachable: false,
      authenticated: false,
      error: err instanceof Error ? err.message : String(err),
      instance: { id: target.id, name: target.name, kind: target.kind, url: target.publicUrl },
      projects: [],
      target_project_path: recommendedPath,
      recommended_project_path: recommendedPath,
      am_managed: isAmCategoryPath(recommendedPath),
      task_subdir: safeTaskSub || null,
      task_subdir_path: taskSubdirPath,
      task_subdir_exists: false,
      project_exists: false,
      matched_project: null,
      required_skills: reqSkills,
      ready_count: 0,
      missing_skills: reqSkills,
      outdated_skills: [],
      unavailable_skills: [],
      needs_bootstrap: true,
      details: reqSkills.map(name => ({ name, status: 'unreachable', canonical_sha256: null, remote_sha256: null, location: null, drift_files: [] })),
    };
  }
}

/**
 * Core 2-level CodexWeb bootstrapper shared by BOTH owner workflows & colleague delegations/overseers:
 * 1. Reuse or auto-create top-level AM-<category> Project via native POST /api/projects (zero duplicate projects!).
 * 2. Seed concise AM-* category AGENTS.md if missing.
 * 3. Verify FULL skill directory manifest (SKILL.md + all scripts/references) on the parent category Project,
 *    auto-install missing skills and AUTO-OVERWRITE outdated/drifted skills with automatic rollback on failure.
 * 4. If `taskSubdir` is provided (e.g. `TASK-1024-DeepSeek-V4调优`) on an AM-* category Project, reuse or auto-create
 *    the direct child subproject `projects/AM-<category>/<taskSubdir>` (`parentId = project.id`) to isolate sessions per task!
 */
async function bootstrapCodexWebForTarget(target, {
  projectPath = AM_PROJECT_CATEGORIES.inference.path,
  projectName = '',
  taskSubdir = '',
  requiredSkills = [],
  overwriteOutdated = true,
  agentsMdText = '',
  overwriteAgentsMd = false,
} = {}) {
  const safePath = normalizeSafeProjectPath(projectPath || AM_PROJECT_CATEGORIES.inference.path, AM_PROJECT_CATEGORIES.inference.path);
  const displayName = String(projectName || path.basename(safePath) || 'AM-推理框架调优').trim().slice(0, 120);
  const safeTaskSub = String(taskSubdir || '').trim().replace(/[\\/]+/g, '-').replace(/^[-.\s]+|[-.\s]+$/g, '');
  const wantTaskSubdir = Boolean(safeTaskSub && isAmCategoryPath(safePath));
  const expectedTaskSubdirPath = wantTaskSubdir ? `${safePath}/${safeTaskSub}` : null;
  const reqSkills = [...new Set((Array.isArray(requiredSkills) ? requiredSkills : []).map(sanitizeSkillName).filter(Boolean))];
  const checkedAt = new Date().toISOString();

  const bundles = new Map();
  for (const skName of reqSkills) {
    const b = await resolveCanonicalSkillBundle(skName, safePath);
    if (b) bundles.set(skName, b);
  }

  try {
    const client = await openCodexWebSession(target);
    if (!client.authenticated) {
      const reason = `无法以直连凭证认证到目标 CodexWeb (${target.name})，改由 A2A 首轮指令自举`;
      return {
        ok: false,
        mode: 'agent_fallback',
        project_path: safePath,
        project_id: null,
        project_action: 'fallback_needed',
        task_subdir: safeTaskSub || null,
        task_subdir_path: expectedTaskSubdirPath,
        task_subdir_id: null,
        task_subdir_action: wantTaskSubdir ? 'fallback_needed' : 'none',
        skills_installed: [],
        skills_overwritten: [],
        skills_up_to_date: [],
        skills_skipped_outdated: [],
        skills_failed: reqSkills.map(n => ({ name: n, error: 'auth_unavailable' })),
        fallback_needed: true,
        agent_bootstrap_prompt: buildAgentBootstrapPrompt({
          projectPath: safePath,
          taskSubdir: safeTaskSub,
          projectActionNeeded: true,
          skillsToInstall: reqSkills.map(n => ({ name: n, canonical_sha256: bundles.get(n)?.skillMdSha256 || '', canonical_bundle_sha256: bundles.get(n)?.bundleSha256 || '' })),
          reason,
        }),
        checked_at: checkedAt,
      };
    }

    // Step 1: Ensure Parent Project exists on target CodexWeb (reuse existing same-name AM-* Project!)
    const projRes = await client.req('/api/projects', { timeoutMs: 6000 });
    if (!projRes.ok) {
      throw new Error(`GET /api/projects returned HTTP ${projRes.status}`);
    }
    const existingProjects = Array.isArray(projRes.json?.projects) ? projRes.json.projects : [];
    let project = existingProjects.find(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === safePath) || null;
    let projectAction = 'reused';
    if (!project) {
      const createRes = await client.req('/api/projects', {
        method: 'POST',
        body: { name: displayName, path: safePath },
        timeoutMs: 8000,
      });
      if (!createRes.ok || !createRes.json?.project?.id) {
        const errMsg = createRes.json?.error?.message || `POST /api/projects failed (HTTP ${createRes.status})`;
        return {
          ok: false,
          mode: 'agent_fallback',
          project_path: safePath,
          project_id: null,
          project_action: 'fallback_needed',
          task_subdir: safeTaskSub || null,
          task_subdir_path: expectedTaskSubdirPath,
          task_subdir_id: null,
          task_subdir_action: wantTaskSubdir ? 'fallback_needed' : 'none',
          skills_installed: [],
          skills_overwritten: [],
          skills_up_to_date: [],
          skills_skipped_outdated: [],
          skills_failed: reqSkills.map(n => ({ name: n, error: errMsg })),
          fallback_needed: true,
          agent_bootstrap_prompt: buildAgentBootstrapPrompt({
            projectPath: safePath,
            taskSubdir: safeTaskSub,
            projectActionNeeded: true,
            skillsToInstall: reqSkills.map(n => ({ name: n, canonical_sha256: bundles.get(n)?.skillMdSha256 || '', canonical_bundle_sha256: bundles.get(n)?.bundleSha256 || '' })),
            reason: errMsg,
          }),
          checked_at: checkedAt,
        };
      }
      project = createRes.json.project;
      projectAction = 'created';
    } else {
      const probe = await client.req(`/api/projects/${encodeURIComponent(project.id)}/settings`, { timeoutMs: 4000 }).catch(() => ({ ok: false }));
      if (!probe?.ok) {
        const healRes = await client.req('/api/projects', {
          method: 'POST',
          body: { name: displayName, path: safePath },
          timeoutMs: 8000,
        }).catch(() => ({ ok: false, json: null }));
        if (healRes.ok && healRes.json?.project?.id) {
          project = healRes.json.project;
          projectAction = 'recreated';
        }
      }
    }

    // Step 1b: Seed or sync AM-* top-level project AGENTS.md (custom template AGENTS.md supported; never overwrites user edits unless explicitly requested!)
    let agentsMdSynced = false;
    if (isAmCategoryPath(safePath) && project?.id) {
      const matchedCat = Object.values(AM_PROJECT_CATEGORIES).find(c => c.path === safePath) || null;
      const desiredAgentsText = String(agentsMdText || '').trim()
        || matchedCat?.defaultAgentsBody
        || [
          `# ${displayName}（AgentMesh 自定义协作模板项目）`,
          '',
          '- 本目录由 AgentMesh 自定义任务模板自动创建与维护，通过 `AM-` 前缀与用户自建 Project 隔离。',
          '- 每次任务在本项目下建立 `TASK-<编号>-<任务名>` 独立子目录存放各自会话与交付产物。',
          '- 以用户自然语言目标为导向，按需加载本目录绑定的 Skills 并沉淀可验证交付证据。',
        ].join('\n');
      const setRes = await client.req(`/api/projects/${encodeURIComponent(project.id)}/settings`, { timeoutMs: 4000 }).catch(() => ({ ok: false, json: {} }));
      const isMissing = !setRes.json?.agents || setRes.json?.revision === 'missing';
      if (setRes.ok && (isMissing || (overwriteAgentsMd && String(agentsMdText || '').trim()))) {
        const putRes = await client.req(`/api/projects/${encodeURIComponent(project.id)}/agents`, {
          method: 'PUT',
          body: { text: desiredAgentsText, revision: isMissing ? 'missing' : String(setRes.json.revision || 'missing') },
          timeoutMs: 5000,
        }).catch(() => ({ ok: false }));
        agentsMdSynced = Boolean(putRes?.ok);
      }
    }

    // Step 2: Check full-directory manifest for each required skill on Parent Project & install/overwrite safely
    const skillsInstalled = [];
    const skillsOverwritten = [];
    const skillsUpToDate = [];
    const skillsSkippedOutdated = [];
    const skillsFailed = [];
    const fallbackInstall = [];
    const fallbackOverwrite = [];
    const fallbackBlocked = [];

    for (const skName of reqSkills) {
      const bundle = bundles.get(skName);
      if (!bundle) {
        skillsFailed.push({ name: skName, error: 'canonical_skill_not_found' });
        fallbackBlocked.push({ name: skName, error: 'canonical_skill_not_found' });
        continue;
      }
      if (bundle.limitExceeded) {
        skillsFailed.push({ name: skName, error: bundle.error });
        fallbackBlocked.push({ name: skName, error: bundle.error });
        continue;
      }

      const localBase = `${safePath}/.agents/skills/${skName}`;
      const localCheck = await verifyRemoteSkillBundle(client, localBase, bundle, { captureBackup: overwriteOutdated, useLocalWorkspace: target.isDefaultManaged === true });
      if (localCheck.exists && localCheck.upToDate) {
        skillsUpToDate.push({
          name: skName,
          location: `${localBase}/SKILL.md`,
          sha256: bundle.skillMdSha256.slice(0, 12),
          bundle_sha256: bundle.bundleSha256.slice(0, 12),
          files_count: bundle.files.length,
        });
        continue;
      }
      if (!localCheck.exists) {
        const sharedBase = `.agents/skills/${skName}`;
        const sharedCheck = await verifyRemoteSkillBundle(client, sharedBase, bundle, { useLocalWorkspace: target.isDefaultManaged === true });
        if (sharedCheck.exists && sharedCheck.upToDate) {
          skillsUpToDate.push({
            name: skName,
            location: `${sharedBase}/SKILL.md`,
            sha256: bundle.skillMdSha256.slice(0, 12),
            bundle_sha256: bundle.bundleSha256.slice(0, 12),
            files_count: bundle.files.length,
            inherited: true,
          });
          continue;
        }
      }

      const isOverwrite = Boolean(localCheck.exists);
      if (isOverwrite && !overwriteOutdated) {
        // A08: NEVER classify a known outdated skill as up_to_date when overwrite is disabled!
        skillsSkippedOutdated.push({
          name: skName,
          location: `${localBase}/SKILL.md`,
          drift_files: localCheck.driftFiles,
          expected_bundle_sha256: bundle.bundleSha256.slice(0, 12),
        });
        continue;
      }

      let deletedOld = false;
      try {
        if (isOverwrite) {
          const delRes = await client.req(`/api/projects/${encodeURIComponent(project.id)}/skills/${encodeURIComponent(skName)}`, {
            method: 'DELETE',
            timeoutMs: 8000,
          });
          if (!delRes.ok && delRes.status !== 404) {
            throw new Error(`DELETE skill ${skName} failed (HTTP ${delRes.status})`);
          }
          deletedOld = delRes.ok;
        }
        const mp = buildSkillMultipartPayload(skName, bundle.files);
        let upRes = await client.rawReq(`/api/projects/${encodeURIComponent(project.id)}/skills`, {
          method: 'POST',
          headers: { 'content-type': mp.contentType },
          rawBody: mp.body,
          timeoutMs: 15000,
        });
        if (upRes.status === 409 && overwriteOutdated) {
          await client.req(`/api/projects/${encodeURIComponent(project.id)}/skills/${encodeURIComponent(skName)}`, {
            method: 'DELETE',
            timeoutMs: 8000,
          }).catch(() => {});
          deletedOld = true;
          upRes = await client.rawReq(`/api/projects/${encodeURIComponent(project.id)}/skills`, {
            method: 'POST',
            headers: { 'content-type': mp.contentType },
            rawBody: mp.body,
            timeoutMs: 15000,
          });
        }
        if (!upRes.ok) {
          throw new Error(upRes.json?.error?.message || `POST /skills failed (HTTP ${upRes.status})`);
        }
        const entry = {
          name: skName,
          files_count: bundle.files.length,
          bytes: bundle.totalBytes,
          sha256: bundle.skillMdSha256.slice(0, 12),
          bundle_sha256: bundle.bundleSha256.slice(0, 12),
          drift_files: localCheck.driftFiles,
          ...(localCheck.remoteSkillMdSha256 ? { previous_sha256: localCheck.remoteSkillMdSha256.slice(0, 12) } : {}),
        };
        if (isOverwrite) skillsOverwritten.push(entry);
        else skillsInstalled.push(entry);
      } catch (skErr) {
        const msg = skErr instanceof Error ? skErr.message : String(skErr);
        // A08: If DELETE succeeded but new upload failed (e.g. 503), attempt to roll back the previous skill bundle!
        let rollbackRestored = false;
        if (deletedOld && localCheck.backupFiles && localCheck.backupFiles.length > 0) {
          try {
            const rbMp = buildSkillMultipartPayload(skName, localCheck.backupFiles);
            const rbRes = await client.rawReq(`/api/projects/${encodeURIComponent(project.id)}/skills`, {
              method: 'POST',
              headers: { 'content-type': rbMp.contentType },
              rawBody: rbMp.body,
              timeoutMs: 12000,
            });
            rollbackRestored = Boolean(rbRes.ok);
          } catch { rollbackRestored = false; }
        }
        skillsFailed.push({
          name: skName,
          error: msg,
          ...(deletedOld ? { rollback_attempted: true, rollback_restored: rollbackRestored } : {}),
        });
        if (isOverwrite) {
          fallbackOverwrite.push({ name: skName, remote_sha256: localCheck.remoteSkillMdSha256 || '', canonical_sha256: bundle.skillMdSha256, canonical_bundle_sha256: bundle.bundleSha256 });
        } else {
          fallbackInstall.push({ name: skName, canonical_sha256: bundle.skillMdSha256, canonical_bundle_sha256: bundle.bundleSha256 });
        }
      }
    }

    // Step 3: Ensure direct child task subdirectory `projects/AM-<category>/TASK-<num>-<title>` exists & is registered!
    let taskSubdirId = null;
    let taskSubdirAction = 'none';
    if (wantTaskSubdir && expectedTaskSubdirPath && project?.id && !project.parentId) {
      const existingChild = existingProjects.find(p => String(p.path || '').replace(/^\/+|\/+$/g, '') === expectedTaskSubdirPath) || null;
      if (existingChild) {
        taskSubdirId = existingChild.id;
        taskSubdirAction = 'reused';
      } else {
        const childRes = await client.req('/api/projects', {
          method: 'POST',
          body: { name: safeTaskSub, path: expectedTaskSubdirPath, parentId: project.id },
          timeoutMs: 8000,
        }).catch(() => ({ ok: false, json: null }));
        if (childRes.ok && childRes.json?.project?.id) {
          taskSubdirId = childRes.json.project.id;
          taskSubdirAction = 'created';
        } else {
          taskSubdirAction = 'create_failed';
        }
      }
    }

    const fallbackNeeded = skillsFailed.length > 0 || taskSubdirAction === 'create_failed';
    const allOk = skillsFailed.length === 0 && skillsSkippedOutdated.length === 0 && taskSubdirAction !== 'create_failed';
    return {
      ok: allOk,
      mode: fallbackNeeded ? 'partial_fallback' : (skillsSkippedOutdated.length > 0 ? 'direct_api_outdated_preserved' : 'direct_api'),
      project_path: safePath,
      project_id: project.id,
      project_name: project.name,
      project_action: projectAction,
      agents_md_synced: agentsMdSynced,
      task_subdir: safeTaskSub || null,
      task_subdir_path: expectedTaskSubdirPath,
      task_subdir_id: taskSubdirId,
      task_subdir_action: taskSubdirAction,
      skills_installed: skillsInstalled,
      skills_overwritten: skillsOverwritten,
      skills_up_to_date: skillsUpToDate,
      skills_skipped_outdated: skillsSkippedOutdated,
      skills_failed: skillsFailed,
      fallback_needed: fallbackNeeded,
      agent_bootstrap_prompt: fallbackNeeded
        ? buildAgentBootstrapPrompt({
            projectPath: safePath,
            taskSubdir: safeTaskSub,
            projectActionNeeded: false,
            skillsToInstall: fallbackInstall,
            skillsToOverwrite: fallbackOverwrite,
            skillsBlocked: fallbackBlocked,
            reason: `部分环境自举未完成（${skillsFailed.map(s => `${s.name}: ${s.error}`).join('; ') || taskSubdirAction}），请由 Agent 自举补齐`,
          })
        : '',
      checked_at: checkedAt,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: 'agent_fallback',
      project_path: safePath,
      project_id: null,
      project_action: 'fallback_needed',
      task_subdir: safeTaskSub || null,
      task_subdir_path: expectedTaskSubdirPath,
      task_subdir_id: null,
      task_subdir_action: wantTaskSubdir ? 'fallback_needed' : 'none',
      skills_installed: [],
      skills_overwritten: [],
      skills_up_to_date: [],
      skills_skipped_outdated: [],
      skills_failed: reqSkills.map(n => ({ name: n, error: reason })),
      fallback_needed: true,
      agent_bootstrap_prompt: buildAgentBootstrapPrompt({
        projectPath: safePath,
        taskSubdir: safeTaskSub,
        projectActionNeeded: true,
        skillsToInstall: reqSkills.map(n => ({ name: n, canonical_sha256: bundles.get(n)?.skillMdSha256 || '', canonical_bundle_sha256: bundles.get(n)?.bundleSha256 || '' })),
        reason,
      }),
      checked_at: checkedAt,
    };
  }
}

export async function bootstrapCodexWebProjectAndSkills(grantRow, opts = {}) {
  let target;
  try {
    target = await resolveAuthorizedCodexWebTarget(grantRow);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const safePath = normalizeSafeProjectPath(opts.projectPath || AM_PROJECT_CATEGORIES.inference.path, AM_PROJECT_CATEGORIES.inference.path);
    const reqSkills = [...new Set((Array.isArray(opts.requiredSkills) ? opts.requiredSkills : []).map(sanitizeSkillName).filter(Boolean))];
    return {
      ok: false,
      mode: 'agent_fallback',
      project_path: safePath,
      project_id: null,
      project_action: 'fallback_needed',
      task_subdir: opts.taskSubdir || null,
      task_subdir_path: opts.taskSubdir && isAmCategoryPath(safePath) ? `${safePath}/${opts.taskSubdir}` : null,
      task_subdir_id: null,
      task_subdir_action: opts.taskSubdir ? 'fallback_needed' : 'none',
      skills_installed: [],
      skills_overwritten: [],
      skills_up_to_date: [],
      skills_skipped_outdated: [],
      skills_failed: reqSkills.map(n => ({ name: n, error: reason })),
      fallback_needed: true,
      agent_bootstrap_prompt: buildAgentBootstrapPrompt({
        projectPath: safePath,
        taskSubdir: opts.taskSubdir || '',
        projectActionNeeded: true,
        skillsToInstall: reqSkills.map(n => ({ name: n, canonical_sha256: '', canonical_bundle_sha256: '' })),
        reason,
      }),
      checked_at: new Date().toISOString(),
    };
  }
  return bootstrapCodexWebForTarget(target, opts);
}

/** Same unified AM-* + task-subdir bootstrapper for the workflow owner's own CodexWeb (managed or external). */
export async function bootstrapCodexWebForActor(actor, agentId, opts = {}) {
  const target = await resolveCodexWebTarget(actor, agentId || DEFAULT_MANAGED_ID);
  return bootstrapCodexWebForTarget(target, opts);
}

function parseSkillNameFromFrontmatter(markdownText, fallbackName = '') {
  const txt = String(markdownText || '');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(txt);
  if (fm) {
    const nm = /^\s*name\s*:\s*['"]?([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})['"]?\s*$/m.exec(fm[1]);
    if (nm) return sanitizeSkillName(nm[1]);
  }
  return sanitizeSkillName(fallbackName);
}

function normalizeSafeSkillRelPath(rawRel) {
  const cleaned = String(rawRel || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || /[\x00-\x1f\x7f]/.test(p))) {
    ensure(false, 'INVALID_SKILL_FILE_PATH', `非法的 Skill 文件相对路径：${rawRel}`, 400);
  }
  return parts.join('/');
}

/**
 * Persist an uploaded or imported Skill bundle under HUB_OBJECT_DIR/template-skills/<skillName>/
 * so it is immediately available for CodexWeb upload, Skill Logic Graph parsing, and colleague A2A bootstrap.
 */
export async function persistTemplateSkillBundle(rawSkillName, rawFiles = []) {
  const safeFiles = [];
  let totalBytes = 0;
  let skillMdText = '';
  for (const item of rawFiles || []) {
    const rel = normalizeSafeSkillRelPath(item.rel || item.path || item.name);
    if (!rel) continue;
    const buf = Buffer.isBuffer(item.buf)
      ? item.buf
      : item.encoding === 'base64'
        ? Buffer.from(String(item.content || ''), 'base64')
        : Buffer.from(String(item.content ?? ''), 'utf8');
    totalBytes += buf.length;
    ensure(safeFiles.length < MAX_SKILL_UPLOAD_FILES, 'SKILL_TOO_MANY_FILES', `单个 Skill 文件数超过上限 (${MAX_SKILL_UPLOAD_FILES})`, 400);
    ensure(totalBytes <= MAX_SKILL_UPLOAD_BYTES, 'SKILL_TOO_LARGE', `单个 Skill 总体积超过上限 (${Math.round(MAX_SKILL_UPLOAD_BYTES / 1024 / 1024)}MB)`, 400);
    if (rel === 'SKILL.md') skillMdText = buf.toString('utf8');
    safeFiles.push({ rel, buf, size: buf.length, sha256: sha256Hex(buf) });
  }
  ensure(safeFiles.some(f => f.rel === 'SKILL.md'), 'SKILL_MD_REQUIRED', 'Skill 包内必须包含 SKILL.md 文件', 400);
  const name = sanitizeSkillName(rawSkillName) || parseSkillNameFromFrontmatter(skillMdText, '');
  ensure(name, 'INVALID_SKILL_NAME', '无法确定合法的 Skill 名称（仅允许字母/数字/点/下划线/连字符）', 400);

  safeFiles.sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)));
  const tplRoot = getTemplateSkillsRoot();
  const destDir = path.resolve(tplRoot, name);
  ensure(destDir.startsWith(tplRoot + path.sep), 'INVALID_SKILL_NAME', '非法 Skill 存储路径', 400);
  await fs.mkdir(tplRoot, { recursive: true });
  const stageDir = path.join(tplRoot, `.stage-${name}-${crypto.randomBytes(6).toString('hex')}`);
  await fs.mkdir(stageDir, { recursive: true });
  try {
    for (const f of safeFiles) {
      const targetFile = path.resolve(stageDir, f.rel);
      ensure(targetFile.startsWith(stageDir + path.sep), 'INVALID_SKILL_FILE_PATH', `非法 Skill 文件路径：${f.rel}`, 400);
      await fs.mkdir(path.dirname(targetFile), { recursive: true });
      await fs.writeFile(targetFile, f.buf);
    }
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.rename(stageDir, destDir);
  } catch (err) {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const digestHash = crypto.createHash('sha256');
  for (const f of safeFiles) {
    digestHash.update(f.rel);
    digestHash.update('\0');
    digestHash.update(String(f.size));
    digestHash.update('\0');
    digestHash.update(f.buf);
    digestHash.update('\0');
  }
  const mdEntry = safeFiles.find(f => f.rel === 'SKILL.md');
  return {
    name,
    files: safeFiles,
    filesCount: safeFiles.length,
    totalBytes,
    skillMdSha256: mdEntry.sha256,
    bundleSha256: digestHash.digest('hex'),
  };
}

function assertSafeRemoteHttpsUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    ensure(false, 'INVALID_SKILL_SOURCE', `无效的 Skill 仓库地址：${rawUrl}`, 400);
  }
  ensure(u.protocol === 'https:', 'INVALID_SKILL_SOURCE', '远程 Skill 仓库地址仅支持 https:// 协议', 400);
  const host = String(u.hostname || '').toLowerCase();
  const forbidden = host === 'localhost'
    || host === '0.0.0.0'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^169\.254\./.test(host)
    || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  ensure(!forbidden, 'FORBIDDEN_REMOTE_HOST', `出于安全限制，不允许从内网或本机地址拉取远程 Skill：${host}`, 400);
  return u;
}

function downloadHttpsBuffer(urlStr, { maxBytes = 25 * 1024 * 1024, timeoutMs = 20000, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = assertSafeRemoteHttpsUrl(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      timeout: timeoutMs,
      headers: {
        'user-agent': 'AgentMesh-Template-SkillImporter/1.0',
        accept: '*/*',
      },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, u).toString();
        downloadHttpsBuffer(nextUrl, { maxBytes, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`拉取远程 Skill 失败：HTTP ${res.statusCode || 0}`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error(`远程 Skill 仓库体积超过上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('拉取远程 Skill 仓库超时')));
    req.on('error', reject);
    req.end();
  });
}

async function discoverSkillDirsUnder(rootDir, maxDepth = 3) {
  const found = [];
  const walk = async (dir, depth) => {
    if (found.length >= MAX_TEMPLATE_IMPORT_SKILLS) return;
    const mdSt = await fs.stat(path.join(dir, 'SKILL.md')).catch(() => null);
    if (mdSt && mdSt.isFile()) {
      found.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (found.length >= MAX_TEMPLATE_IMPORT_SKILLS) break;
      if (!ent.isDirectory()) continue;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      await walk(path.join(dir, ent.name), depth + 1);
    }
  };
  await walk(rootDir, 0);
  return found;
}

/**
 * Import one or more Skills from either:
 *   1) A local workspace path (e.g. `projects/推理框架优化/.agents/skills` or `/workspace/projects/.../my-skill`), OR
 *   2) A GitHub repo/tree/blob URL (e.g. `https://github.com/owner/repo/tree/main/skills`), OR
 *   3) A direct HTTPS raw `SKILL.md` URL or `.tar.gz` archive URL.
 */
export async function importSkillsFromRepoOrPath(rawSourceRef) {
  const sourceRef = String(rawSourceRef || '').trim();
  ensure(sourceRef.length >= 2, 'INVALID_SKILL_SOURCE', '请提供有效的 Skill 仓库地址或工作区路径', 400);

  // Mode 1: HTTPS URL (GitHub tree/repo/blob, raw SKILL.md, or .tar.gz)
  if (/^https?:\/\//i.test(sourceRef)) {
    const u = assertSafeRemoteHttpsUrl(sourceRef);
    const ghTree = /^\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/.exec(u.pathname);
    if (u.hostname.toLowerCase() === 'github.com' && ghTree) {
      const owner = ghTree[1];
      const repo = ghTree[2].replace(/\.git$/, '');
      const isBlob = u.pathname.includes('/blob/');
      const branchSpec = ghTree[3] || '';
      const subPath = (ghTree[4] || '').replace(/^\/+|\/+$/g, '');
      if (isBlob && subPath.endsWith('SKILL.md')) {
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branchSpec || 'main'}/${subPath}`;
        const buf = await downloadHttpsBuffer(rawUrl);
        const folderHint = path.basename(path.dirname(subPath)) || repo;
        const persisted = await persistTemplateSkillBundle(parseSkillNameFromFrontmatter(buf.toString('utf8'), folderHint), [{ rel: 'SKILL.md', buf }]);
        return [{ ...persisted, sourceType: 'git_url', sourceRef }];
      }
      const tryBranches = branchSpec ? [branchSpec] : ['main', 'master'];
      let tarBuf = null;
      let lastErr = null;
      for (const br of tryBranches) {
        try {
          tarBuf = await downloadHttpsBuffer(`https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(br)}`);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!tarBuf) {
        ensure(false, 'SKILL_IMPORT_FAILED', `无法从 GitHub 仓库拉取 Skill：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, 502);
      }
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-skill-repo-'));
      try {
        const tgzPath = path.join(tmpDir, 'repo.tar.gz');
        const extDir = path.join(tmpDir, 'extract');
        await fs.writeFile(tgzPath, tarBuf);
        await fs.mkdir(extDir, { recursive: true });
        await execFileAsync('tar', ['-xzf', tgzPath, '-C', extDir, '--no-same-owner'], { timeout: 20000 });
        const topEnts = await fs.readdir(extDir, { withFileTypes: true });
        const topDir = topEnts.find(e => e.isDirectory()) ? path.join(extDir, topEnts.find(e => e.isDirectory()).name) : extDir;
        const scanRoot = subPath ? path.resolve(topDir, subPath) : topDir;
        ensure(scanRoot === topDir || scanRoot.startsWith(topDir + path.sep), 'INVALID_SKILL_SOURCE', '仓库子路径非法', 400);
        const skillDirs = await discoverSkillDirsUnder(scanRoot, 3);
        ensure(skillDirs.length > 0, 'SKILL_NOT_FOUND_IN_REPO', `在仓库地址中未发现包含 SKILL.md 的目录：${sourceRef}`, 404);
        const imported = [];
        for (const sd of skillDirs) {
          const collected = await collectCanonicalSkillFiles(sd);
          ensure(!collected.limitExceeded, 'SKILL_TOO_LARGE', collected.limitError || 'Skill 超出大小限制', 400);
          const md = collected.files.find(f => f.rel === 'SKILL.md');
          const inferredName = parseSkillNameFromFrontmatter(md ? md.buf.toString('utf8') : '', path.basename(sd));
          const persisted = await persistTemplateSkillBundle(inferredName, collected.files);
          imported.push({ ...persisted, sourceType: 'git_url', sourceRef });
        }
        return imported;
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // Direct raw SKILL.md URL
    if (u.pathname.endsWith('/SKILL.md') || u.pathname.endsWith('.md')) {
      const buf = await downloadHttpsBuffer(sourceRef);
      const folderHint = path.basename(path.dirname(u.pathname)) || 'custom-skill';
      const persisted = await persistTemplateSkillBundle(parseSkillNameFromFrontmatter(buf.toString('utf8'), folderHint), [{ rel: 'SKILL.md', buf }]);
      return [{ ...persisted, sourceType: 'git_url', sourceRef }];
    }

    // Direct .tar.gz / .tgz URL
    if (/\.(tar\.gz|tgz)$/i.test(u.pathname)) {
      const tarBuf = await downloadHttpsBuffer(sourceRef);
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-skill-tgz-'));
      try {
        const tgzPath = path.join(tmpDir, 'skills.tar.gz');
        const extDir = path.join(tmpDir, 'extract');
        await fs.writeFile(tgzPath, tarBuf);
        await fs.mkdir(extDir, { recursive: true });
        await execFileAsync('tar', ['-xzf', tgzPath, '-C', extDir, '--no-same-owner'], { timeout: 20000 });
        const skillDirs = await discoverSkillDirsUnder(extDir, 3);
        ensure(skillDirs.length > 0, 'SKILL_NOT_FOUND_IN_REPO', `在压缩包中未发现包含 SKILL.md 的目录：${sourceRef}`, 404);
        const imported = [];
        for (const sd of skillDirs) {
          const collected = await collectCanonicalSkillFiles(sd);
          ensure(!collected.limitExceeded, 'SKILL_TOO_LARGE', collected.limitError || 'Skill 超出大小限制', 400);
          const md = collected.files.find(f => f.rel === 'SKILL.md');
          const inferredName = parseSkillNameFromFrontmatter(md ? md.buf.toString('utf8') : '', path.basename(sd));
          const persisted = await persistTemplateSkillBundle(inferredName, collected.files);
          imported.push({ ...persisted, sourceType: 'git_url', sourceRef });
        }
        return imported;
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    ensure(false, 'UNSUPPORTED_SKILL_URL', '远程地址支持 GitHub 仓库/目录链接（如 https://github.com/org/repo/tree/main/skills）、raw SKILL.md 链接或 .tar.gz 压缩包链接', 400);
  }

  // Mode 2: Local workspace path inside HUB_WORKSPACE_ROOT
  const wsRoot = path.resolve(process.env.HUB_WORKSPACE_ROOT || '/workspace');
  let rel = sourceRef.replace(/\\/g, '/');
  if (rel.startsWith('/workspace/')) rel = rel.slice('/workspace/'.length);
  else if (rel === '/workspace') rel = '';
  else rel = rel.replace(/^\/+/, '');
  const resolved = path.resolve(wsRoot, rel);
  ensure(resolved === wsRoot || resolved.startsWith(wsRoot + path.sep), 'FORBIDDEN_SKILL_PATH', `本地 Skill 路径必须位于工作区内（/workspace/... 或 projects/...）：${sourceRef}`, 400);
  const st = await fs.stat(resolved).catch(() => null);
  ensure(st, 'SKILL_PATH_NOT_FOUND', `未在工作区内找到指定路径：${sourceRef}`, 404);

  if (st.isFile() && path.basename(resolved) === 'SKILL.md') {
    const skillDir = path.dirname(resolved);
    const collected = await collectCanonicalSkillFiles(skillDir);
    ensure(!collected.limitExceeded, 'SKILL_TOO_LARGE', collected.limitError || 'Skill 超出大小限制', 400);
    const md = collected.files.find(f => f.rel === 'SKILL.md');
    const inferredName = parseSkillNameFromFrontmatter(md ? md.buf.toString('utf8') : '', path.basename(skillDir));
    const persisted = await persistTemplateSkillBundle(inferredName, collected.files);
    return [{ ...persisted, sourceType: 'repo_path', sourceRef: path.relative(wsRoot, skillDir) }];
  }

  ensure(st.isDirectory(), 'INVALID_SKILL_PATH', `路径必须是 Skill 目录、包含多个 Skill 的目录或 SKILL.md 文件：${sourceRef}`, 400);
  const skillDirs = await discoverSkillDirsUnder(resolved, 3);
  ensure(skillDirs.length > 0, 'SKILL_NOT_FOUND_IN_PATH', `目录内未发现包含 SKILL.md 的 Skill：${sourceRef}`, 404);
  const imported = [];
  for (const sd of skillDirs) {
    const collected = await collectCanonicalSkillFiles(sd);
    ensure(!collected.limitExceeded, 'SKILL_TOO_LARGE', collected.limitError || 'Skill 超出大小限制', 400);
    const md = collected.files.find(f => f.rel === 'SKILL.md');
    const inferredName = parseSkillNameFromFrontmatter(md ? md.buf.toString('utf8') : '', path.basename(sd));
    const persisted = await persistTemplateSkillBundle(inferredName, collected.files);
    imported.push({ ...persisted, sourceType: 'repo_path', sourceRef: path.relative(wsRoot, sd) });
  }
  return imported;
}

/**
 * Provision a custom template's `projects/AM-<name>` Project, AGENTS.md preset, and all bound Skills on CodexWeb.
 */
export async function provisionCustomTemplateOnCodexWeb(actor, targetAgentId, {
  amProjectName,
  projectPath,
  agentsMdText = '',
  requiredSkills = [],
  overwriteAgentsMd = true,
} = {}) {
  const target = await resolveCodexWebTarget(actor, targetAgentId || DEFAULT_MANAGED_ID);
  return bootstrapCodexWebForTarget(target, {
    projectPath,
    projectName: amProjectName,
    taskSubdir: '',
    requiredSkills,
    overwriteOutdated: true,
    agentsMdText,
    overwriteAgentsMd,
  });
}
