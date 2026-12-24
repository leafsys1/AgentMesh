import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorMessage, api, bytes } from './core';
import { MarkdownDocument } from './markdown-document';

export interface FilePreviewPayload {
  ok: boolean;
  kind: 'text' | 'binary';
  filename: string;
  path: string;
  source_branch?: string;
  agent_name?: string;
  ext?: string;
  is_markdown?: boolean;
  is_csv?: boolean;
  is_image?: boolean;
  bytes?: number;
  text?: string;
  content_type?: string;
  download_url: string;
  view_url?: string;
}

const APP_INTERNAL_ROUTE_RE = /^\/(tasks|tuning|repositories|knowledge|daily|resources|logs|members|audit|mcp|login|help)(?:\/|$|\?|#)/i;

export function isWorkspaceFileHref(href: string | undefined): boolean {
  const s = String(href || '').trim();
  if (!s) return false;
  if (s.startsWith('#')) return false;
  if (/^(https?:|mailto:|tel:|javascript:|data:)/i.test(s)) return false;
  if (APP_INTERNAL_ROUTE_RE.test(s)) return false;
  return true;
}

async function copyTextReliable(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function parseCsvRows(text: string, maxRows = 400): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let truncated = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some(c => c.length > 0)) rows.push(row);
      row = [];
      if (rows.length >= maxRows) {
        truncated = i < text.length - 1;
        break;
      }
    } else {
      cell += ch;
    }
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    if (row.some(c => c.length > 0)) rows.push(row);
  }
  return { rows, truncated };
}

