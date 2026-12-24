import { useEffect, useRef, useState, type DragEvent } from 'react';
import { bytes } from './core';

export const MAX_GOAL_ATTACHMENTS = 12;
export const MAX_GOAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface GoalAttachmentItem {
  staging_id?: string;
  artifact_version_id?: string;
  document_id?: string;
  filename: string;
  mime?: string;
  bytes: number;
  sha256?: string;
  is_text?: boolean;
  preview_snippet?: string;
  download_url?: string;
  preview_url?: string;
  materialized_rel_path?: string;
  uploaded_by?: string;
  uploaded_at?: string;
}

export function normalizeGoalAttachments(raw: unknown): GoalAttachmentItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && (x as any).filename))
    .map(x => ({
      ...(x.staging_id ? { staging_id: String(x.staging_id) } : {}),
      ...(x.artifact_version_id ? { artifact_version_id: String(x.artifact_version_id) } : {}),
      ...(x.document_id ? { document_id: String(x.document_id) } : {}),
      filename: String(x.filename),
      mime: x.mime ? String(x.mime) : 'application/octet-stream',
      bytes: Number(x.bytes || 0),
      ...(x.sha256 ? { sha256: String(x.sha256) } : {}),
      is_text: Boolean(x.is_text),
      ...(x.preview_snippet ? { preview_snippet: String(x.preview_snippet) } : {}),
      ...(x.download_url ? { download_url: String(x.download_url) } : {}),
      ...(x.preview_url ? { preview_url: String(x.preview_url) } : {}),
      ...(x.materialized_rel_path ? { materialized_rel_path: String(x.materialized_rel_path) } : {}),
      ...(x.uploaded_by ? { uploaded_by: String(x.uploaded_by) } : {}),
      ...(x.uploaded_at ? { uploaded_at: String(x.uploaded_at) } : {}),
    }));
}

export function toGoalAttachmentPayload(items: GoalAttachmentItem[]) {
  return items
    .filter(a => a.artifact_version_id || a.staging_id)
    .map(a => (a.artifact_version_id
      ? { artifact_version_id: a.artifact_version_id }
      : { staging_id: a.staging_id }));
}

export function goalAttachmentsSignature(items: GoalAttachmentItem[]): string {
  return items
    .map(a => a.artifact_version_id || a.staging_id || a.filename)
    .sort()
    .join('|');
}

export async function uploadStagedGoalAttachment(file: File): Promise<GoalAttachmentItem> {
  if (file.size <= 0) {
    throw new Error(`「${file.name}」为 0 字节空文件，无法上传`);
  }
  if (file.size > MAX_GOAL_ATTACHMENT_BYTES) {
    throw new Error(`「${file.name}」超过单文件 20 MiB 上限（当前 ${bytes(file.size)}）`);
  }
  const meta = encodeURIComponent(JSON.stringify({
    filename: file.name,
    mime: file.type || 'application/octet-stream',
  }));
  const res = await fetch('/api/v1/tuning/goal-attachments/stage', {
    method: 'POST',
    headers: {
      'x-workspace-request': '1',
      'content-type': 'application/octet-stream',
      'x-hub-file-metadata': meta,
    },
    body: file,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `上传「${file.name}」失败 (HTTP ${res.status})`);
  }
  const att = data?.attachment;
  if (!att?.staging_id) {
    throw new Error(`上传「${file.name}」返回数据异常`);
  }
  return att as GoalAttachmentItem;
}

export async function discardStagedGoalAttachment(stagingId: string): Promise<void> {
  if (!stagingId) return;
  await fetch(`/api/v1/tuning/goal-attachments/stage/${encodeURIComponent(stagingId)}`, {
    method: 'DELETE',
    headers: { 'x-workspace-request': '1' },
  }).catch(() => {});
}

