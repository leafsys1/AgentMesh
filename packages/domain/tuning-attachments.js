import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { many, one } from '../database/index.js';
import { ensure } from './errors.js';
import { objectPath } from './artifacts.js';
import { openCodexWebSession } from './codexweb-adapter.js';

export const HANDOFF_ATTACHMENTS_DIR = 'handoff-attachments';
export const MAX_GOAL_ATTACHMENTS = 12;
export const MAX_GOAL_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB per file
export const INLINE_EXCERPT_PER_FILE_CHARS = 3500;
export const INLINE_EXCERPT_TOTAL_CHARS = 12000;
const STAGE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const OBJECTS_ROOT = path.resolve(process.env.HUB_OBJECT_DIR || '.run/objects');
const STAGED_ROOT = path.join(OBJECTS_ROOT, 'tuning-staged');

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.env', '.csv', '.tsv', '.xml', '.html', '.htm',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.sh', '.bash', '.zsh',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.cu', '.cuh', '.rs', '.go', '.java',
  '.sql', '.diff', '.patch', '.rst', '.tex', '.cmake', '.dockerfile', '.makefile',
]);

const TEXT_BASENAMES = new Set([
  'dockerfile', 'makefile', 'readme', 'license', 'changelog', 'agents.md', 'skill.md',
]);

