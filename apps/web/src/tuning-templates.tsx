import { useEffect, useRef, useState } from 'react';
import { ErrorMessage, Field, Icon, api, type Row } from './core';
import { HarnessModelEffortPicker, type ModelsByHarness } from './tuning-subtask';

export type TaskTemplate = {
  id: string;
  name: string;
  branch_key_prefix: string;
  default_branch_key: string;
  am_project_name: string;
  project_path: string;
  description: string;
  default_role: 'framework' | 'operator' | 'verifier';
  default_track: 'track_fast' | 'track_formal' | 'standalone_op';
  default_harness: 'dsh' | 'codex' | 'agy';
  default_llm_provider?: string;
  default_llm_model?: string;
  default_reasoning_effort?: string;
  design_ready: boolean;
  skills: string[];
  skill_sources?: Row[];
  agents_md_text: string;
  is_builtin: boolean;
  requires_skill_import?: boolean;
  requires_skill_import_by_default?: boolean;
  skills_configured_by?: string | null;
  skills_configured_at?: string | null;
  created_by?: string;
};

type UploadedSkillDraft = {
  name: string;
  files: Array<{ rel: string; content: string; encoding: 'utf8' | 'base64' }>;
};

export function previewAmProjectName(rawName: string): string {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]+/g, ' ')
    .replace(/\.\.+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.\s]+|[-.\s]+$/g, '');
  if (!cleaned) return 'AM-自定义模板';
  const body = cleaned.startsWith('AM-') ? cleaned.slice(3).replace(/^[-.\s]+/, '') : cleaned;
  const capped = Array.from(body || '自定义模板').slice(0, 48).join('').replace(/[-.\s]+$/g, '');
  return `AM-${capped || '自定义模板'}`;
}

function defaultTemplateAgentsMd(rawName: string, desc: string): string {
  const amName = previewAmProjectName(rawName);
  const display = rawName.trim() || '自定义协作模块';
  return [
    `# ${amName}（${display} · AgentMesh 自定义协作模板）`,
    '',
    `- 本 Project 由 AgentMesh 自定义模板「${display}」自动创建，统一通过 \`AM-\` 前缀与用户自建目录隔离。`,
    '- 每次协作任务执行时，将在本目录下自动建立 `TASK-<编号>-<任务名>` 独立子目录存放会话与交付物。',
    ...(desc.trim() ? [`- 模块职责：${desc.trim()}`] : ['- 模块职责：承接主控拆解的专项子任务，自主探测目标环境并高效推进。']),
    '- 遵循用户自然语言目标导向，优先以真实实测/代码证据汇报进展，不擅自改动无关基线文件。',
  ].join('\n');
}