function fileIcon(filename: string, isText?: boolean): string {
  const lower = filename.toLowerCase();
  if (/\.(md|markdown|txt|rst|log)$/.test(lower)) return '📄';
  if (/\.(json|jsonl|yaml|yml|toml|ini|cfg|conf|xml)$/.test(lower)) return '🧾';
  if (/\.(py|js|ts|tsx|sh|bash|c|cpp|h|hpp|cu|go|rs|sql|diff|patch)$/.test(lower)) return '🧩';
  if (/\.(csv|tsv|xlsx|xls)$/.test(lower)) return '📊';
  if (/\.(pdf|docx|doc|pptx|ppt)$/.test(lower)) return '📕';
  if (/\.(png|jpg|jpeg|gif|webp|svg)$/.test(lower)) return '🖼️';
  if (/\.(zip|tar|gz|tgz|bz2|xz|7z)$/.test(lower)) return '📦';
  return isText ? '📄' : '📎';
}

export function GoalAttachmentsBar({
  items,
  onChange,
  disabled = false,
  onUploadingChange,
  testIdPrefix = 'goal-att',
  compactHint,
}: {
  items: GoalAttachmentItem[];
  onChange: (next: GoalAttachmentItem[]) => void;
  disabled?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
  testIdPrefix?: string;
  compactHint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const stopCancel = (ev: Event) => { ev.stopPropagation(); };
    el.addEventListener('cancel', stopCancel);
    return () => { el.removeEventListener('cancel', stopCancel); };
  }, []);
  const [dragging, setDragging] = useState(false);
  const [uploadingLabel, setUploadingLabel] = useState('');
  const [uploadErr, setUploadErr] = useState('');

  async function handleFiles(fileList: FileList | File[] | null) {
    if (!fileList || disabled) return;
    const files = Array.from(fileList);
    if (!files.length) return;
    setUploadErr('');
    const remain = MAX_GOAL_ATTACHMENTS - items.length;
    if (remain <= 0) {
      setUploadErr(`最多只能上传 ${MAX_GOAL_ATTACHMENTS} 份交接附件`);
      return;
    }
    const batch = files.slice(0, remain);
    const overflow = files.length - batch.length;
    const errors: string[] = [];
    if (overflow > 0) {
      errors.push(`超过 ${MAX_GOAL_ATTACHMENTS} 份上限，已忽略最后 ${overflow} 个文件`);
    }
    onUploadingChange?.(true);
    let nextList = [...items];
    try {
      for (let i = 0; i < batch.length; i += 1) {
        const f = batch[i]!;
        setUploadingLabel(`正在上传 ${i + 1}/${batch.length}：${f.name}`);
        try {
          const staged = await uploadStagedGoalAttachment(f);
          nextList = [...nextList, staged];
          onChange(nextList);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      setUploadingLabel('');
      onUploadingChange?.(false);
      if (inputRef.current) inputRef.current.value = '';
    }
    if (errors.length) {
      setUploadErr(errors.join('；'));
    }
  }

  function handleRemove(idx: number) {
    const target = items[idx];
    if (!target) return;
    const next = items.filter((_, i) => i !== idx);
    onChange(next);
    if (target.staging_id && !target.artifact_version_id) {
      void discardStagedGoalAttachment(target.staging_id);
    }
  }

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!disabled) setDragging(true);
  }
  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragging(false);
    }
  }
  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (!disabled && e.dataTransfer?.files?.length) {
      void handleFiles(e.dataTransfer.files);
    }
  }

  return (
    <div
      className={`goal-att-bar${dragging ? ' is-dragging' : ''}`}
      data-testid={`${testIdPrefix}-box`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        data-testid={`${testIdPrefix}-input`}
        disabled={disabled || Boolean(uploadingLabel)}
        onChange={e => void handleFiles(e.target.files)}
      />
      <div className="goal-att-toolbar">
        <button
          type="button"
          className="goal-att-upload-btn"
          data-testid={`${testIdPrefix}-btn`}
          disabled={disabled || Boolean(uploadingLabel) || items.length >= MAX_GOAL_ATTACHMENTS}
          onClick={() => inputRef.current?.click()}
        >
          📎 上传交接附件{items.length > 0 ? ` (${items.length}/${MAX_GOAL_ATTACHMENTS})` : ''}
        </button>
        {uploadingLabel ? (
          <span className="goal-att-status is-busy" data-testid={`${testIdPrefix}-uploading`}>{uploadingLabel}</span>
        ) : (
          <span className="goal-att-hint">
            {dragging
              ? '松开鼠标立即上传交接文件…'
              : (compactHint || '支持拖拽或点击上传交接文档/配置/脚本/日志（单文件 ≤20 MiB），自动同步至主控工作区 handoff-attachments/ 供派发子任务')}
          </span>
        )}
      </div>

      {uploadErr && (
        <div className="goal-att-error" role="alert" data-testid={`${testIdPrefix}-error`}>
          ⚠️ {uploadErr}
        </div>
      )}

      {items.length > 0 && (
        <div className="goal-att-chips" data-testid={`${testIdPrefix}-list`}>
          {items.map((att, idx) => {
            const key = att.artifact_version_id || att.staging_id || `${att.filename}-${idx}`;
            const isCommitted = Boolean(att.artifact_version_id);
            const downloadHref = att.download_url || (att.artifact_version_id ? `/api/v1/artifact-versions/${att.artifact_version_id}/download` : '');
            return (
              <div
                key={key}
                className={`goal-att-chip${isCommitted ? ' is-committed' : ' is-staged'}`}
                data-testid={`${testIdPrefix}-item`}
                title={`${att.filename} · ${bytes(att.bytes)}${att.sha256 ? ` · SHA256 ${att.sha256.slice(0, 12)}` : ''}${att.preview_snippet ? `\n摘要：${att.preview_snippet}` : ''}`}
              >
                <span className="goal-att-chip-icon" aria-hidden="true">{fileIcon(att.filename, att.is_text)}</span>
                <span className="goal-att-chip-name">{att.filename}</span>
                <span className="goal-att-chip-size">{bytes(att.bytes)}</span>
                <span className={`goal-att-chip-tag ${isCommitted ? 'ok' : 'staged'}`}>
                  {isCommitted ? '已入库' : '待下发'}
                </span>
                {isCommitted && downloadHref && (
                  <a
                    href={downloadHref}
                    className="goal-att-chip-dl"
                    download={att.filename}
                    title={`下载 ${att.filename}`}
                    onClick={e => e.stopPropagation()}
                  >
                    ⬇
                  </a>
                )}
                {!disabled && (
                  <button
                    type="button"
                    className="goal-att-chip-rm"
                    aria-label={`移除附件 ${att.filename}`}
                    data-testid={`${testIdPrefix}-remove-${idx}`}
                    onClick={() => handleRemove(idx)}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function GoalAttachmentsReadonlyList({
  raw,
  testId = 'goal-att-readonly',
}: {
  raw: unknown;
  testId?: string;
}) {
  const list = normalizeGoalAttachments(raw);
  if (!list.length) return null;
  return (
    <div className="goal-att-readonly" data-testid={testId}>
      <span className="goal-att-readonly-label">📎 交接附件 ({list.length})：</span>
      <div className="goal-att-chips">
        {list.map((att, idx) => {
          const href = att.download_url || (att.artifact_version_id ? `/api/v1/artifact-versions/${att.artifact_version_id}/download` : '');
          return (
            <a
              key={att.artifact_version_id || `${att.filename}-${idx}`}
              href={href || '#'}
              download={att.filename}
              className="goal-att-chip is-committed is-link"
              title={`点击下载 ${att.filename}（${bytes(att.bytes)} · 工作区路径：${att.materialized_rel_path || `handoff-attachments/${att.filename}`}）`}
              onClick={e => { if (!href) e.preventDefault(); }}
            >
              <span className="goal-att-chip-icon" aria-hidden="true">{fileIcon(att.filename, att.is_text)}</span>
              <span className="goal-att-chip-name">{att.filename}</span>
              <span className="goal-att-chip-size">{bytes(att.bytes)}</span>
              <span className="goal-att-chip-dl">⬇</span>
            </a>
          );
        })}
      </div>
    </div>
  );
}