const MIME_BY_EXT = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function sanitizeAttachmentFilename(rawName) {
  const base = path.basename(String(rawName || '').trim())
    .replace(/[\\/\u0000-\u001f\u007f<>:"|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = base.slice(0, 180).replace(/^\.+/, '');
  ensure(clipped && clipped !== '.' && clipped !== '..', 'INVALID_FILENAME', '附件文件名无效', 400);
  return clipped;
}

function dedupeFilename(filename, usedLower) {
  let candidate = filename;
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  let seq = 2;
  while (usedLower.has(candidate.toLowerCase())) {
    candidate = `${stem.slice(0, Math.max(1, 170 - ext.length))}-${seq}${ext}`;
    seq += 1;
  }
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

function inferMime(filename, suppliedMime = '') {
  const cleanSupplied = String(suppliedMime || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(filename).toLowerCase();
  if (cleanSupplied && cleanSupplied !== 'application/octet-stream' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleanSupplied)) {
    return cleanSupplied;
  }
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function isTextAttachmentBuffer(filename, mime, sampleBuf) {
  if (!sampleBuf || sampleBuf.length === 0) return false;
  const checkLen = Math.min(sampleBuf.length, 8192);
  let suspiciousCtrl = 0;
  for (let i = 0; i < checkLen; i += 1) {
    const b = sampleBuf[i];
    if (b === 0) return false;
    if (b < 9 || (b > 13 && b < 32)) suspiciousCtrl += 1;
  }
  if (suspiciousCtrl / checkLen > 0.05) return false;
  const ext = path.extname(filename).toLowerCase();
  const base = path.basename(filename).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext) || TEXT_BASENAMES.has(base)) return true;
  if (mime.startsWith('text/') || ['application/json', 'application/yaml', 'application/xml', 'application/javascript', 'application/x-ndjson'].includes(mime)) {
    return true;
  }
  return false;
}

function extractTextExcerpt(buf, maxChars = INLINE_EXCERPT_PER_FILE_CHARS) {
  const sample = buf.subarray(0, Math.min(buf.length, maxChars * 4));
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(sample).replace(/\r\n/g, '\n');
  const trimmed = decoded.trim();
  if (trimmed.length <= maxChars) return { excerpt: trimmed, truncated: buf.length > sample.length };
  return { excerpt: trimmed.slice(0, maxChars), truncated: true };
}

function stagedPaths(stagingId) {
  ensure(/^[a-f0-9-]{36}$/i.test(String(stagingId || '')), 'INVALID_STAGING_ID', '无效的交接附件暂存标识', 400);
  return {
    binPath: path.join(STAGED_ROOT, `${stagingId}.bin`),
    metaPath: path.join(STAGED_ROOT, `${stagingId}.json`),
  };
}

let lastStageSweepAt = 0;
async function sweepExpiredStagedFiles() {
  const now = Date.now();
  if (now - lastStageSweepAt < 10 * 60 * 1000) return;
  lastStageSweepAt = now;
  const entries = await readdir(STAGED_ROOT).catch(() => []);
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(STAGED_ROOT, name);
    try {
      const raw = JSON.parse(await readFile(full, 'utf8'));
      const exp = raw?.expires_at ? Date.parse(raw.expires_at) : 0;
      if (!exp || exp < now) {
        await unlink(full).catch(() => {});
        await unlink(full.replace(/\.json$/, '.bin')).catch(() => {});
      }
    } catch {
      const st = await stat(full).catch(() => null);
      if (st && now - st.mtimeMs > STAGE_TTL_MS) {
        await unlink(full).catch(() => {});
        await unlink(full.replace(/\.json$/, '.bin')).catch(() => {});
      }
    }
  }
}

export async function stageGoalAttachment(actor, stream, { filename, mime = '' } = {}) {
  ensure(actor && actor.role !== 'viewer', 'FORBIDDEN', '当前身份无权上传任务交接附件', 403);
  ensure(stream && typeof stream.pipe === 'function', 'INVALID_INPUT', '上传须提供原始文件字节流', 415);
  const safeName = sanitizeAttachmentFilename(filename);
  const resolvedMime = inferMime(safeName, mime);
  const stagingId = randomUUID();
  await mkdir(STAGED_ROOT, { recursive: true, mode: 0o700 });
  void sweepExpiredStagedFiles().catch(() => {});

  const { binPath, metaPath } = stagedPaths(stagingId);
  const tmpPath = `${binPath}.${randomUUID()}.part`;
  const checksum = createHash('sha256');
  let bytes = 0;
  const sampleChunks = [];
  let sampleBytes = 0;
  const MAX_SAMPLE = 32768;

  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > MAX_GOAL_ATTACHMENT_BYTES) {
        return cb(Object.assign(new Error('file_too_large'), { code: 'PAYLOAD_TOO_LARGE' }));
      }
      checksum.update(chunk);
      if (sampleBytes < MAX_SAMPLE) {
        const take = chunk.subarray(0, MAX_SAMPLE - sampleBytes);
        sampleChunks.push(Buffer.from(take));
        sampleBytes += take.length;
      }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(stream, meter, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }), {
      signal: AbortSignal.timeout(90000),
    });
    ensure(bytes > 0, 'EMPTY_FILE', '不能上传 0 字节空文件', 400);
    const sha256 = checksum.digest('hex');
    const sampleBuf = Buffer.concat(sampleChunks);
    const isText = isTextAttachmentBuffer(safeName, resolvedMime, sampleBuf);
    const ex = isText ? extractTextExcerpt(sampleBuf, INLINE_EXCERPT_PER_FILE_CHARS) : { excerpt: '', truncated: false };
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + STAGE_TTL_MS).toISOString();

    await copyFile(tmpPath, binPath);
    await unlink(tmpPath).catch(() => {});

    const meta = {
      staging_id: stagingId,
      owner_id: actor.id,
      filename: safeName,
      mime: resolvedMime,
      bytes,
      sha256,
      is_text: isText,
      inline_excerpt: ex.excerpt,
      excerpt_truncated: Boolean(ex.truncated || (isText && bytes > sampleBuf.length)),
      preview_snippet: ex.excerpt.replace(/\s+/g, ' ').slice(0, 220),
      created_at: nowIso,
      expires_at: expiresAt,
    };
    await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 });
    return {
      staging_id: meta.staging_id,
      filename: meta.filename,
      mime: meta.mime,
      bytes: meta.bytes,
      sha256: meta.sha256,
      is_text: meta.is_text,
      preview_snippet: meta.preview_snippet,
      created_at: meta.created_at,
    };
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    await unlink(binPath).catch(() => {});
    await unlink(metaPath).catch(() => {});
    if (err?.code === 'PAYLOAD_TOO_LARGE' || err?.message === 'file_too_large') {
      ensure(false, 'PAYLOAD_TOO_LARGE', `单个交接附件大小不能超过 ${Math.round(MAX_GOAL_ATTACHMENT_BYTES / (1024 * 1024))} MiB`, 413);
    }
    throw err;
  }
}