function parseSkillNameHint(mdText: string, fallback: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdText || '');
  if (fm) {
    const m = /^\s*name\s*:\s*['"]?([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})['"]?\s*$/m.exec(fm[1]);
    if (m) return m[1];
  }
  const clean = String(fallback || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  return clean && /^[a-zA-Z0-9]/.test(clean) ? clean.slice(0, 64) : 'custom-skill';
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function isLikelyTextFile(rel: string): boolean {
  return /\.(md|txt|py|js|mjs|cjs|ts|tsx|jsx|json|yaml|yml|toml|sh|bash|zsh|c|cc|cpp|h|hpp|cu|sql|css|html|xml|ini|cfg|conf)$/i.test(rel)
    || rel === 'SKILL.md' || rel === 'README' || rel === 'LICENSE';
}

export function CreateCustomTemplateModal({
  targetAgentId,
  cwSkills = [],
  modelsByHarness,
  presetTemplate = null,
  onClose,
  onCreated,
}: {
  targetAgentId: string;
  cwSkills: Row[];
  modelsByHarness?: ModelsByHarness;
  presetTemplate?: TaskTemplate | null;
  onClose: () => void;
  onCreated: (template: TaskTemplate, syncReport: Row, autoAddToTask: boolean) => void;
}) {
  const isPresetMode = Boolean(presetTemplate);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(presetTemplate?.name || '');
  const [description, setDescription] = useState(presetTemplate?.description || '');
  const [defaultRole, setDefaultRole] = useState<'framework' | 'operator' | 'verifier'>(presetTemplate?.default_role || 'framework');
  const [defaultTrack, setDefaultTrack] = useState<'track_fast' | 'track_formal' | 'standalone_op'>(presetTemplate?.default_track || 'track_fast');
  const [defaultHarness, setDefaultHarness] = useState<'dsh' | 'codex' | 'agy'>(presetTemplate?.default_harness || 'dsh');
  const [defaultLlmProvider, setDefaultLlmProvider] = useState(presetTemplate?.default_llm_provider || '');
  const [defaultLlmModel, setDefaultLlmModel] = useState(presetTemplate?.default_llm_model || '');
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState(presetTemplate?.default_reasoning_effort || '');
  const [designReady, setDesignReady] = useState(presetTemplate ? presetTemplate.design_ready !== false : true);
  const [selectedExistingSkills, setSelectedExistingSkills] = useState<string[]>(
    Array.isArray(presetTemplate?.skills) ? [...presetTemplate.skills] : [],
  );
  const [uploadedSkills, setUploadedSkills] = useState<UploadedSkillDraft[]>([]);
  const [repoInput, setRepoInput] = useState('');
  const [repoSources, setRepoSources] = useState<string[]>([]);
  const [agentsMdTouched, setAgentsMdTouched] = useState(Boolean(presetTemplate?.agents_md_text));
  const [agentsMdText, setAgentsMdText] = useState(() => presetTemplate?.agents_md_text || defaultTemplateAgentsMd('', ''));
  const [autoAdd, setAutoAdd] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  const amPreview = presetTemplate?.am_project_name || previewAmProjectName(name);

  function handleNameChange(next: string) {
    setName(next);
    if (!agentsMdTouched) setAgentsMdText(defaultTemplateAgentsMd(next, description));
  }

  function handleDescChange(next: string) {
    setDescription(next);
    if (!agentsMdTouched) setAgentsMdText(defaultTemplateAgentsMd(name, next));
  }

  async function ingestUploadedFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setErr(null);
    try {
      const entries: Array<{ rel: string; content: string; encoding: 'utf8' | 'base64'; rawText?: string }> = [];
      for (const file of Array.from(fileList)) {
        const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanRel || cleanRel.includes('/.git/') || cleanRel.includes('/node_modules/')) continue;
        if (isLikelyTextFile(cleanRel)) {
          const text = await file.text();
          entries.push({ rel: cleanRel, content: text, encoding: 'utf8', rawText: text });
        } else {
          const ab = await file.arrayBuffer();
          entries.push({ rel: cleanRel, content: arrayBufferToBase64(ab), encoding: 'base64' });
        }
      }
      if (!entries.length) {
        setErr(new Error('未读取到有效文件'));
        return;
      }

      // Group files by directories containing SKILL.md (supports uploading a single SKILL.md, a skill folder, or a parent skills/ folder!)
      const mdEntries = entries.filter(e => e.rel === 'SKILL.md' || e.rel.endsWith('/SKILL.md'));
      if (!mdEntries.length) {
        setErr(new Error('上传内容中必须包含 SKILL.md 文件（可直接上传 SKILL.md 或整个 Skill 目录）'));
        return;
      }

      const nextBundles: UploadedSkillDraft[] = [];
      for (const md of mdEntries) {
        const dirPrefix = md.rel === 'SKILL.md' ? '' : md.rel.slice(0, -'/SKILL.md'.length);
        const folderHint = dirPrefix ? dirPrefix.split('/').filter(Boolean).pop() || 'custom-skill' : (name.trim() || 'custom-skill');
        const skillName = parseSkillNameHint(md.rawText || '', folderHint);
        const files = entries
          .filter(e => (dirPrefix === '' ? !e.rel.includes('/') || e.rel === 'SKILL.md' : (e.rel === md.rel || e.rel.startsWith(`${dirPrefix}/`))))
          .map(e => ({
            rel: dirPrefix === '' ? e.rel : e.rel.slice(dirPrefix.length + 1),
            content: e.content,
            encoding: e.encoding,
          }))
          .filter(f => Boolean(f.rel));
        if (files.some(f => f.rel === 'SKILL.md')) {
          nextBundles.push({ name: skillName, files });
        }
      }

      setUploadedSkills(prev => {
        const map = new Map(prev.map(x => [x.name, x]));
        for (const nb of nextBundles) map.set(nb.name, nb);
        return [...map.values()];
      });
    } catch (ex) {
      setErr(ex);
    }
  }

  function addRepoSource() {
    const v = repoInput.trim();
    if (!v) return;
    setRepoSources(prev => (prev.includes(v) ? prev : [...prev, v]));
    setRepoInput('');
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    const cleanName = name.trim();
    if (!cleanName) {
      setErr(new Error('请填写自定义模板名称'));
      return;
    }
    const allRepos = [...repoSources];
    if (repoInput.trim() && !allRepos.includes(repoInput.trim())) {
      allRepos.push(repoInput.trim());
    }
    setBusy(true);
    try {
      if (presetTemplate) {
        if (uploadedSkills.length === 0 && allRepos.length === 0 && selectedExistingSkills.length === 0) {
          throw new Error(`请至少上传 SKILL.md / Skill 目录、填入 Skill 仓库地址或勾选 1 个已有 Skill 完成「${presetTemplate.name}」的导入`);
        }
        const res = await api(`/tuning/templates/${encodeURIComponent(presetTemplate.id)}/configure`, 'PUT', {
          default_harness: defaultHarness,
          default_llm_provider: defaultLlmProvider,
          default_llm_model: defaultLlmModel,
          default_reasoning_effort: defaultReasoningEffort,
          skills: selectedExistingSkills,
          uploaded_skills: uploadedSkills,
          skill_repo_sources: allRepos,
          agents_md_text: agentsMdText,
          target_agent_id: targetAgentId || '',
        });
        onCreated(res.template as TaskTemplate, res.codexweb_sync || {}, autoAdd);
      } else {
        const res = await api('/tuning/templates', 'POST', {
          name: cleanName,
          description: description.trim(),
          default_role: defaultRole,
          default_track: defaultTrack,
          default_harness: defaultHarness,
          default_llm_provider: defaultLlmProvider,
          default_llm_model: defaultLlmModel,
          default_reasoning_effort: defaultReasoningEffort,
          design_ready: designReady,
          skills: selectedExistingSkills,
          uploaded_skills: uploadedSkills,
          skill_repo_sources: allRepos,
          agents_md_text: agentsMdText,
          target_agent_id: targetAgentId || '',
        });
        onCreated(res.template as TaskTemplate, res.codexweb_sync || {}, autoAdd);
      }
    } catch (ex) {
      setErr(ex);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog wide"
      aria-label={isPresetMode ? `导入预设模板 Skill · ${presetTemplate?.name}` : '新建自定义任务模板'}
      data-testid={isPresetMode ? `preset-import-modal-${presetTemplate?.id}` : 'custom-template-modal'}
      onCancel={e => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialog-head">
        <h2>
          {isPresetMode
            ? (presetTemplate?.requires_skill_import
              ? `首次导入 Skill · ${presetTemplate?.name}`
              : `更换预设模板 Skills · ${presetTemplate?.name}`)
            : '新建自定义子任务模板（自动落地 AM- Project）'}
        </h2>
        <button type="button" className="button icon-button" aria-label="关闭" onClick={onClose} disabled={busy}>
          <Icon name="close" />
        </button>
      </div>
      <form onSubmit={e => void onSubmit(e)}>
        <div className="dialog-body" style={{ display: 'grid', gap: 12 }}>
          {isPresetMode && (
            <div
              className="tuning-summary-box"
              data-testid="preset-import-banner"
              style={{ background: '#fffaf0', border: '1px solid #f0d7a8', fontSize: '.8rem', lineHeight: 1.5 }}
            >
              <strong>
                {presetTemplate?.requires_skill_import
                  ? `📦 「${presetTemplate?.name}」尚未导入专项 Skill`
                  : `🔄 更换「${presetTemplate?.name}」绑定的 Skills`}
              </strong>
              <div>
                算子相关 Skill 暂未随正式版内置预装。请通过下方上传本地 <code>SKILL.md</code> / 整个 Skill 目录、填写 Skill 仓库路径，或勾选 CodexWeb 已有 Skill 完成导入。
                <b>首次导入并保存后将持久化复用，后续发起任务点击该模板即可直接添加子任务，无需再次导入</b>；后续若 Skill 更新或替换，也可随时点击卡片上的「更换 Skills」重新导入。
              </div>
            </div>
          )}
          <div className="tuning-form-section">
            <div className="tuning-form-section-title">
              <span>1. 模板身份与 CodexWeb AM- Project 映射</span>
              <span className="tuning-pill overlay" data-testid="tpl-am-preview">
                将自动创建/同步：projects/{amPreview}
              </span>
            </div>
            <div className="tuning-form-grid">
              <Field label="模板名称" hint={isPresetMode ? '内置预设模板名称固定，对应 CodexWeb 的 AM-算子调优 目录' : '落到 CodexWeb 自动以 AM- 开头建顶层 Project，便于区分 AgentMesh 协作目录'}>
                <input
                  data-testid="tpl-name-input"
                  value={name}
                  readOnly={isPresetMode}
                  disabled={isPresetMode}
                  onChange={e => handleNameChange(e.target.value)}
                  placeholder="例如：精度回归评测、编译优化专项、长上下文压测"
                  required
                />
              </Field>
              <Field label="模块职责说明（可选）">
                <input
                  data-testid="tpl-desc-input"
                  value={description}
                  readOnly={isPresetMode}
                  disabled={isPresetMode}
                  onChange={e => handleDescChange(e.target.value)}
                  placeholder="例如：负责自动化回归评测、对比基线差异与输出可复现报告"
                />
              </Field>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
              <Field label="默认 Harness">
                <select value={defaultHarness} onChange={e => {
                  setDefaultHarness(e.target.value as 'dsh' | 'codex' | 'agy');
                  setDefaultLlmProvider('');
                  setDefaultLlmModel('');
                  setDefaultReasoningEffort('');
                }}>
                  <option value="dsh">DSH</option>
                  <option value="codex">Codex</option>
                  <option value="agy">AGY</option>
                </select>
              </Field>
              <Field label="默认协作角色">
                <select value={defaultRole} disabled={isPresetMode} onChange={e => setDefaultRole(e.target.value as 'framework' | 'operator' | 'verifier')}>
                  <option value="framework">通用工程 / 框架执行</option>
                  <option value="operator">算子 / 底层内核研发</option>
                  <option value="verifier">评测 / 独立校验</option>
                </select>
              </Field>
              <Field label="执行启动模式">
                <select
                  disabled={isPresetMode}
                  value={designReady ? 'immediate' : 'gated'}
                  onChange={e => {
                    const imm = e.target.value === 'immediate';
                    setDesignReady(imm);
                    setDefaultTrack(imm ? 'track_fast' : 'track_formal');
                  }}
                >
                  <option value="immediate">随任务立即启动（推荐）</option>
                  <option value="gated">需前置 DESIGN_READY 门禁放行</option>
                </select>
              </Field>
            </div>
            <HarnessModelEffortPicker
              harness={defaultHarness}
              modelsByHarness={modelsByHarness}
              model={defaultLlmModel}
              effort={defaultReasoningEffort}
              disabled={busy}
              testIdPrefix="tpl-model"
              onChange={next => {
                setDefaultLlmProvider(next.llm_provider);
                setDefaultLlmModel(next.llm_model);
                setDefaultReasoningEffort(next.reasoning_effort);
              }}
            />
          </div>

          <div className="tuning-form-section">
            <div className="tuning-form-section-title">
              <span>2. 绑定 Skills（支持上传、填仓库/路径导入或选用已有 Skill，可自由组合）</span>
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  data-testid="tpl-skill-file-input"
                  onChange={e => { void ingestUploadedFiles(e.target.files); e.target.value = ''; }}
                />
                <input
                  ref={dirInputRef}
                  type="file"
                  multiple
                  {...({ webkitdirectory: '' } as Record<string, string>)}
                  style={{ display: 'none' }}
                  onChange={e => { void ingestUploadedFiles(e.target.files); e.target.value = ''; }}
                />
                <button type="button" className="button small" onClick={() => fileInputRef.current?.click()} disabled={busy}>
                  上传 SKILL.md / 文件
                </button>
                <button type="button" className="button small" onClick={() => dirInputRef.current?.click()} disabled={busy}>
                  上传整个 Skill 目录
                </button>
                <small className="muted">支持直接上传 SKILL.md 或包含 scripts/references 的完整目录</small>
              </div>

              {uploadedSkills.length > 0 && (
                <div className="tuning-tags" data-testid="tpl-uploaded-skills">
                  {uploadedSkills.map(u => (
                    <span className="tuning-pill formal" key={u.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      已上传：{u.name} ({u.files.length} 文件)
                      <button
                        type="button"
                        onClick={() => setUploadedSkills(prev => prev.filter(x => x.name !== u.name))}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit', fontWeight: 700 }}
                        aria-label={`移除上传 Skill ${u.name}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <Field
                label="从 Skill 仓库地址或工作区路径导入（可选）"
                hint="支持 GitHub 仓库/目录链接（如 https://github.com/wio1997/Inference-Toolbox/tree/main/skills）、raw SKILL.md 链接、.tar.gz 链接或工作区内路径（如 projects/推理框架优化/.agents/skills/inference-kb）"
              >
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    data-testid="tpl-repo-source-input"
                    value={repoInput}
                    onChange={e => setRepoInput(e.target.value)}
                    placeholder="https://github.com/org/repo/tree/main/skills 或 projects/.../.agents/skills/my-skill"
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addRepoSource();
                      }
                    }}
                  />
                  <button type="button" className="button" onClick={addRepoSource} disabled={busy || !repoInput.trim()}>
                    + 加入
                  </button>
                </div>
              </Field>

              {repoSources.length > 0 && (
                <div className="tuning-tags" data-testid="tpl-repo-sources-list">
                  {repoSources.map(src => (
                    <span className="tuning-pill overlay" key={src} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      仓库/路径：{src}
                      <button
                        type="button"
                        onClick={() => setRepoSources(prev => prev.filter(x => x !== src))}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit', fontWeight: 700 }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {cwSkills.length > 0 && (
                <div>
                  <small className="muted" style={{ display: 'block', marginBottom: 4 }}>
                    或勾选当前 CodexWeb 已有 Skills（已选 {selectedExistingSkills.length} 个）：
                  </small>
                  <div className="skill-picker" style={{ maxHeight: 110 }}>
                    {cwSkills.map(s => {
                      const sName = String(s.name);
                      const sel = selectedExistingSkills.includes(sName);
                      return (
                        <button
                          type="button"
                          key={sName}
                          className={`skill-chip-btn${sel ? ' selected' : ''}`}
                          onClick={() => setSelectedExistingSkills(prev => prev.includes(sName) ? prev.filter(x => x !== sName) : [...prev, sName])}
                        >
                          {sel ? '✓ ' : '+ '}{sName}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="tuning-form-section">
            <div className="tuning-form-section-title">
              <span>3. 编辑模板专属 AGENTS.md 预设（将同步写入 projects/{amPreview}/AGENTS.md）</span>
            </div>
            <textarea
              data-testid="tpl-agents-md-input"
              rows={6}
              value={agentsMdText}
              onChange={e => { setAgentsMdTouched(true); setAgentsMdText(e.target.value); }}
              style={{ fontFamily: 'ui-monospace, monospace', fontSize: '.79rem' }}
              placeholder="编写该自定义模板对应的 AGENTS.md 行为规则与验收约定…"
            />
            <label className="checkline" style={{ margin: '4px 0 0' }}>
              <input type="checkbox" checked={autoAdd} onChange={e => setAutoAdd(e.target.checked)} />
              <span>{isPresetMode ? '导入完成后立即将该预设模板作为子任务添加到当前协作任务中' : '创建完成后立即将该模板作为一个子任务添加到当前协作任务中'}</span>
            </label>
          </div>

          <ErrorMessage error={err} />
        </div>
        <div className="dialog-foot">
          <button type="button" className="button" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="button primary" data-testid="tpl-submit-btn" disabled={busy}>
            {busy
              ? '正在导入并同步至 CodexWeb…'
              : isPresetMode
                ? (presetTemplate?.requires_skill_import ? `导入 Skills 并启用「${presetTemplate?.name}」` : `保存替换后的 Skills (${amPreview})`)
                : `创建模板并落地 ${amPreview}`}
          </button>
        </div>
      </form>
    </dialog>
  );
}