export function BranchFilePreviewModal({
  workflowId,
  branchKey,
  href,
  label,
  onClose,
}: {
  workflowId: string;
  branchKey: string;
  href: string;
  label?: string;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<unknown>(null);
  const [file, setFile] = useState<FilePreviewPayload | null>(null);
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      try { dlg.showModal(); } catch { /* ignore if already open */ }
    }
    return () => {
      if (dlg && dlg.open) {
        try { dlg.close(); } catch { /* ignore */ }
      }
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    setFile(null);
    setCopied(false);
    void api(
      `/tuning/workflows/${workflowId}/branches/${encodeURIComponent(branchKey)}/file-preview?path=${encodeURIComponent(href)}`,
      'GET',
    )
      .then((res: FilePreviewPayload) => {
        if (!alive) return;
        setFile(res);
        setViewMode(res?.is_markdown || res?.is_csv ? 'rendered' : 'source');
      })
      .catch(e => {
        if (!alive) return;
        setErr(e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [workflowId, branchKey, href]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  const csvParsed = useMemo(() => {
    if (!file?.is_csv || typeof file.text !== 'string') return null;
    return parseCsvRows(file.text);
  }, [file]);

  async function handleCopySource() {
    if (!file?.text) return;
    const ok = await copyTextReliable(file.text);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }

  const fallbackDl = `/api/v1/tuning/workflows/${workflowId}/branches/${encodeURIComponent(branchKey)}/file-download?path=${encodeURIComponent(href)}`;
  const downloadUrl = file?.download_url || fallbackDl;

  return (
    <dialog
      ref={dialogRef}
      className="file-preview-dialog"
      data-testid="branch-file-preview-modal"
      aria-label={`文件预览：${file?.filename || label || href}`}
      onCancel={e => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      onClick={e => e.stopPropagation()}
    >
      <div className="file-preview-sheet" onClick={e => e.stopPropagation()}>
        <div className="file-preview-header">
          <div className="file-preview-title-wrap">
            <div className="file-preview-title-row">
              <strong>📄 {file?.filename || label || href.split('/').pop() || href}</strong>
              {file?.bytes != null && file.bytes > 0 && (
                <span className="tuning-pill">{bytes(file.bytes)}</span>
              )}
              {file?.agent_name && (
                <span className="tuning-pill overlay">🖥️ {file.agent_name}</span>
              )}
              {file?.source_branch && file.source_branch !== branchKey && (
                <span className="tuning-pill formal">来源分支：{file.source_branch}</span>
              )}
            </div>
            <div className="file-preview-path muted" title={file?.path || href}>
              {file?.path || href}
            </div>
          </div>
          <div className="file-preview-actions">
            {file?.kind === 'text' && (file.is_markdown || file.is_csv) && (
              <div className="file-preview-mode-switch" role="tablist">
                <button
                  type="button"
                  className={viewMode === 'rendered' ? 'is-active' : ''}
                  data-testid="file-preview-tab-rendered"
                  onClick={() => setViewMode('rendered')}
                >
                  {file.is_csv ? '📊 表格' : '📖 预览'}
                </button>
                <button
                  type="button"
                  className={viewMode === 'source' ? 'is-active' : ''}
                  data-testid="file-preview-tab-source"
                  onClick={() => setViewMode('source')}
                >
                  {'</> 源码'}
                </button>
              </div>
            )}
            {file?.kind === 'text' && typeof file.text === 'string' && (
              <button
                type="button"
                className={`button small${copied ? ' primary' : ''}`}
                data-testid="file-preview-copy-btn"
                onClick={() => void handleCopySource()}
              >
                {copied ? '✓ 已复制源码' : '📋 复制源码'}
              </button>
            )}
            <a
              className="button small primary"
              href={downloadUrl}
              download={file?.filename || undefined}
              data-testid="file-preview-download-btn"
            >
              ⬇️ 下载
            </a>
            <button
              type="button"
              className="button small"
              data-testid="file-preview-close-btn"
              onClick={onClose}
            >
              ✕ 关闭
            </button>
          </div>
        </div>

        <div className="file-preview-body" data-testid="file-preview-body">
          {loading ? (
            <div className="file-preview-center muted">
              <span className="spinner" /> 正在从工作区读取源文件…
            </div>
          ) : err ? (
            <div style={{ padding: 16 }}>
              <ErrorMessage error={err} />
            </div>
          ) : file?.kind === 'binary' ? (
            file.is_image && file.view_url ? (
              <div className="file-preview-image-wrap">
                <img src={file.view_url} alt={file.filename} />
              </div>
            ) : (
              <div className="file-preview-center">
                <p className="muted">该文件为二进制格式（{file.content_type || file.ext || 'binary'}），请点击上方「⬇️ 下载」保存到本地查看。</p>
                <a className="button primary" href={downloadUrl} download={file.filename}>
                  ⬇️ 下载 {file.filename}
                </a>
              </div>
            )
          ) : file?.is_markdown && viewMode === 'rendered' ? (
            <div className="file-preview-md tuning-md">
              <MarkdownDocument source={file.text || ''} />
            </div>
          ) : file?.is_csv && viewMode === 'rendered' && csvParsed && csvParsed.rows.length > 0 ? (
            <div className="file-preview-csv-wrap">
              <table className="file-preview-csv">
                <thead>
                  <tr>
                    {csvParsed.rows[0].map((col, idx) => <th key={idx}>{col}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {csvParsed.rows.slice(1).map((r, rIdx) => (
                    <tr key={rIdx}>
                      {r.map((val, cIdx) => <td key={cIdx}>{val}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
              {csvParsed.truncated && (
                <div className="muted" style={{ padding: '8px 4px', fontSize: '.76rem' }}>
                  仅展示前 400 行，查看完整内容请切换「源码」或点击「⬇️ 下载」。
                </div>
              )}
            </div>
          ) : (
            <pre className="file-preview-code" data-testid="file-preview-source-pre"><code>{file?.text || ''}</code></pre>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function BranchMarkdownWithFileLinks({
  source,
  workflowId,
  branchKey,
}: {
  source: string;
  workflowId: string;
  branchKey: string;
}) {
  const [previewTarget, setPreviewTarget] = useState<{ href: string; label: string } | null>(null);

  return (
    <>
      <MarkdownDocument
        source={source}
        components={{
          a: ({ node: _, href, children, ...props }) => {
            const rawHref = typeof href === 'string' ? href : '';
            if (isWorkspaceFileHref(rawHref)) {
              const labelText = typeof children === 'string'
                ? children
                : (Array.isArray(children) ? children.map(c => (typeof c === 'string' ? c : '')).join('') : '');
              return (
                <a
                  {...props}
                  href={`#preview:${encodeURIComponent(rawHref)}`}
                  className="md-workspace-file-link"
                  data-workspace-href={rawHref}
                  title={`点击预览并下载源文件：${rawHref}`}
                  onClick={e => {
                    e.preventDefault();
                    e.stopPropagation();
                    setPreviewTarget({ href: rawHref, label: labelText || rawHref });
                  }}
                >
                  {children}
                </a>
              );
            }
            return (
              <a {...props} href={rawHref} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          },
        }}
      />
      {previewTarget && (
        <BranchFilePreviewModal
          workflowId={workflowId}
          branchKey={branchKey}
          href={previewTarget.href}
          label={previewTarget.label}
          onClose={() => setPreviewTarget(null)}
        />
      )}
    </>
  );
}