export async function loadStagedAttachmentsForActor(actor, refs = []) {
  const list = Array.isArray(refs) ? refs : [];
  ensure(list.length <= MAX_GOAL_ATTACHMENTS, 'TOO_MANY_ATTACHMENTS', `单条消息最多附带 ${MAX_GOAL_ATTACHMENTS} 份附件`, 400);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const sid = typeof item === 'string'
      ? item.trim()
      : String(item?.staging_id || '').trim();
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    const { binPath, metaPath } = stagedPaths(sid);
    const rawMeta = await readFile(metaPath, 'utf8').catch(() => null);
    ensure(rawMeta, 'STAGED_ATTACHMENT_EXPIRED', '暂存附件已过期或不存在，请重新添加后再发送', 410);
    const meta = JSON.parse(rawMeta);
    ensure(
      meta.owner_id === actor.id || ['owner', 'admin'].includes(actor.role),
      'FORBIDDEN',
      '无权使用他人暂存的附件',
      403,
    );
    const buffer = await readFile(binPath).catch(() => null);
    ensure(buffer && buffer.length > 0, 'STAGED_ATTACHMENT_MISSING', `暂存附件「${meta.filename || sid}」内容丢失，请重新上传`, 410);
    out.push({
      staging_id: sid,
      filename: String(meta.filename || 'attachment'),
      mime: String(meta.mime || 'application/octet-stream'),
      bytes: buffer.length,
      sha256: String(meta.sha256 || ''),
      is_text: Boolean(meta.is_text),
      buffer,
      cleanup_paths: [binPath, metaPath],
    });
  }
  return out;
}

export async function discardStagedGoalAttachment(actor, stagingId) {
  const { binPath, metaPath } = stagedPaths(stagingId);
  const raw = await readFile(metaPath, 'utf8').catch(() => null);
  if (!raw) return { ok: true, removed: false };
  const meta = JSON.parse(raw);
  ensure(meta.owner_id === actor.id || ['owner', 'admin'].includes(actor.role), 'FORBIDDEN', '无权删除他人暂存的交接附件', 403);
  await unlink(binPath).catch(() => {});
  await unlink(metaPath).catch(() => {});
  return { ok: true, removed: true };
}

/**
 * Commit staged goal attachments into official AgentMesh `documents` + `artifact_versions`
 * on the workflow's `task_id` inside the caller's SQL transaction.
 * Existing committed attachments referenced by `artifact_version_id` are preserved cleanly.
 * Returns `{ attachments, newlyCommitted, cleanupFiles }` where `cleanupFiles` should be unlinked AFTER tx commits.
 */
export async function commitGoalAttachmentsTx(cx, actor, taskId, incomingRefs = [], existingAttachments = []) {
  const list = Array.isArray(incomingRefs) ? incomingRefs : [];
  ensure(list.length <= MAX_GOAL_ATTACHMENTS, 'TOO_MANY_ATTACHMENTS', `单个任务最多上传 ${MAX_GOAL_ATTACHMENTS} 份交接附件`, 400);

  const existingByVerId = new Map(
    (Array.isArray(existingAttachments) ? existingAttachments : [])
      .filter(a => a && a.artifact_version_id)
      .map(a => [String(a.artifact_version_id), a]),
  );

  const usedNames = new Set();
  const kept = [];
  const toCommitStaged = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.artifact_version_id) {
      const verId = String(item.artifact_version_id).trim();
      const prev = existingByVerId.get(verId);
      if (prev) {
        usedNames.add(String(prev.filename || '').toLowerCase());
        kept.push(prev);
        continue;
      }
      // Verify it belongs to this task in artifact_versions
      const row = await one(
        `SELECT id, document_id, filename, mime, bytes, sha256, member_id, created_at
         FROM artifact_versions WHERE id=$1 AND task_id=$2`,
        [verId, taskId],
        cx,
      );
      ensure(row, 'INVALID_ATTACHMENT_REF', `引用的交接附件不存在或不属于当前任务 (${verId})`, 400);
      const safeFilename = sanitizeAttachmentFilename(row.filename);
      usedNames.add(safeFilename.toLowerCase());
      kept.push({
        artifact_version_id: row.id,
        document_id: row.document_id,
        filename: safeFilename,
        mime: row.mime || 'application/octet-stream',
        bytes: Number(row.bytes || 0),
        sha256: row.sha256 || '',
        is_text: Boolean(item.is_text),
        inline_excerpt: String(item.inline_excerpt || '').slice(0, INLINE_EXCERPT_PER_FILE_CHARS),
        excerpt_truncated: Boolean(item.excerpt_truncated),
        preview_snippet: String(item.preview_snippet || '').slice(0, 220),
        download_url: `/api/v1/artifact-versions/${row.id}/download`,
        preview_url: `/api/v1/artifact-versions/${row.id}/preview`,
        materialized_rel_path: `${HANDOFF_ATTACHMENTS_DIR}/${safeFilename}`,
        uploaded_by: row.member_id || actor.id,
        uploaded_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
      });
    } else if (item.staging_id) {
      toCommitStaged.push(String(item.staging_id).trim());
    }
  }

  const newlyCommitted = [];
  const cleanupFiles = [];
  const writtenObjects = [];

  if (toCommitStaged.length > 0) {
    await mkdir(OBJECTS_ROOT, { recursive: true, mode: 0o700 });
  }

  try {
    for (const stagingId of toCommitStaged) {
      const { binPath, metaPath } = stagedPaths(stagingId);
      const metaRaw = await readFile(metaPath, 'utf8').catch(() => null);
      ensure(metaRaw, 'STAGED_ATTACHMENT_EXPIRED', '暂存的交接附件已过期或不存在，请重新上传', 400);
      const meta = JSON.parse(metaRaw);
      ensure(meta.owner_id === actor.id, 'FORBIDDEN', '只能提交自己上传的交接附件', 403);
      ensure(!meta.expires_at || Date.parse(meta.expires_at) > Date.now(), 'STAGED_ATTACHMENT_EXPIRED', `交接附件「${meta.filename}」暂存已过期，请重新上传`, 400);

      const st = await stat(binPath).catch(() => null);
      ensure(st?.isFile() && st.size === Number(meta.bytes), 'STAGED_ATTACHMENT_CORRUPT', `交接附件「${meta.filename}」文件已损坏，请重新上传`, 400);

      const finalFilename = dedupeFilename(sanitizeAttachmentFilename(meta.filename), usedNames);
      const objectKey = randomUUID();
      const destPath = objectPath(objectKey);
      await copyFile(binPath, destPath);
      writtenObjects.push(destPath);

      const doc = await one(
        `INSERT INTO documents(task_id, member_id, title) VALUES($1,$2,$3) RETURNING *`,
        [taskId, actor.id, `交接附件：${finalFilename}`.slice(0, 200)],
        cx,
      );
      const av = await one(
        `INSERT INTO artifact_versions(
           task_id, document_id, version, binding_id, run_id, member_id,
           filename, mime, bytes, sha256, kind, object_key
         )
         VALUES($1,$2,1,NULL,NULL,$3,$4,$5,$6,$7,'object',$8)
         RETURNING id, document_id, version, filename, mime, bytes, sha256, kind, created_at`,
        [taskId, doc.id, actor.id, finalFilename, meta.mime || 'application/octet-stream', Number(meta.bytes), meta.sha256, objectKey],
        cx,
      );
      const committed = {
        artifact_version_id: av.id,
        document_id: av.document_id,
        filename: finalFilename,
        mime: av.mime,
        bytes: Number(av.bytes || 0),
        sha256: av.sha256 || meta.sha256 || '',
        is_text: Boolean(meta.is_text),
        inline_excerpt: String(meta.inline_excerpt || '').slice(0, INLINE_EXCERPT_PER_FILE_CHARS),
        excerpt_truncated: Boolean(meta.excerpt_truncated),
        preview_snippet: String(meta.preview_snippet || '').slice(0, 220),
        download_url: `/api/v1/artifact-versions/${av.id}/download`,
        preview_url: `/api/v1/artifact-versions/${av.id}/preview`,
        materialized_rel_path: `${HANDOFF_ATTACHMENTS_DIR}/${finalFilename}`,
        uploaded_by: actor.id,
        uploaded_at: av.created_at ? new Date(av.created_at).toISOString() : new Date().toISOString(),
      };
      newlyCommitted.push(committed);
      cleanupFiles.push(binPath, metaPath);
    }
  } catch (err) {
    for (const objFile of writtenObjects) {
      await unlink(objFile).catch(() => {});
    }
    throw err;
  }

  return {
    attachments: [...kept, ...newlyCommitted],
    newlyCommitted,
    cleanupFiles,
  };
}

export async function cleanupStagedFiles(paths = []) {
  for (const p of paths) {
    if (p) await unlink(p).catch(() => {});
  }
}

function fmtSize(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KiB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Synchronous prompt builder for goal handoff attachments.
 * Uses pre-computed compact excerpts stored in `objective_json.goal_attachments`
 * so kickoff / status / sync_objective / dual-audit / oversight prompts have zero blocking FS I/O.
 */
export function buildGoalAttachmentsPromptBlock(attachments = [], {
  role = 'master',
  includeExcerpts = true,
  maxTotalExcerptChars = INLINE_EXCERPT_TOTAL_CHARS,
} = {}) {
  const list = Array.isArray(attachments) ? attachments.filter(a => a && a.artifact_version_id && a.filename) : [];
  if (!list.length) return '';

  const lines = [
    `=== 【📎 任务交接附件清单（共 ${list.length} 份 · 已同步至当前任务工作区 \`${HANDOFF_ATTACHMENTS_DIR}/\` 并存为官方任务产物）】 ===`,
    role === 'master'
      ? '★ 主控必读：用户发起/更新本任务时随目标上传了以下交接文件。你在拆解规划与派发子任务前，必须先完整通读这些交接材料；给子任务派活（`tuning_dispatch_branch` / `tuning_split_branch`）时，请明确传递对应的附件路径、`artifact_version_id` 与核心交接约束，避免子任务遗漏关键前提！'
      : '★ 交接参考：以下为任务发起人上传的官方交接附件，可直接读取本地工作区 `handoff-attachments/` 或调用 MCP `document_read(artifact_version_id="...")` 查阅全文。',
    `- 总索引文件：\`${HANDOFF_ATTACHMENTS_DIR}/INDEX.md\``,
  ];

  list.forEach((a, idx) => {
    const rel = a.materialized_rel_path || `${HANDOFF_ATTACHMENTS_DIR}/${a.filename}`;
    const shaShort = a.sha256 ? String(a.sha256).slice(0, 12) : '-';
    const readHint = a.is_text
      ? `MCP: \`document_read(artifact_version_id="${a.artifact_version_id}")\``
      : `二进制文件（已在 \`${rel}\` 落盘，或通过任务产物 ID \`${a.artifact_version_id}\` 下载）`;
    lines.push(
      `${idx + 1}. \`${a.filename}\` (${fmtSize(a.bytes)}, ${a.mime || 'file'}, sha256=${shaShort}) · 本地路径: \`${rel}\` · ${readHint}`,
    );
  });

  if (includeExcerpts) {
    let remaining = maxTotalExcerptChars;
    const excerptParts = [];
    for (const a of list) {
      if (!a.is_text || !a.inline_excerpt || remaining <= 200) continue;
      const body = String(a.inline_excerpt).trim();
      if (!body) continue;
      const take = Math.min(body.length, remaining, INLINE_EXCERPT_PER_FILE_CHARS);
      const clipped = body.slice(0, take);
      const isClipped = Boolean(a.excerpt_truncated) || take < body.length;
      remaining -= clipped.length;
      const rel = a.materialized_rel_path || `${HANDOFF_ATTACHMENTS_DIR}/${a.filename}`;
      excerptParts.push(
        `--- 附件摘录：${a.filename}${isClipped ? `（正文较长已截断，完整内容请读取 \`${rel}\` 或调用 \`document_read(artifact_version_id="${a.artifact_version_id}")\`）` : '（全文）'} ---\n${clipped}`,
      );
    }
    if (excerptParts.length) {
      lines.push('', ...excerptParts);
    }
  }

  return lines.join('\n');
}

export function buildSingleFileMultipart(filename, mime, buffer) {
  const boundary = `----AmHandoff${randomUUID().replace(/-/g, '')}`;
  const safeDisp = String(filename || 'attachment').replace(/["\r\n]/g, '_');
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${safeDisp}"\r\n`
    + `Content-Type: ${mime || 'application/octet-stream'}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, buffer, tail]),
  };
}

async function ensureRemoteDirChain(client, relDir) {
  const clean = String(relDir || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return;
  const parts = clean.split('/').filter(Boolean);
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    await client.req('/api/files/mkdir', {
      method: 'POST',
      body: { path: acc },
      timeoutMs: 6000,
    }).catch(() => {});
  }
}

async function upsertRemoteTextFile(client, relPath, text) {
  const clean = String(relPath || '').replace(/^\/+/, '');
  const cur = await client.req(`/api/files/text?path=${encodeURIComponent(clean)}`, {
    method: 'GET',
    timeoutMs: 6000,
  }).catch(() => ({ ok: false, status: 0, json: null }));
  if (cur.ok && cur.json?.revision) {
    if (cur.json.text === text) return { ok: true, action: 'unchanged' };
    const put = await client.req('/api/files/text', {
      method: 'PUT',
      body: { path: clean, text, revision: cur.json.revision },
      timeoutMs: 10000,
    });
    if (put.ok) return { ok: true, action: 'updated' };
    return { ok: false, error: put.json?.error?.message || `PUT ${clean} HTTP ${put.status}` };
  }
  const crt = await client.req('/api/files/create', {
    method: 'POST',
    body: { path: clean, text },
    timeoutMs: 10000,
  });
  if (crt.ok) return { ok: true, action: 'created' };
  return { ok: false, error: crt.json?.error?.message || `CREATE ${clean} HTTP ${crt.status}` };
}

function buildHandoffIndexMarkdown(workflow, attachments) {
  const lines = [
    `# TASK-${workflow?.task_number ?? '?'} 任务交接附件索引`,
    '',
    `- 任务标题：${workflow?.title || ''}`,
    `- 工作流 ID：\`${workflow?.id || ''}\``,
    `- 同步时间：${new Date().toISOString()}`,
    '',
    '| # | 文件名 | 大小 | SHA-256 | Artifact Version ID | 读取方式 |',
    '|---:|---|---:|---|---|---|',
  ];
  attachments.forEach((a, idx) => {
    const readWay = a.is_text
      ? `直接读取 \`./${a.filename}\` 或 MCP \`document_read(artifact_version_id="${a.artifact_version_id}")\``
      : `本地路径 \`./${a.filename}\``;
    lines.push(
      `| ${idx + 1} | \`${a.filename}\` | ${fmtSize(a.bytes)} | \`${String(a.sha256 || '').slice(0, 12)}\` | \`${a.artifact_version_id}\` | ${readWay} |`,
    );
  });
  return lines.join('\n') + '\n';
}

/**
 * Push all committed goal handoff attachments into `<sessionProjectPath>/handoff-attachments/`
 * on the target CodexWeb instance (works for both text and binary files via `/api/files/upload` with text fallback).
 */
export async function provisionGoalAttachmentsToCodexWeb(target, sessionProjectPath, workflow, attachments = []) {
  const list = Array.isArray(attachments) ? attachments.filter(a => a && a.artifact_version_id && a.filename) : [];
  if (!list.length) {
    return { ok: true, skipped: true, count: 0, synced_count: 0, files: [] };
  }
  const baseDir = String(sessionProjectPath || '').replace(/^\/+|\/+$/g, '');
  if (!baseDir || !target) {
    return { ok: false, error: 'missing_target_or_path', count: list.length, synced_count: 0, files: [] };
  }
  const destDir = `${baseDir}/${HANDOFF_ATTACHMENTS_DIR}`;

  // Fetch object keys from artifact_versions
  const ids = [...new Set(list.map(a => String(a.artifact_version_id)))];
  const rows = await many(
    `SELECT id, filename, mime, bytes, sha256, kind, object_key, inline_text
     FROM artifact_versions WHERE id = ANY($1::uuid[])`,
    [ids],
  ).catch(() => []);
  const byId = new Map(rows.map(r => [String(r.id), r]));

  try {
    const client = await openCodexWebSession(target);
    if (!client.authenticated) {
      return { ok: false, error: 'codexweb_unauthenticated', dir: destDir, count: list.length, synced_count: 0, files: [] };
    }
    await ensureRemoteDirChain(client, destDir);

    const results = [];
    for (const att of list) {
      const av = byId.get(String(att.artifact_version_id));
      if (!av) {
        results.push({ filename: att.filename, synced: false, error: 'artifact_not_found' });
        continue;
      }
      let buf = null;
      if (av.kind === 'object' && av.object_key) {
        buf = await readFile(objectPath(av.object_key)).catch(() => null);
      } else if (av.kind === 'inline_text' && typeof av.inline_text === 'string') {
        buf = Buffer.from(av.inline_text, 'utf8');
      }
      if (!buf) {
        results.push({ filename: att.filename, synced: false, error: 'object_missing' });
        continue;
      }

      const relPath = `${destDir}/${att.filename}`;
      let synced = false;
      let method = '';
      let lastErr = '';

      // Primary path: CodexWeb multipart upload (supports ALL text & binary formats cleanly)
      try {
        const mp = buildSingleFileMultipart(att.filename, att.mime || av.mime, buf);
        const up = await client.rawReq(`/api/files/upload?path=${encodeURIComponent(destDir)}&overwrite=1`, {
          method: 'POST',
          headers: { 'content-type': mp.contentType },
          rawBody: mp.body,
          timeoutMs: 30000,
        });
        if (up.ok) {
          synced = true;
          method = 'multipart_upload';
        } else {
          lastErr = up.json?.error?.message || `HTTP ${up.status}`;
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }

      // Fallback path for text files <= 1 MiB (e.g., older CodexWeb or strict upload quota)
      if (!synced && att.is_text && buf.length <= 1024 * 1024) {
        const txtRes = await upsertRemoteTextFile(client, relPath, buf.toString('utf8'));
        if (txtRes.ok) {
          synced = true;
          method = `text_${txtRes.action}`;
          lastErr = '';
        } else {
          lastErr = txtRes.error || lastErr;
        }
      }

      results.push({
        filename: att.filename,
        artifact_version_id: att.artifact_version_id,
        rel_path: `${HANDOFF_ATTACHMENTS_DIR}/${att.filename}`,
        synced,
        method,
        ...(lastErr ? { error: lastErr } : {}),
      });
    }

    await upsertRemoteTextFile(client, `${destDir}/INDEX.md`, buildHandoffIndexMarkdown(workflow, list)).catch(() => {});

    const syncedCount = results.filter(r => r.synced).length;
    return {
      ok: syncedCount === list.length,
      dir: destDir,
      count: list.length,
      synced_count: syncedCount,
      failed_count: list.length - syncedCount,
      files: results,
      synced_at: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      dir: destDir,
      count: list.length,
      synced_count: 0,
      files: [],
    };
  }
}
